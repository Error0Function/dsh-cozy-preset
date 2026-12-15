import assert from 'node:assert/strict'
import { test } from 'node:test'
import type { Context } from '@deepseek-ai/cordis'
import { assembleContextFor, type Agent } from '@deepseek-ai/dsh-agent'
import { resolveChildAgentOptions } from '@deepseek-ai/dsh-subagent'
import { ReasoningEffortId, ToolCallId } from '@deepseek-ai/dsh-llm'
import type { ToolExecutionToken } from '@deepseek-ai/dsh-tools'
import Cozy, { settingsService } from '../src/index.ts'
import { resolveModeDisplayNames } from '../src/mode-names.ts'
import { cozyPreset, modes } from '../src/preset.ts'
import { builtinPromptPresets, describeTool, descriptions, interruptPrefix } from '../src/prompt.ts'
import { delegationExecute } from '../src/delegation.ts'
import { apply as applyPolicy, Config as policyConfig } from 'dsh-cozy-preset/policy'
import { locateEvent, policyService, scopeEvent } from '../src/revision.ts'
import { names, startHost } from './cozy-host.ts'

const markers = { solo: builtinPromptPresets['cozy-solo-default'].delegationPolicy, lead: builtinPromptPresets['cozy-lead-default'].delegationPolicy }

test('each policy reaches the prompt, the tool registry, and the PTC SDK', async (t) => {
  const { host, spawn, create, sections, policy, officialGuidance, tool } = await startHost(t)
  const hasRoot = typeof host.tools.setRoot === 'function'
  const sectionName = hasRoot ? 'tool:subagent' : 'dsh-cozy-preset:delegation'
  let spawnFiber = await host.plugin(spawn, { providerName: 'spawn' })

  for (const mode of ['solo', 'lead'] as const) {
    const marker = markers[mode]
    const definition = await host.plugin(Cozy, {})
    const preset = modes[mode].id
    assert.equal((await host.agentPresets.resolve(preset)).broken, undefined)
    assert.deepEqual((await host.agentPresets.list()).filter(row => row.id.startsWith('cozy-')).map(row => row.id), ['cozy-solo', 'cozy-lead'])
    const root = await create(0, preset)
    const child = await create(1, preset)
    try {
      const policyText = await policy(root.agent)
      assert.ok(policyText.startsWith(marker + '\n\n'))
      assert.match(policyText, /Start independent delegations with `subagent` or `subagent_fork` together/)
      const subagents = host.subagents
      Object.defineProperty(subagents, 'maxActiveSubagents', { configurable: true, get: () => 13 })
      try {
        assert.match(await policy(root.agent), /The concurrency limit of all the subagents is 13\./)
      } finally {
        Reflect.deleteProperty(subagents, 'maxActiveSubagents')
      }
      const rootSections = await sections(root.agent)
      const copy = builtinPromptPresets[`cozy-${mode}-default`]
      for (const [agent, style, collaboration] of [[root.agent, copy.workingStyleMain, copy.collaborationMain], [child.agent, copy.workingStyleSubagent, copy.collaborationSubagent]] as const) {
        const { sections: sectionsForAgent, contexts } = await host.systemPrompt.assemble(assembleContextFor(agent))
        assert.ok(contexts.find(row => row.name === 'working-directory:current')?.text.includes(JSON.stringify(agent.session.header.cwd)))
        assert.ok(contexts.find(row => row.name === 'sandbox:policy')?.text.startsWith('Current DSH file policy:'))
        assert.equal(sectionsForAgent.find(row => row.name === 'deployment:persona-prefix')?.text, style)
        assert.equal(sectionsForAgent.find(row => row.name === 'dsh-cozy-preset:collaboration')?.text, collaboration)
        assert.ok(sectionsForAgent.findIndex(row => row.name === 'dsh-cozy-preset:collaboration') < sectionsForAgent.findIndex(row => row.name === sectionName))
        assert.ok(tool('interrupt_agent', agent)?.description.startsWith(interruptPrefix + ' '))
      }
      assert.ok(rootSections.find(row => row.name === 'tools:sdk')?.text.includes(descriptions.subagent))
      assert.ok((await officialGuidance(root.agent)).every(row => row.text === '' || (hasRoot && row.name === sectionName && row.text === policyText)))
      await using lease = await host.agentPresets.acquireScope(preset)
      for (const name of names) {
        const visible = tool(name, root.agent)!
        const original = (host.agentPresets.serviceFor(root.agent, policyService)?.registeredTool(name, lease.key) ?? host.tools.get(name, lease.key))!
        assert.ok(visible.description.startsWith(descriptions[name]))
        assert.equal(visible.description, describeTool(name, original.description))
        assert.notEqual(visible, original)
        assert.equal(visible.parameters, original.parameters)
        assert.equal(visible.output, original.output)
        assert.equal(tool(name, child.agent), undefined)
      }
      if (mode === 'solo') {
        // The official tool follows its provider; Cozy's description has to follow the official tool.
        await spawnFiber.dispose()
        assert.equal(tool('subagent', root.agent), undefined)
        const provider = host.subagents.registerProvider({
          name: 'spawn',
          inheritsParentContext: false,
          capabilities: { agentOptions: true, agentPreset: true, outputSchema: true, depthLimit: true },
          async start() { throw new Error('test provider reached') },
        })
        const restored = tool('subagent', root.agent)!
        assert.ok(restored.description.startsWith(descriptions.subagent))
        assert.equal(tool('subagent', child.agent), undefined)
        const callId = ToolCallId('test-delegation')
        const args = { description: 'Reach the test provider', prompt: 'Check activation' }
        try {
          await assert.rejects(async () => restored.execute(args, {
            callId, rootCallId: callId, token: Symbol() as ToolExecutionToken, name: 'subagent',
            arguments: args, agent: root.agent, signal: new AbortController().signal,
            deferContext() {}, concludeTurn() {},
          }), /test provider reached/)
        } finally { provider() }
        spawnFiber = await host.plugin(spawn, { providerName: 'spawn' })
        assert.ok(tool('subagent', root.agent)?.description.startsWith(descriptions.subagent))
      }
      assert.ok(tool('send_message', child.agent))
      assert.equal(await policy(child.agent), '')
      assert.ok(!JSON.stringify(await sections(child.agent)).includes('Delegation depth for'))

      // Removing the plugin withdraws the mode from the roster; sessions already running keep their revision.
      await definition.dispose()
      assert.ok(!(await host.agentPresets.list()).some(row => row.id === preset))
      assert.ok(tool('subagent', root.agent)?.description.startsWith(descriptions.subagent))
      assert.ok((await policy(root.agent)).includes(marker))
      assert.equal(tool('subagent', child.agent), undefined)
    } finally {
      await child.dispose()
      await root.dispose()
      await definition.dispose()
    }
  }
})

