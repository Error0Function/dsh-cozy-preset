import type { Context } from '@deepseek-ai/cordis'
import type { Agent } from '@deepseek-ai/dsh-agent'
import type {} from '@deepseek-ai/dsh-agent-preset-registry'
import type {} from '@deepseek-ai/dsh-commands'
import { createUserMessage } from '@deepseek-ai/dsh-llm'
import type { ProjectionDefinition } from '@deepseek-ai/dsh-session-projection'
import type {} from '@deepseek-ai/dsh-skill'
import { z } from 'zod'
import type { CreatorStore } from './creator-store.ts'
import { childCreatorPrompt, childCreatorRetirement, mainCreatorPrompt, mainCreatorRetirement } from './creator-prompt.ts'
import { delegationDepthOf } from './depth.ts'
import { hostCopy } from './host-locale.ts'
import { policyService, registeredTool } from './revision.ts'

const creatorTools = ['cordis_inspect', 'plugin_manager', 'plugin_market'] as const
const creatorSource = 'cozy-creator'

declare module '@deepseek-ai/dsh-llm' {
  interface MessageSourceMap {
    [creatorSource]: { kind: typeof creatorSource; version: 1; enabled: boolean; form: 'notice'; summary: string }
  }
}

const creatorProjectionSchema = z.object({ inheritedEventCount: z.number().int().nonnegative(), own: z.boolean().optional(), inherited: z.boolean().optional() })
type CreatorProjection = z.infer<typeof creatorProjectionSchema>

const creatorProjection: ProjectionDefinition<'cozy.creator-mode', CreatorProjection> = {
  key: 'cozy.creator-mode',
  stateVersion: 1,
  stateSchema: creatorProjectionSchema,
  init: (_header, inheritedEventCount) => ({ inheritedEventCount }),
  apply(state, event) {
    if (event.type !== 'user/message') return state
    const { source } = event.data
    if (source.kind !== creatorSource || source.version !== 1 || typeof source.enabled !== 'boolean') return state
    const seat = event.seq < state.inheritedEventCount ? 'inherited' : 'own'
    return source.enabled === state[seat] ? state : { ...state, [seat]: source.enabled }
  },
}

interface ActiveCreator {
  enabled: boolean
  reconcile(enabled: boolean): void
  relabel(description: string): void
}

/** Bind the creator command, turn-scoped capabilities and logged notices to each live Cozy Agent.
 * @param ctx - Cozy Host context with the agent and session projection registries.
 * @param store - Persistent requested mode by session; read again at each turn start.
 */
