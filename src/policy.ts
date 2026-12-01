import { FiberState, type Context } from '@deepseek-ai/cordis'
import type { Agent } from '@deepseek-ai/dsh-agent'
import type {} from '@deepseek-ai/dsh-agent-preset-registry'
import { PERSONA_PREFIX_SECTION, PERSONA_SUFFIX_SECTION } from '@deepseek-ai/dsh-system-prompt'
import type { ToolDefinition, ToolRegistry } from '@deepseek-ai/dsh-tools'
import z from '@deepseek-ai/schemastery'
import { delegationExecute } from './delegation.ts'
import { notesTool } from './notes.ts'
import type { SubagentModel } from './schema.ts'
import { delegationDepthOf } from './depth.ts'
import type { CozySettings } from './index.ts'
import { modes, type CozyMode, type CozyPresetId } from './preset.ts'
import { builtinPromptPresets, describeTool, interruptPrefix, policyText, returnsSubagentId, type DelegationTool, type PromptPreset } from './prompt.ts'
import { locateEvent, policyService, revisionService, scopeEvent, settingsChangedEvent, type CozyPolicy } from './revision.ts'
import { hasReplyContent, speakUpMessage } from './speak-up.ts'

export const name = 'dsh-cozy-preset-policy'
export const inject = ['agentPresets', 'agents', 'tools', 'systemPrompt', 'subagents']
export const Config = z.object({
  presetId: z.union<CozyPresetId>(['cozy-solo', 'cozy-lead']).required(),
  revision: z.string().required(),
  mode: z.union<CozyMode>(['solo', 'lead']).required(),
})

const toolNames: readonly DelegationTool[] = ['subagent', 'subagent_fork']
const policyTools = [...toolNames, 'interrupt_agent'] as const
type PolicyTool = typeof policyTools[number]
type WebTools = ReturnType<CozySettings['currentWebTools']>
const webDefaults: WebTools = { webSearch: true, webFetch: true }
const speakUpDefaults = { enabled: true, steps: 16 }
const fetchGuidance = 'Follow up with web_fetch when you need the full content of a specific result,'
const searchOnlyGuidance = 'Use the returned source snippets when available,'

interface Contribution {
  upstream: ToolDefinition
  dispose: () => void
}

const sectionOrders = ['TOOL_SUBAGENT', 'DEPLOYMENT_PERSONA_PREFIX', 'DEPLOYMENT_PERSONA_SUFFIX'] as const

function checkHost(ctx: Context, presetId: CozyPresetId): [number, number, number] {
  const services = {
    agentPresets: ['composedPreset', 'serviceFor'],
    agents: ['list'],
    systemPrompt: ['section', 'getSectionOrder'],
    tools: ['get', 'register', 'restrict'],
    subagents: ['getProvider', 'resolveMaxDepth', 'startActivation'],
  } as const
  const missing: string[] = []
  for (const name of Object.keys(services) as (keyof typeof services)[]) {
    for (const method of services[name]) {
      if (typeof Reflect.get(ctx[name], method) !== 'function') missing.push(`${name}.${method}()`)
    }
  }
  const orders = sectionOrders.map(name => {
    const order = typeof ctx.systemPrompt.getSectionOrder === 'function' ? ctx.systemPrompt.getSectionOrder(name) : undefined
    if (!Number.isFinite(order)) missing.push(`prompt section order ${name}`)
    return order
  })
  if (missing.length) throw new Error(`Cozy startup self-check failed (${presetId}):\n${missing.map(item => `- Missing ${item}`).join('\n')}`)
  return [orders[0]!, orders[1]!, orders[2]!]
}