test('an existing session uses the current notes store and limit after Cozy reloads', async t => {
  const { host, create, tool } = await startHost(t)
  const first = await host.plugin(Cozy, { notesWordLimit: 2 })
  const session = await create()
  const { agent } = session
  const notes = tool('cozy_notes', agent)!
  const call = (args: Record<string, string>) => {
    const callId = ToolCallId('reload-notes')
    return notes.execute(args, { callId, rootCallId: callId, token: Symbol() as ToolExecutionToken,
      name: notes.name, arguments: args, agent, signal: new AbortController().signal, deferContext() {}, concludeTurn() {} })
  }
  try {
    agent.session.append('turn/start', { turn: 1 })
    assert.equal(await call({ action: 'write', content: 'saved' }), 'Notes saved (1/2 words).')
    await first.dispose()
    await assert.rejects(call({ action: 'read' }), /Cozy notes are unavailable/)
    await assert.rejects(call({ action: 'write', content: 'lost' }), /Cozy notes are unavailable/)
    const second = await host.plugin(Cozy, { notesWordLimit: 3 })
    try {
      assert.equal(await call({ action: 'read' }), 'Session notes (1/3 words):\nsaved')
      assert.equal(await call({ action: 'edit', old_string: 'saved', new_string: 'saved again' }), 'Notes saved (2/3 words).')
      assert.equal(host.get(settingsService)?.notes.read(agent.id), 'saved again')
    } finally { await second.dispose() }
  } finally { await session.dispose(); await first.dispose() }
})