export async function installCreator(ctx: Context, store: CreatorStore): Promise<void> {
  const notices = await ctx.sessionProjections.register(creatorProjection)
  const active = new Map<Agent, ActiveCreator>()
  const bySession = new Map<Agent['session'], Agent>()
  const bindings = new Map<Agent, { dispose(): Promise<void> }>()
  const pending = new Set<Agent>()
  const owns = (agent: Agent) => ctx.agentPresets.serviceFor(agent, policyService)?.owns(agent) === true
  const attach = async (agent: Agent, signal?: AbortSignal) => {
    if (pending.has(agent) || bindings.has(agent) || !owns(agent) || agent.ctx.fiber.uid === null) return
    pending.add(agent)
    try {
      const binding = await agent.ctx.plugin({ inject: ['commands', 'skills', 'tools'], apply(scope) {
        const child = delegationDepthOf(agent) >= 1
        const toolMasks = new Map<string, () => void>()
        let skillMasks: (() => void)[] = []
        let maskedMode: boolean | undefined
        const state: ActiveCreator = { enabled: store.read(agent.id), relabel: () => {}, reconcile(enabled) {
          state.enabled = enabled
          if (maskedMode !== enabled) {
            maskedMode = enabled
            for (const dispose of skillMasks) dispose()
            skillMasks = (enabled ? ['official-plugins', 'personalized-pages'] : ['dsh-doc']).map(name =>
              scope.skills.register({ name, description: 'Unavailable in this mode.', source: 'runtime', content: '',
                invocation: { modelInvocable: false, userInvocable: false } }))
          }
          if (enabled) {
            for (const [name, dispose] of toolMasks) { toolMasks.delete(name); dispose() }
          } else {
            for (const name of creatorTools) {
              if (toolMasks.has(name) || !registeredTool(ctx, name, agent)) continue
              // tools/change emits synchronously while registration is still returning its disposer.
              toolMasks.set(name, () => {})
              try { toolMasks.set(name, scope.tools.restrict({ deny: [name] })) }
              catch (error) { toolMasks.delete(name); throw error }
            }
          }
        } }
        active.set(agent, state)
        bySession.set(agent.session, agent)
        scope.effect(() => () => { active.delete(agent); bySession.delete(agent.session) })
        state.reconcile(state.enabled)
        scope.on('agent/pre-step', async ({ agent: subject, signal }, next) => {
          const decision = await next()
          if (subject !== agent || !owns(agent) || signal.aborted || decision.kind !== 'enter' || decision.messages.length === 0) return decision
          const { enabled } = state
          // Only committed user/message events advance this projection, including on resume.
          const committed = notices.stateOf(agent.session)
          // A fork must record its own on notice even when its parent already recorded one.
          if (enabled === (committed.own ?? (enabled ? false : committed.inherited ?? false))) return decision
          const copy = hostCopy(ctx)
          const text = enabled ? (child ? childCreatorPrompt : mainCreatorPrompt)
            : (child ? childCreatorRetirement : mainCreatorRetirement)
          const message = createUserMessage({ content: [{ type: 'text', text }], source: {
            kind: creatorSource, version: 1, enabled, form: 'notice', summary: enabled ? copy.creatorAppliedOn : copy.creatorAppliedOff,
          } })
          return { ...decision, messages: [...decision.messages, message] }
        }, { prepend: true })
        const registerCommand = (description: string) => scope.commands.register({
          name: 'creator', description,
          async handler({ agent: subject, rawInput, signal }) {
            const copy = hostCopy(ctx)
            if (subject !== agent || !owns(agent)) return { kind: 'error', text: copy.creatorUnavailable }
            if (rawInput.trim()) return { kind: 'error', text: copy.creatorArguments }
            try {
              const enabled = await store.update(agent.id, before => !before, signal)
              return { kind: 'success', text: enabled ? copy.creatorOn : copy.creatorOff }
            } catch (error) {
              signal.throwIfAborted()
              ctx.logger.error('Cozy could not save creator mode', error)
              return { kind: 'error', text: copy.creatorSaveFailed }
            }
          },
        })
        let label = hostCopy(ctx).creatorDescription
        let unregister = registerCommand(label)
        state.relabel = next => {
          if (next === label) return
          unregister()
          unregister = registerCommand(next)
          label = next
        }
      } })
      if (owns(agent) && !signal?.aborted) bindings.set(agent, binding)
      else await binding.dispose()
    } finally { pending.delete(agent) }
  }
  ctx.on('agent/created', async ({ agent, source, signal }) => {
    if (!owns(agent)) return
    const { header } = agent.session
    if (source === 'startup' && header.origin === 'subagent' && header.parentSession !== undefined) {
      const parent = ctx.agents.get(header.parentSession)
      const parentState = parent && owns(parent) && active.get(parent)
      if (parentState) await store.update(agent.id, () => parentState.enabled, signal)
    }
    signal?.throwIfAborted()
    await attach(agent, signal)
  }, { global: true })
  ctx.on('agent/disposed', ({ agent }) => { bindings.delete(agent) }, { global: true })
  ctx.on('session/event', (session, event) => {
    if (event.type !== 'turn/start') return
    const agent = bySession.get(session)
    if (agent && owns(agent)) active.get(agent)?.reconcile(store.read(agent.id))
  }, { global: true })
  ctx.on('agent-preset/selected', id => {
    const agent = ctx.agents.get(id)
    if (!agent) return
    if (owns(agent)) void attach(agent).catch(error => ctx.logger.error(error))
    else {
      const binding = bindings.get(agent)
      bindings.delete(agent)
      void binding?.dispose().catch(error => ctx.logger.error(error))
    }
  })
  // Settings can emit while describing the locale. Defer and share one read across active agents.
  let relabelQueued = false
  const relabel = () => {
    if (relabelQueued || active.size === 0) return
    relabelQueued = true
    queueMicrotask(() => {
      try {
        if (active.size === 0) return
        const description = hostCopy(ctx).creatorDescription
        for (const [agent, state] of active) if (owns(agent)) state.relabel(description)
      } catch (error) {
        ctx.logger.error('Cozy could not refresh the creator command description', error)
      } finally { relabelQueued = false }
    })
  }
  ctx.on('loader/volatile-update', relabel, { global: true })
  ctx.on('settings/document-updated', ns => { if (ns === 'locale') relabel() })
  ctx.on('tools/change', () => {
    for (const [agent, state] of active) if (!state.enabled && owns(agent)) state.reconcile(false)
  })
  ctx.effect(() => async () => { await Promise.all([...bindings.values()].map(binding => binding.dispose())) })
}