/** Add one Cozy revision's prompt sections and agent-scoped tool policy. */
export function apply(ctx: Context, config: ReturnType<typeof Config>): void {
  const [delegationOrder, personaPrefixOrder, personaSuffixOrder] = checkHost(ctx, config.presetId)
  if (config.presetId !== modes[config.mode].id) throw new Error('Cozy policy mode and preset id do not match')
  let registrations: Pick<ToolRegistry, 'get' | 'getAll'> | undefined
  const hasRoot = typeof ctx.tools.setRoot === 'function'
  if (hasRoot) {
    // The alpha.3 PTC root exposes only run_code; its inclusion sees the original bindings.
    const dispose = ctx.tools.setRoot({
      register: () => () => {},
      include(source) { registrations = source; return () => {} },
      get: () => undefined, getAll: () => [],
    })
    dispose() // Leave this scope free for the Loader to mount the PTC root.
  }
  const lookup = (name: string, scope?: object) => registrations === undefined
    ? ctx.tools.get(name, scope) : registrations.get(name, scope)
  let settings: CozySettings | undefined
  const currentPrompt = () => settings?.currentPrompt(config.mode) ?? builtinPromptPresets[`cozy-${config.mode}-default`]
  const snapshots = new WeakMap<Agent, { prompt: PromptPreset; model?: SubagentModel }>()
  const promptFor = (agent?: Agent): PromptPreset => (agent && snapshots.get(agent)?.prompt) ?? currentPrompt()
  const currentWebTools = () => settings?.currentWebTools() ?? webDefaults
  const webSnapshots = new WeakMap<Agent, WebTools>()
  const openTurns = new WeakSet<Agent>()
  const webFor = (agent: Agent) => webSnapshots.get(agent) ?? currentWebTools()
  const owner: CozyPolicy = { owns: agent => belongs(agent), promptFor, registeredTool: lookup }
  const belongs = (agent: Agent) => ctx.agentPresets.composedPreset(agent.ctx) === config.presetId
    && ctx.agentPresets.serviceFor(agent, policyService) === owner
  ctx.provide(policyService, owner)

  const child = (agent?: Agent) => agent !== undefined && delegationDepthOf(agent) >= 1
  ctx.systemPrompt.section({
    name: PERSONA_PREFIX_SECTION, order: personaPrefixOrder,
    text: ({ agent }) => child(agent) ? promptFor(agent).workingStyleSubagent : promptFor(agent).workingStyleMain,
  })
  ctx.systemPrompt.section({ name: PERSONA_SUFFIX_SECTION, order: personaSuffixOrder, text: '' })
  ctx.systemPrompt.section({
    name: 'dsh-cozy-preset:collaboration', order: delegationOrder - 10, interpolate: false,
    text: ({ agent }) => child(agent) ? promptFor(agent).collaborationSubagent : promptFor(agent).collaborationMain,
  })
  const delegationText = (agent?: Agent, scope?: object) => {
    if (child(agent)) return ''
    const visible = toolNames.flatMap(name => {
      const tool = lookup(name, scope)
      return tool === undefined ? [] : [{ name, description: tool.description }]
    })
    return policyText(promptFor(agent).delegationPolicy, visible.map(tool => tool.name),
      ctx.subagents.maxActiveSubagents, visible.some(tool => returnsSubagentId(tool.description)))
  }
  if (!hasRoot) ctx.systemPrompt.section({
    name: 'dsh-cozy-preset:delegation', order: delegationOrder, interpolate: false,
    text: ({ agent, scope }) => delegationText(agent, scope),
  })
  ctx.on('system-prompt/assemble', async (_assembly, { agent }, next) => {
    const presentation = await next()
    if (agent === undefined || !belongs(agent)) return presentation
    const { webSearch, webFetch } = webFor(agent)
    if (webSearch && webFetch) return presentation
    return { ...presentation, sections: presentation.sections.map(section => {
      if (section.name === 'tool:web_fetch' && !webFetch) return { ...section, text: '' }
      if (section.name !== 'tool:web_search') return section
      return { ...section, text: !webSearch ? '' : section.text.replace(fetchGuidance, searchOnlyGuidance) }
    }) }
  })

  const sessions = new Map<Agent['session'], Agent>()
  const speakUpTurns = new WeakMap<Agent, { steps: number; notice: string; count: number; usedTool: boolean }>()
  const speakUpBindings = new Map<Agent, () => void>()
  ctx.on('session/event', (session, event) => {
    const agent = sessions.get(session)
    if (agent === undefined) return
    if (event.type === 'turn/start') {
      openTurns.add(agent)
      const prompt = currentPrompt()
      snapshots.set(agent, { prompt, model: settings?.currentSubagentModel() })
      webSnapshots.set(agent, currentWebTools())
      if (!child(agent)) {
        const { enabled, steps } = settings?.currentSpeakUp() ?? speakUpDefaults
        if (enabled) speakUpTurns.set(agent, { steps, notice: prompt.speakUpPrompt, count: 0, usedTool: false })
      }
      safeReconcile()
    } else if (event.type === 'assistant/message') {
      const speakUp = speakUpTurns.get(agent)
      if (speakUp) {
        const { content } = event.data.message
        speakUp.count = hasReplyContent(content) ? 0 : speakUp.count + 1
        speakUp.usedTool = content.some(block => block.type === 'tool-call')
      }
    } else if (event.type === 'turn/end') {
      openTurns.delete(agent)
      speakUpTurns.delete(agent)
    }
  })

  // The scope key identifies the official tool layer, independent of per-agent overrides.
  let revision: object | undefined
  const attached = new Map<Agent, Map<PolicyTool, Contribution>>()
  const attachedNotes = new Map<Agent, { description: string; dispose: () => void }>()
  const webMasks = new Map<Agent, { names: string[]; dispose: () => void }>()
  const guidance = new Map<Agent, () => void>()
  const adopt = (agent: Agent) => {
    attached.set(agent, new Map())
    if (!child(agent)) speakUpBindings.set(agent, agent.ctx.on('agent/pre-step', async ({ agent: subject, signal }, next) => {
      const decision = await next()
      if (subject !== agent || decision.kind !== 'enter' || signal.aborted) return decision
      const speakUp = speakUpTurns.get(agent)
      // A notice must not turn a silent final step into another model call.
      if (!speakUp?.usedTool || speakUp.count < speakUp.steps || !belongs(agent)) return decision
      const message = speakUpMessage(ctx, speakUp.notice, speakUp.steps)
      speakUp.count = 0
      return { ...decision, messages: [...decision.messages, message] }
    }, { prepend: true }))
    if (hasRoot) guidance.set(agent, agent.ctx.systemPrompt.section({
      name: 'tool:subagent', order: delegationOrder, interpolate: false,
      text: ({ agent, scope }) => delegationText(agent, scope),
    }))
    sessions.set(agent.session, agent)
    if (revision === undefined) ctx.emit(locateEvent, config.revision)
  }
  const forget = (agent: Agent, dispose = false) => {
    const notes = attachedNotes.get(agent)
    const mask = webMasks.get(agent)
    const section = guidance.get(agent)
    attachedNotes.delete(agent)
    webMasks.delete(agent)
    guidance.delete(agent)
    attached.delete(agent)
    sessions.delete(agent.session)
    snapshots.delete(agent)
    webSnapshots.delete(agent)
    openTurns.delete(agent)
    speakUpTurns.delete(agent)
    speakUpBindings.get(agent)?.()
    speakUpBindings.delete(agent)
    if (dispose) { notes?.dispose(); mask?.dispose(); section?.() }
  }
  const usable = (agent: Agent) => agent.ctx.fiber.uid !== null && agent.ctx.fiber.state !== FiberState.UNLOADING
  let checked = false
  const checkTools = (key: object) => {
    if (checked) return
    checked = true
    for (const name of policyTools) {
      const upstream = lookup(name, key)
      const problem = upstream === undefined ? 'was not registered'
        : name !== 'interrupt_agent' && describeTool(name, upstream.description) === undefined
          ? 'does not contain the expected completion sentence' : undefined
      if (upstream && name !== 'interrupt_agent' && problem) settings?.reportSnippetFailure(config.mode, name)
      if (problem) ctx.logger.error(`Cozy (${config.presetId}): official ${name} ${problem}; Cozy leaves the official description unchanged.`)
    }
  }

  const sync = (agent: Agent, contributions: Map<PolicyTool, Contribution>, key: object) => {
    for (const toolName of policyTools) {
      const upstream = lookup(toolName, key)
      const current = contributions.get(toolName)
      if (current !== undefined) {
        if (current.upstream === upstream) continue
        contributions.delete(toolName)
        current.dispose()
      }
      if (upstream === undefined) continue
      if (toolName !== 'interrupt_agent' && child(agent)) {
        contributions.set(toolName, { upstream, dispose: agent.ctx.tools.restrict({ deny: [toolName] }) })
        continue
      }
      if (lookup(toolName, agent) !== upstream) continue
      const description = toolName === 'interrupt_agent' ? `${interruptPrefix} ${upstream.description}`
        : describeTool(toolName, upstream.description)
      if (description === undefined) continue
      const { guidance, ...withoutGuidance } = upstream
      const override = toolName === 'interrupt_agent' ? { ...upstream, description } : { ...withoutGuidance, description }
      if (toolName !== 'interrupt_agent') {
        override.execute = delegationExecute(ctx, upstream, toolName === 'subagent' ? 'spawn' : 'fork',
          exec => exec.agent === agent ? snapshots.get(agent)?.model : undefined)
      }
      contributions.set(toolName, { upstream, dispose: agent.ctx.tools.register(override) })
    }
  }

  const syncWeb = (agent: Agent, key: object) => {
    const { webSearch, webFetch } = webFor(agent)
    const names = [...(webSearch ? [] : ['web_search']), ...(webFetch ? [] : ['web_fetch'])]
      .filter(name => hasRoot || lookup(name, key) !== undefined)
    const previous = webMasks.get(agent)
    if (previous?.names.length === names.length && names.every((name, i) => previous.names[i] === name)) return
    webMasks.delete(agent)
    previous?.dispose()
    if (names.length > 0) webMasks.set(agent, { names, dispose: agent.ctx.tools.restrict({ deny: names }) })
  }

  const syncNotes = (agent: Agent) => {
    if (settings === undefined) return
    const currentSettings = settings
    const prompt = promptFor(agent)
    const description = child(agent) ? prompt.notesInstructionSubagent : prompt.notesInstructionMain
    const previous = attachedNotes.get(agent)
    if (previous?.description === description) return
    previous?.dispose()
    const definition = notesTool(description, agent, owner.owns, currentSettings.notes, currentSettings.currentNotesWordLimit)
    attachedNotes.set(agent, { description, dispose: agent.ctx.tools.register(definition) })
  }

  const pass = () => {
    for (const agent of ctx.agents.list()) {
      if (!attached.has(agent) && usable(agent) && belongs(agent)) adopt(agent)
    }
    for (const [agent, contributions] of attached) {
      if (!usable(agent)) {
        forget(agent)
      } else if (!belongs(agent)) {
        // A session that has not started can be moved to another preset or revision.
        forget(agent, true)
        for (const contribution of contributions.values()) contribution.dispose()
      } else if (revision !== undefined) {
        checkTools(revision)
        sync(agent, contributions, revision)
        syncNotes(agent)
        syncWeb(agent, revision)
      }
    }
  }

  // Every registration made here emits `tools/change` again, so repeat until a pass changes nothing.
  let running = false
  let stale = false
  let stopped = false
  const reconcile = () => {
    if (stopped) return
    stale = true
    if (running) return
    running = true
    try {
      while (stale) {
        stale = false
        pass()
      }
    } finally {
      running = false
    }
  }

  const safeReconcile = () => {
    try { reconcile() } catch (error) { ctx.logger.error(error) }
  }

  ctx.on('agent/created', ({ agent }) => {
    if (!attached.has(agent) && belongs(agent)) adopt(agent)
    safeReconcile()
  })
  ctx.on(scopeEvent, (id, key, currentSettings) => {
    if (id !== config.revision || revision !== undefined) return
    revision = key
    settings = currentSettings
    safeReconcile()
  })
  ctx.on(settingsChangedEvent, changed => {
    if (changed !== settings) return
    for (const agent of attached.keys()) {
      if (!openTurns.has(agent)) webSnapshots.set(agent, currentWebTools())
    }
    safeReconcile()
  })
  ctx.on('agent/disposed', ({ agent }) => { forget(agent) })
  // Covers provider changes and sessions moved into or out of this revision before their first turn.
  ctx.on('tools/change', safeReconcile)
  ctx.effect(() => () => {
    stopped = true
    for (const [agent, contributions] of attached) {
      const live = usable(agent)
      forget(agent, live)
      if (live) for (const contribution of contributions.values()) contribution.dispose()
    }
  }, 'cozy.policy')
  ctx.provide(revisionService, owner)
  reconcile()
}