test('a session that has not started follows the preset it is moved to', async (t) => {
  const { host, spawn, create, policy, officialGuidance, tool } = await startHost(t)
  await host.plugin(spawn, { providerName: 'spawn' })
  const removePlain = await host.agentPresets.register({
    id: 'plain',
    plugins: [{ id: 'tool-subagent', name: '@deepseek-ai/dsh-tool-subagent', config: { provider: 'spawn', toolName: 'subagent' } }],
  })
  const cozy = async (agent: Agent, marker: string) => {
    await using lease = await host.agentPresets.acquireScope('cozy-solo')
    for (const name of names) {
      const visible = tool(name, agent)!
      assert.ok(visible.description.startsWith(descriptions[name]))
      assert.equal(visible.parameters, (host.agentPresets.serviceFor(agent, policyService)?.registeredTool(name, lease.key) ?? host.tools.get(name, lease.key))!.parameters)
    }
    assert.ok((await policy(agent)).includes(marker))
    assert.ok((await officialGuidance(agent)).every(row => row.text === '' || (typeof host.tools.setRoot === 'function' && row.name === 'tool:subagent' && row.text.includes(marker))))
  }

  const first = await host.plugin(Cozy, {})
  let second: Awaited<ReturnType<typeof host.plugin>> | undefined
  const session = await create()
  try {
    await cozy(session.agent, markers.solo)

    await using plain = await host.agentPresets.acquireScope('plain')
    const original = host.tools.get('subagent', plain.key)!
    await host.agentPresets.recompose(session.agent.ctx, 'plain')
    assert.equal(tool('subagent', session.agent)?.description, original.description)
    if (typeof host.tools.setRoot !== 'function') assert.equal(await policy(session.agent), '')
    assert.ok((await officialGuidance(session.agent)).find(row => row.name === 'tool:subagent')?.text)

    await host.agentPresets.recompose(session.agent.ctx, 'cozy-solo')
    await cozy(session.agent, markers.solo)

    // A configuration change registers a new revision while the old one still holds this session.
    await first.dispose()
    second = await host.plugin(Cozy, { soloPromptPreset: 'cozy-lead-default' })
    assert.ok((await policy(session.agent)).includes(markers.solo))
    await host.agentPresets.recompose(session.agent.ctx, 'cozy-solo')
    assert.equal(host.get(settingsService)?.currentPrompt('solo').delegationPolicy, markers.lead)
    await cozy(session.agent, markers.lead)
  } finally {
    await session.dispose()
    await second?.dispose()
    await first.dispose()
    await removePlain()
  }
})

test('a policy row gets its scope key from the plugin that registered its revision', async (t) => {
  const { host, spawn, create, tool } = await startHost(t)
  await host.plugin(spawn, { providerName: 'spawn' })
  const asked: string[] = []
  const answers: { revision: string; key: object }[] = []
  host.on(locateEvent, (revision) => { asked.push(revision) })
  host.on(scopeEvent, (revision, key) => { answers.push({ revision, key }) })
  const settled = async (done: () => boolean) => {
    for (let turn = 0; turn < 500 && !done(); turn++) await new Promise(resolve => setImmediate(resolve))
    assert.ok(done())
  }

  // Registered without the plugin, the row asks once it has an agent and leaves the official tool alone until answered.
  const remove = await host.agentPresets.register(cozyPreset('solo', 'manual', 'Cozy test preset', () => {}))
  const session = await create()
  await using lease = await host.agentPresets.acquireScope('cozy-solo')
  const original = (host.agentPresets.serviceFor(session.agent, policyService)?.registeredTool('subagent', lease.key) ?? host.tools.get('subagent', lease.key))!
  try {
    assert.deepEqual(asked, ['manual'])
    assert.equal(tool('subagent', session.agent)?.description, original.description)
    host.emit(scopeEvent, 'another revision', lease.key)
    assert.equal(tool('subagent', session.agent)?.description, original.description)
    host.emit(scopeEvent, 'manual', lease.key)
    assert.ok(tool('subagent', session.agent)?.description.startsWith(descriptions.subagent))
  } finally {
    await session.dispose()
    await remove()
  }

  // The plugin answers once its preset has loaded, and again when its own row asks.
  answers.length = 0
  const plugin = await host.plugin(Cozy, {})
  try {
    await settled(() => answers.length === 2)
    const [{ revision, key }] = answers
    await using lease = await host.agentPresets.acquireScope('cozy-solo')
    assert.equal(key, lease.key)
    host.emit(locateEvent, 'manual')
    host.emit(locateEvent, revision)
    await settled(() => answers.length === 3)
    assert.deepEqual(answers[2], { revision, key })
  } finally { await plugin.dispose() }
})

test('the Loader updates both settings without changing the open turn', async t => {
  const { host, create, loader, policy } = await startHost(t, true)
  const loaded = [...loader.entries()].find(entry => entry.options.id === 'cozy-fixture')!
  assert.ok(loaded?.fiber)
  const fiber = loaded.fiber
  const settings = host.get(settingsService)!
  const root = await create()
  const session = root.agent.session
  try {
    session.append('turn/start', { turn: 1 })
    const original = await policy(root.agent)
    const route = { provider: 'fixture', model: 'smaller' }
    await loaded.update({ config: { soloPromptPreset: 'cozy-lead-default', subagentModel: route } })
    assert.equal(loaded.fiber, fiber)
    assert.equal(host.get(settingsService), settings)
    assert.deepEqual(settings.currentSubagentModel(), route)
    assert.equal(settings.currentPrompt('solo').delegationPolicy, markers.lead)
    assert.equal(await policy(root.agent), original)
    session.append('turn/end', { turn: 1, reason: { kind: 'completed' } })
    session.append('turn/start', { turn: 2 })
    const owner = host.agentPresets.serviceFor(root.agent, policyService)!
    assert.equal(owner.promptFor(root.agent).delegationPolicy, markers.lead)
    await loaded.update({ config: {} })
    assert.equal(loaded.fiber, fiber)
    assert.equal(settings.currentSubagentModel(), undefined)
    assert.equal(owner.promptFor(root.agent).delegationPolicy, markers.lead)
    session.append('turn/end', { turn: 2, reason: { kind: 'completed' } })
    session.append('turn/start', { turn: 3 })
    assert.equal(owner.promptFor(root.agent).delegationPolicy, markers.solo)
  } finally { await root.dispose() }
})

test('spawn and fork preflight the route captured for their parent turn', async t => {
  const { host, spawn, create, loader, tool } = await startHost(t, true)
  await host.plugin(spawn, { providerName: 'spawn' })
  const loaded = [...loader.entries()].find(entry => entry.options.id === 'cozy-fixture')!
  const first = { provider: 'fixture', model: 'first' }
  const second = { provider: 'fixture', model: 'second', reasoningEffort: 'high' }
  const third = { provider: 'fixture', model: 'third' }
  const inherited = ReasoningEffortId('medium')
  await loaded.update({ config: { subagentModel: first } })
  const nativeSettings = await import('@deepseek-ai/dsh-tool-subagent/model-selection-settings')
  const defaultModel = { provider: 'fixture', model: 'native' }
  await host.plugin(nativeSettings.default, { defaultModel })
  const selection = host.get('subagentModelSelection')!
  assert.deepEqual(selection.defaultRoute(), defaultModel)
  const nativeDefault = t.mock.method(selection, 'defaultRoute')
  const root = await create(0, 'cozy-solo', { ...first, reasoningEffort: inherited })
  const session = root.agent.session
  const preflights: object[] = []
  const activation: { provider: string; agentOptions?: object }[] = []
  let rejectRoute = false
  let changeProvider = false
  let backendChanged = false
  let local = false
  const actualGetProvider = host.subagents.getProvider.bind(host.subagents)
  const backends = new Map(['spawn', 'fork'].map(name => {
    const provider = actualGetProvider(name)!
    return [name, { provider, external: { ...provider, continuable: false as const } }] as const
  }))
  t.mock.method(host.subagents, 'getProvider', (name: string) => {
    const backend = backends.get(name)
    if (!backend) return actualGetProvider(name)
    if (backendChanged) return undefined
    return local ? backend.provider : backend.external
  })
  t.mock.method(host.get('llm')!, 'resolveCallConfig', (route: object) => {
    if (rejectRoute) throw new Error('invalid fixture route')
    preflights.push(route)
    if (changeProvider) backendChanged = true
  })
  t.mock.method(host.subagents, 'startActivation', (spec: typeof activation[number]) => {
    activation.push(spec)
    return { name: 'test-child' }
  })
  const executeBoth = async () => {
    for (const name of names) {
      const args = { description: 'Check the child route', prompt: 'Record the route' }
      const callId = ToolCallId('route-test')
      assert.deepEqual(await tool(name, root.agent)!.execute(args, {
        callId, rootCallId: callId, token: Symbol() as ToolExecutionToken, name,
        arguments: args, agent: root.agent, signal: new AbortController().signal,
        deferContext() {}, concludeTurn() {},
      }), { kind: 'activation', name: 'test-child' })
    }
  }
  try {
    session.append('turn/start', { turn: 1 })
    await loaded.update({ config: { subagentModel: second } })
    await executeBoth()
    session.append('turn/end', { turn: 1, reason: { kind: 'completed' } })
    session.append('turn/start', { turn: 2 })
    await executeBoth()
    const inheritedRoute = { ...first, reasoningEffort: inherited }
    assert.deepEqual(preflights, [inheritedRoute, inheritedRoute, second, second])
    for (const row of activation.slice(0, 2)) {
      assert.equal(Object.hasOwn(row.agentOptions!, 'reasoningEffort'), false)
      assert.equal(resolveChildAgentOptions(root.agent, row.agentOptions, 1).reasoningEffort, inherited)
    }
    assert.deepEqual(activation.map(row => [row.provider, row.agentOptions]), [
      ['spawn', first], ['fork', first], ['spawn', second], ['fork', second],
    ])
    rejectRoute = true
    await assert.rejects(executeBoth, /invalid fixture route/)
    assert.equal(activation.length, 4)
    rejectRoute = false
    await loaded.update({ config: { subagentModel: third } })
    session.append('turn/end', { turn: 2, reason: { kind: 'completed' } })
    session.append('turn/start', { turn: 3 })
    await executeBoth()
    assert.deepEqual(preflights.slice(-2), [third, third])
    for (const row of activation.slice(-2)) {
      assert.deepEqual(row.agentOptions, third)
      assert.equal(Object.hasOwn(resolveChildAgentOptions(root.agent, row.agentOptions, 1), 'reasoningEffort'), false)
    }
    await loaded.update({ config: {} })
    session.append('turn/end', { turn: 3, reason: { kind: 'completed' } })
    session.append('turn/start', { turn: 4 })
    await executeBoth()
    assert.deepEqual(activation.slice(-2).map(row => row.agentOptions), [undefined, undefined])
    assert.deepEqual(activation[0].agentOptions, first)
    assert.equal(nativeDefault.mock.callCount(), 0)
    await loaded.update({ config: { subagentModel: first } })
    session.append('turn/end', { turn: 4, reason: { kind: 'completed' } })
    session.append('turn/start', { turn: 5 })
    changeProvider = true
    const count = activation.length
    await assert.rejects(executeBoth, /changed while resolving the child LLM route/)
    assert.equal(activation.length, count)
    changeProvider = backendChanged = false
    const noLlm = { subagents: host.subagents, get: () => undefined }
    const args = { description: 'Check the missing LLM', prompt: 'Check preflight' }
    const callId = ToolCallId('no-llm-test')
    const source = tool('subagent', root.agent)!
    await assert.rejects(async () => delegationExecute(noLlm, source, 'spawn', () => first)(args, {
      agent: root.agent, name: source.name, arguments: args, callId, rootCallId: callId,
      token: Symbol() as ToolExecutionToken, signal: new AbortController().signal, deferContext() {}, concludeTurn() {},
    }), /the `llm` service is unavailable/)
    assert.equal(activation.length, count)
    local = true
    const preflightCount = preflights.length
    await executeBoth()
    assert.equal(preflights.length, preflightCount)
    assert.deepEqual(activation.slice(-2).map(row => row.agentOptions), [first, first])
  } finally { await root.dispose() }
})

test('delegation forwards optional name and cwd and reads the parent live model selection', async t => {
  const { host, spawn, create, tool } = await startHost(t, true)
  await host.plugin(spawn, { providerName: 'spawn' })
  const root = await create(0, 'cozy-solo', { provider: 'fixture', model: 'smaller', reasoningEffort: ReasoningEffortId('medium') })
  root.agent.model.select({ provider: 'fixture', model: 'smaller', reasoningEffort: ReasoningEffortId('low') })
  const signal = new AbortController().signal
  const args = { description: 'Check named route', prompt: 'Record the route', cwd: 'child', name: 'worker-1' }
  const route = { provider: 'fixture', model: 'smaller' }
  const source = tool('subagent_fork', root.agent)!
  const actualGetProvider = host.subagents.getProvider.bind(host.subagents)
  const provider = actualGetProvider('fork')!
  const external = { ...provider, continuable: false as const }
  t.mock.method(host.subagents, 'getProvider', (name: string) =>
    name === 'fork' ? external : actualGetProvider(name))
  assert.equal(host.subagents.getProvider('spawn'), actualGetProvider('spawn'))
  const preflights: object[] = []
  t.mock.method(host.get('llm')!, 'resolveCallConfig', (cfg: object) => { preflights.push(cfg) })
  const activation = t.mock.method(host.subagents, 'startActivation', () => ({ name: 'worker-1' }))
  const callId = ToolCallId('named-route-test')
  try {
    assert.deepEqual(await delegationExecute(host, source, 'fork', () => route)(args, {
      callId, rootCallId: callId, token: Symbol() as ToolExecutionToken, name: 'subagent_fork',
      arguments: args, agent: root.agent, signal, deferContext() {}, concludeTurn() {},
    }), { kind: 'activation', name: 'worker-1' })
    assert.deepEqual(preflights, [{ ...route, reasoningEffort: 'low' }])
    assert.deepEqual(activation.mock.calls.map(call => call.arguments[0]), [{
      provider: 'fork', label: args.description, name: args.name, signal, delivery: 'parent',
      parent: root.agent, agentOptions: route, cwd: args.cwd, maxDepth: 1, prompt: [{ type: 'text', text: args.prompt }],
    }])
  } finally { await root.dispose() }
})

test('startup reports all missing host capabilities in one error', () => {
  const ctx = { agentPresets: {}, agents: {}, systemPrompt: {}, tools: {}, subagents: {} } as Context
  assert.throws(() => applyPolicy(ctx, policyConfig({ presetId: 'cozy-solo', revision: 'fixture', mode: 'solo' })), {
    message: [
      'Cozy startup self-check failed (cozy-solo):',
      '- Missing agentPresets.composedPreset()',
      '- Missing agentPresets.serviceFor()',
      '- Missing agents.list()',
      '- Missing systemPrompt.section()',
      '- Missing systemPrompt.getSectionOrder()',
      '- Missing tools.get()',
      '- Missing tools.register()',
      '- Missing tools.restrict()',
      '- Missing subagents.getProvider()',
      '- Missing subagents.resolveMaxDepth()',
      '- Missing subagents.startActivation()',
      '- Missing prompt section order TOOL_SUBAGENT',
      '- Missing prompt section order DEPLOYMENT_PERSONA_PREFIX',
      '- Missing prompt section order DEPLOYMENT_PERSONA_SUFFIX',
    ].join('\n'),
  })
})

test('unrecognized upstream tool wording is never replaced', () => {
  for (const tool of names) {
    assert.equal(describeTool(tool, 'Different upstream wording.'), undefined)
    assert.equal(describeTool(tool, 'Start. This tool starts an independently managed subagent and immediately returns its id.'), undefined)
  }
})
test('web tool switches are independent and take effect at turn boundaries', async t => {
  const { host, create, loader, sections, tool } = await startHost(t, true)
  const web = host.get('web')!
  t.mock.method(web, 'searchReady', async () => true)
  t.mock.method(web, 'fetchReady', async () => true)
  const loaded = [...loader.entries()].find(entry => entry.options.id === 'cozy-fixture')!
  const fiber = loaded.fiber
  const settings = host.get(settingsService)!
  const root = await create()
  t.after(() => root.dispose())
  const expectTools = async (agent: Agent, webSearch: boolean, webFetch: boolean) => {
    const rows = await sections(agent)
    const section = (name: string) => rows.find(row => row.name === name)?.text ?? ''
    const sdk = section('tools:sdk')
    assert.equal(Boolean(tool('web_search', agent)), webSearch)
    assert.equal(Boolean(tool('web_fetch', agent)), webFetch)
    assert.equal(/\bweb_search:/.test(sdk), webSearch)
    assert.equal(/\bweb_fetch:/.test(sdk), webFetch)
    assert.equal(Boolean(section('tool:web_search')), webSearch)
    assert.equal(Boolean(section('tool:web_fetch')), webFetch)
    if (webSearch) assert.match(section('tool:web_search'), webFetch
      ? /Follow up with web_fetch when you need the full content of a specific result,/
      : /Use the returned source snippets when available,/)
  }
  await expectTools(root.agent, true, true)
  await loaded.update({ config: { webSearch: false } })
  await expectTools(root.agent, false, true)
  await loaded.update({ config: { webFetch: false } })
  await expectTools(root.agent, true, false)
  assert.deepEqual(settings.currentWebTools(), { webSearch: true, webFetch: false })
  root.agent.session.append('turn/start', { turn: 1 })
  await loaded.update({ config: { webSearch: false, webFetch: false } })
  assert.equal(loaded.fiber, fiber)
  await expectTools(root.agent, true, false)
  const child = await create(1)
  t.after(() => child.dispose())
  await expectTools(child.agent, false, false)
  root.agent.session.append('turn/end', { turn: 1, reason: { kind: 'completed' } })
  root.agent.session.append('turn/start', { turn: 2 })
  await expectTools(root.agent, false, false)
  root.agent.session.append('turn/end', { turn: 2, reason: { kind: 'completed' } })
  await loaded.update({ config: {} })
  await expectTools(root.agent, true, true)
  await expectTools(child.agent, true, true)
})

test('mode display names update independently, keep fixed IDs and prompts isolated, and preserve legacy sessions', async t => {
  const { host, spawn, create, loader, sections, policy } = await startHost(t, true)
  await host.plugin(spawn, { providerName: 'spawn' })
  const loaded = [...loader.entries()].find(entry => entry.options.id === 'cozy-fixture')!
  await loaded.update({ config: { soloDisplayName: 'Solo Alpha', leadDisplayName: 'Lead Beta' } })

  const waitNames = async (expectedSolo: string, expectedLead: string) => {
    const deadline = Date.now() + 3_000
    for (;;) {
      const list = (await host.agentPresets.list()).filter(row => row.id === 'cozy-solo' || row.id === 'cozy-lead')
      const namesById = Object.fromEntries(list.map(row => [row.id, row.name]))
      if (list.length === 2 && namesById['cozy-solo'] === expectedSolo && namesById['cozy-lead'] === expectedLead) return list
      if (Date.now() > deadline) assert.fail(`Timed out waiting for preset names: ${JSON.stringify(namesById)}`)
      await new Promise(resolve => setTimeout(resolve, 10))
    }
  }

  await waitNames('Solo Alpha', 'Lead Beta')
  const legacyLead = await create(0, 'cozy-lead')
  t.after(() => legacyLead.dispose())
  const beforeSections = await sections(legacyLead.agent)
  assert.ok(!JSON.stringify(beforeSections).includes('Lead Beta'))
  assert.ok((await policy(legacyLead.agent)).includes(markers.lead))

  await loaded.update({ config: { soloDisplayName: '  Solo Updated  ', leadDisplayName: '' } })
  await waitNames('Solo Updated', 'Cozy Lead')
  assert.ok((await policy(legacyLead.agent)).includes(markers.lead))
  assert.equal(beforeSections.length > 0, true)

  const warnings: string[] = []
  assert.deepEqual(resolveModeDisplayNames('Twin Mode', 'Twin Mode', msg => warnings.push(msg)), { solo: 'Cozy Solo', lead: 'Cozy Lead' })
  assert.equal(warnings.length, 1)
  await loaded.update({ config: { soloDisplayName: 'Twin Mode', leadDisplayName: 'Twin Mode' } })
  await waitNames('Cozy Solo', 'Cozy Lead')

  const freshSolo = await create(0, 'cozy-solo')
  t.after(() => freshSolo.dispose())
  assert.ok(!JSON.stringify(await sections(freshSolo.agent)).includes('Twin Mode'))
  assert.ok((await policy(freshSolo.agent)).includes(markers.solo))
})

test('turning Speak up off preserves the user step count for the next turn after re-enabling', async t => {
  const { host, loader } = await startHost(t, true)
  const loaded = [...loader.entries()].find(entry => entry.options.id === 'cozy-fixture')!
  await loaded.update({ config: { speakUp: true, speakUpSteps: 7 } })
  const settings = host.get(settingsService)!
  assert.deepEqual(settings.currentSpeakUp(), { enabled: true, steps: 7 })
  await loaded.update({ config: { speakUp: false, speakUpSteps: 7 } })
  assert.deepEqual(settings.currentSpeakUp(), { enabled: false, steps: 7 })
  await loaded.update({ config: { speakUp: true, speakUpSteps: 7 } })
  assert.deepEqual(settings.currentSpeakUp(), { enabled: true, steps: 7 })
})
