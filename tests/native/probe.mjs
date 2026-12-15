import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { assertDelegationCore, extractSdkTools } from '../delegation-assertions.mjs'
import { createAdapter, fixtureModel, fixtureProvider, secondaryModel, secondaryProvider } from './model.mjs'

export const inject = ['agentPresets', 'appReady', 'agents', 'tools', 'systemPrompt', 'commands', 'llm', 'loader', 'subagents']

const messageText = message => (message?.content ?? [])
  .filter(block => block.type === 'text')
  .map(block => block.text)
  .join('\n')

export function assertDelegationResult({
  presetId,
  toolName,
  parentRoute,
  expectedChildRoute,
  childReply,
  priorMarker,
  startInfo,
  endInfo,
  childAgent,
  parentEvents = [],
  parentReqs = [],
  childReqs = [],
  childAssembledSections = [],
  guidanceSection,
}) {
  const label = `${presetId}/${toolName}`
  const expectedProvider = toolName === 'subagent_fork' ? 'fork' : 'spawn'
  const endText = endInfo
    ? (endInfo.lastAssistantMessage ?? []).filter(b => b.type === 'text').map(b => b.text).join('\n')
    : ''
  const settledNotices = parentReqs.flatMap(req =>
    (req.messages ?? [])
      .filter(msg => msg?.role === 'user' && msg.source?.kind === 'subagent-settled')
      .map(msg => ({
        senderSessionId: msg.source?.senderSessionId ?? null,
        stopReason: msg.source?.stopReason ?? null,
        text: messageText(msg),
      })),
  )

  if (startInfo) {
    const settledEvent = parentEvents.find(
      event => event?.type === 'user/message'
        && event.data?.source?.kind === 'subagent-settled'
        && event.data?.source?.senderSessionId === startInfo.id,
    )
    assert.ok(settledEvent, `${label}: parent session missing subagent-settled event for child ${startInfo.id}`)
    assert.equal(settledEvent.data.source.stopReason, 'completed', `${label}: parent subagent-settled stopReason must be completed`)
    assert.ok(
      messageText(settledEvent.data).includes(childReply),
      `${label}: parent session subagent-settled event missing child reply "${childReply}"`,
    )
  }

  assert.ok(childAgent, `${label}: child Agent not found in ctx.agents on subagent/start`)

  const [childReq] = childReqs
  const systemMsgs = (childReq?.messages ?? []).filter(m => m.role === 'system')
  const lastSystem = messageText(systemMsgs[systemMsgs.length - 1])
  const childSdkTools = childReq ? extractSdkTools(lastSystem) : []
  const sdkIdx = lastSystem.indexOf('ToolOutputMap')
  const debugSlice = sdkIdx >= 0 ? lastSystem.slice(Math.max(0, sdkIdx - 40), sdkIdx + 300) : lastSystem.slice(-400)
  const missingSdkDetail = childReq
    ? (systemMsgs.length < 1
      ? `${label}: child request missing system message`
      : `${label}: child active system prompt is missing tools:sdk ToolOutputMap (systemMsgCount=${systemMsgs.length}, sdkSlice=${JSON.stringify(debugSlice)})`)
    : undefined
  const childUserPrompts = (childReq?.messages ?? [])
    .filter(m => m.role === 'user' && (!m.source || m.source.kind === 'user'))
    .map(messageText)

  assertDelegationCore({
    label,
    expectedProvider,
    expectedParentSessionId: startInfo?.parentSessionId,
    expectedParentRoute: parentRoute,
    expectedChildRoute,
    expectedChildReply: childReply,
    expectedInheritedMarker: priorMarker,
    startInfo,
    endInfo: endInfo ? { ...endInfo, replyText: endText } : undefined,
    delegationDepth: childAgent.session.header.delegationDepth,
    parentReqs,
    childReqs,
    settledNotices,
    childSdkTools,
    childUserPrompts,
    missingSdkDetail,
  })

  assert.ok(!lastSystem.includes('Start independent delegations with'), `${label}: child active system prompt must not contain parent delegation guidance`)
  assert.ok(childAssembledSections.length > 0, `${label}: missing assembled sections captured during live child turn`)
  assert.ok(
    childAssembledSections.every(section => section.name !== guidanceSection || section.text === ''),
    `${label}: live child assembled root delegation guidance`,
  )

  return {
    presetId,
    toolName,
    provider: startInfo.provider,
    parentSessionId: startInfo.parentSessionId,
    childSessionId: startInfo.id,
    childProvider: childReq.provider,
    childModel: childReq.model,
    childReasoningEffort: childReq.reasoningEffort ?? null,
    stopReason: endInfo.stopReason,
    delegationDepth: childAgent.session.header.delegationDepth,
    parentSettledReplyVerified: true,
  }
}

export function apply(ctx) {
  const requests = []
  const toolSteps = new Map()
  const turnRules = []
  ctx.effect(() => ctx.llm.registerAdapter(
    [fixtureProvider, secondaryProvider],
    createAdapter(requests, toolSteps, {
      onTurn(req) {
        for (const rule of turnRules) {
          const reply = rule(req)
          if (reply) return reply
        }
        return undefined
      },
    }),
  ))
  ctx.appReady.onReady(() => {
    void probe(ctx, requests, toolSteps, turnRules).catch((error) => {
      console.error(error)
      process.exit(1)
    })
  })
}

async function runDelegationCase(ctx, requests, turnRules, {
  presetId,
  parentRoute,
  expectedChildRoute,
  triggerMarker,
  toolName,
  childName,
  childReply,
  priorMarker,
}) {
  const starts = []
  const ends = []
  const toolOutputs = []
  const childAgents = new Map()
  const childAssembledMap = new Map()
  let resolveEnd
  let rejectEnd
  let timer
  let root
  const agentErrors = []
  const requestOffsetRef = { value: requests.length }
  const summarizeState = () => {
    const eventSummary = root?.agent.session.ownEvents().map(e => ({
      type: e.type,
      role: e.data?.role ?? null,
      sourceKind: e.data?.source?.kind ?? null,
    })) ?? []
    const childSummary = [...childAgents.values()].map(a => ({
      id: a.id,
      status: a.status,
      eventCount: a.session.ownEvents().length,
    }))
    const reqSummary = requests.slice(requestOffsetRef.value).map(r => ({ sessionId: r.sessionId, purpose: r.purpose, provider: r.provider, model: r.model, effort: r.reasoningEffort }))
    return `starts=${starts.length}, ends=${ends.length}, toolOutputs=${toolOutputs.length}, agentErrors=${JSON.stringify(agentErrors)}, reqs=${JSON.stringify(reqSummary)}, childSummary=${JSON.stringify(childSummary)}, eventSummary=${JSON.stringify(eventSummary)}`
  }
  const endPromise = new Promise((resolve, reject) => {
    timer = setTimeout(() => {
      reject(new Error(`${presetId}/${toolName}: timed out waiting for subagent/end (${summarizeState()})`))
    }, 10000)
    resolveEnd = (info) => {
      clearTimeout(timer)
      resolve(info)
    }
    rejectEnd = (error) => {
      clearTimeout(timer)
      reject(error)
    }
  })
  // Prevent unhandled rejection if an earlier await throws before endPromise is awaited.
  endPromise.catch(() => undefined)

  root = await ctx.agents.create({
    sessionId: `${presetId}-delegation-${toolName}-${Date.now()}`,
    meta: { cwd: process.cwd(), delegationDepth: 0 },
    agentOptions: parentRoute,
    setup: async (agentCtx) => {
      await ctx.agentPresets.mount(agentCtx, presetId)
    },
  })
  const offError = ctx.on('agent/error', ({ agent, error }) => {
    const detail = String(error?.stack ?? error)
    agentErrors.push({ id: agent.id, error: detail })
    if (agent.id === root.agent.id || childAgents.has(agent.id) || starts.some(s => s.id === agent.id)) {
      rejectEnd(new Error(`${presetId}/${toolName}: agent/error on ${agent.id}: ${detail}`))
    }
  }, { global: true })

  const offStart = ctx.on('subagent/start', (info) => {
    if (info.parentSessionId !== root.agent.id) return
    starts.push(info)
    const childAgent = ctx.agents.get(info.id)
    if (childAgent) childAgents.set(info.id, childAgent)
  }, { global: true })
  const offEnd = ctx.on('subagent/end', (info) => {
    if (info.parentSessionId !== root.agent.id) return
    ends.push(info)
    if (starts.some(s => s.runId === info.runId)) {
      if (info.stopReason !== 'completed') {
        rejectEnd(new Error(`${presetId}/${toolName}: subagent/end stopReason=${info.stopReason} (${summarizeState()})`))
        return
      }
      resolveEnd(info)
    }
  }, { global: true })

  const ignoredUserSources = new Set(['runtime-context', 'skill-catalog', 'time-context', 'cozy-creator'])
  const rule = async (req) => {
    if (req.purpose !== undefined) return undefined
    const messages = req.messages ?? []
    const lastUserIdx = messages.findLastIndex(m => m.role === 'user' && !ignoredUserSources.has(m.source?.kind ?? ''))
    const lastUser = lastUserIdx >= 0 ? messages[lastUserIdx] : undefined
    const lastUserText = messageText(lastUser)
    const afterUser = lastUserIdx >= 0 ? messages.slice(lastUserIdx + 1) : messages

    if (req.sessionId === root.agent.id) {
      if (priorMarker && lastUser?.source?.kind === 'user' && lastUserText === priorMarker) {
        return { text: 'Parent turn established.' }
      }
      if (lastUser?.source?.kind === 'user' && lastUserText === triggerMarker) {
        const toolResult = [...afterUser].reverse().find(m => m.role === 'tool')
        if (toolResult) {
          const toolText = messageText(toolResult)
          toolOutputs.push(toolText)
          if (!toolText.includes(`started subagent ${childName}`) && !(toolText.includes('activation') && toolText.includes(childName))) {
            rejectEnd(new Error(`${presetId}/${toolName}: unexpected run_code output: ${toolText}`))
          }
          return { text: `Delegated ${childName}.` }
        }
        if (!afterUser.some(m => m.role === 'assistant')) {
          const code = `const res = await tools.${toolName}({ description: ${JSON.stringify(`Native ${presetId} ${toolName}`)}, name: ${JSON.stringify(childName)}, prompt: ${JSON.stringify(`Execute ${childName} task.`)} }); inspect(res);`
          return {
            toolCall: {
              name: 'run_code',
              arguments: { code, description: `Delegate via ${toolName}` },
            },
          }
        }
      }
      return { text: 'Parent settlement received.' }
    }
    const childAgent = childAgents.get(req.sessionId) ?? ctx.agents.get(req.sessionId)
    if (starts.some(s => s.id === req.sessionId) && childAgent) {
      if (!childAssembledMap.has(req.sessionId)) {
        const assembled = await ctx.systemPrompt.assemble({
          agent: childAgent,
          session: childAgent.session,
          scope: childAgent,
        })
        childAssembledMap.set(req.sessionId, assembled.sections)
      }
      return { text: childReply }
    }
    return undefined
  }

  turnRules.push(rule)
  try {
    if (priorMarker) {
      root.agent.followup({ id: randomUUID(), role: 'user', content: [{ type: 'text', text: priorMarker }], source: { kind: 'user' } })
      await root.agent.whenIdle()
    }

    const requestOffset = requests.length
    requestOffsetRef.value = requestOffset
    root.agent.followup({ id: randomUUID(), role: 'user', content: [{ type: 'text', text: triggerMarker }], source: { kind: 'user' } })
    await root.agent.whenIdle()
    if (starts.length === 0) {
      rejectEnd(new Error(`${presetId}/${toolName}: parent turn became idle without starting subagent (${summarizeState()})`))
    }
    const awaitedEndInfo = await endPromise
    await root.agent.whenIdle()

    const expectedProvider = toolName === 'subagent_fork' ? 'fork' : 'spawn'
    const startInfo = starts.find(s => s.parentSessionId === root.agent.id && s.provider === expectedProvider)
    const endInfo = (startInfo ? ends.find(e => e.runId === startInfo.runId) : undefined) ?? awaitedEndInfo
    const slice = requests.slice(requestOffset).filter(req => req.purpose === undefined)
    const parentReqs = slice.filter(req => req.sessionId === root.agent.id)
    const childReqs = startInfo ? slice.filter(req => req.sessionId === startInfo.id) : []
    const childAgent = startInfo ? childAgents.get(startInfo.id) : undefined
    const childAssembledSections = startInfo ? (childAssembledMap.get(startInfo.id) ?? []) : []
    const guidanceSection = typeof ctx.tools.setRoot === 'function' ? 'tool:subagent' : 'dsh-cozy-preset:delegation'

    return assertDelegationResult({
      presetId,
      toolName,
      parentRoute,
      expectedChildRoute,
      childReply,
      priorMarker,
      startInfo,
      endInfo,
      childAgent,
      parentEvents: root.agent.session.ownEvents(),
      parentReqs,
      childReqs,
      childAssembledSections,
      guidanceSection,
    })
  } finally {
    clearTimeout(timer)
    const idx = turnRules.indexOf(rule)
    if (idx >= 0) turnRules.splice(idx, 1)
    offStart()
    offEnd()
    offError()
    await root.dispose()
  }
}

async function probe(ctx, requests, toolSteps, turnRules) {
  const roster = await ctx.agentPresets.remoteExportList()
  const results = []
  const library = ctx.get('error0functionCozyPresetLibrary')
  if (!library) throw new Error('Cozy preset library service absent')
  const copy = await library.copy('cozy-solo-default', 'Native probe')
  if (!library.list().some(row => row.id === copy.id && row.name === 'Native probe') || !await library.deleteCopy(copy.id)) {
    throw new Error('Cozy preset library round trip failed')
  }

  // Verify route discrimination on the test adapter before running delegation cases.
  const routeCheckSignal = new AbortController().signal
  await assert.rejects(ctx.llm.prepareCall({ provider: fixtureProvider, model: secondaryModel }, routeCheckSignal), /Unknown fixture model/)
  await assert.rejects(ctx.llm.prepareCall({ provider: secondaryProvider, model: fixtureModel }, routeCheckSignal), /Unknown fixture model/)

  const cozyEntry = [...ctx.loader.entries()].find(entry => entry.options?.name === 'dsh-cozy-preset')
  assert.ok(cozyEntry, 'Cozy loader entry absent')
  const cozySettings = ctx.get('error0functionCozyPresetSettings')
  assert.ok(cozySettings, 'Cozy settings service absent')

  for (const id of ['cozy-solo', 'cozy-lead']) {
    const preset = await ctx.agentPresets.resolve(id)
    const document = await ctx.agentPresets.readDocument(id)
    if (preset.broken) throw new Error(preset.broken)
    if (!document.content.includes('id: tool-registry-ptc')) {
      throw new Error(`Cozy ${id} has no PTC registry row`)
    }
    if (!document.content.includes('modelSelection: false') || !document.content.includes('maxDepth: 1')) {
      throw new Error(`Cozy ${id} did not enforce its subagent model and depth policy`)
    }
    const create = async (sessionId, depth) => ctx.agents.create({
      sessionId,
      meta: { delegationDepth: depth },
      agentOptions: { provider: fixtureProvider, model: fixtureModel },
      setup: async (agentCtx) => { await ctx.agentPresets.mount(agentCtx, id) },
    })
    const root = await create(id + '-probe-root-' + Date.now(), 0)
    const child = await create(id + '-probe-child-' + Date.now(), 1)
    try {
      const policy = agent => ctx.agentPresets.serviceFor(agent, 'error0functionCozyPresetPolicy')
      const tools = agent => ['subagent', 'subagent_fork', 'send_message', 'interrupt_agent'].flatMap((name) => {
        const definition = policy(agent)?.registeredTool(name, agent)
        return definition ? [{ name, description: definition.description }] : []
      })
      const rootTools = tools(root.agent)
      const childTools = tools(child.agent)
      const names = ['subagent', 'subagent_fork']
      await using lease = await ctx.agentPresets.acquireScope(id)
      for (const name of names) {
        const official = policy(root.agent).registeredTool(name, lease.key).description
        const start = official.indexOf(' This tool starts an independently managed subagent and immediately returns its name.')
        const visible = rootTools.find(row => row.name === name)?.description
        const opening = name === 'subagent' ? 'Start a subagent on a task you can brief in full' : 'Start a subagent that inherits this conversation'
        if (start < 0 || !visible?.startsWith(opening) || !visible.endsWith(official.slice(start))) {
          throw new Error(`Cozy ${name} description did not preserve the official completion text`)
        }
      }
      const sections = async agent => (await ctx.systemPrompt.assemble({ agent, session: agent.session, scope: agent })).sections
      const sectionName = typeof ctx.tools.setRoot === 'function' ? 'tool:subagent' : 'dsh-cozy-preset:delegation'
      const guidance = (await sections(root.agent)).find(section => section.name === sectionName)?.text ?? ''
      const mechanics = guidance.split('Start independent delegations with ')[1] ?? ''
      if (!mechanics.startsWith('`subagent` or `subagent_fork` together') || !mechanics.includes('end your turn instead of sleeping or polling')) {
        throw new Error('Cozy lost the official parallel delegation guidance')
      }
      if (!mechanics.includes('Bash, formatters, code generators') || mechanics.includes(' is undefined.')) {
        throw new Error('Cozy used unexpected coordination text')
      }
      if ((await sections(child.agent)).some(section => section.name === sectionName && section.text !== '')) {
        throw new Error('Cozy child saw root delegation guidance')
      }
      if (childTools.map(row => row.name).sort().join(',') !== 'interrupt_agent,send_message') {
        throw new Error('Cozy child tool mask absent')
      }
      for (const defs of [rootTools, childTools]) {
        if (!defs.some(row => row.name === 'interrupt_agent' && row.description.startsWith('Use this only when the user asks you'))) {
          throw new Error('Cozy interrupt prefix absent')
        }
      }
      const notes = (agent, args) => {
        const tool = policy(agent)?.registeredTool('cozy_notes', agent)
        if (!tool) throw new Error('Cozy notes definition absent')
        const callId = 'cozy-native-probe'
        return tool.execute(args, {
          agent, name: tool.name, arguments: args, callId, rootCallId: callId,
          token: Symbol(), signal: new AbortController().signal, deferContext() {}, concludeTurn() {},
        })
      }
      const empty = await notes(root.agent, { action: 'read' })
      const saved = await notes(root.agent, { action: 'write', content: '一 probe' })
      const read = await notes(root.agent, { action: 'read' })
      const childEmpty = await notes(child.agent, { action: 'read' })
      if (empty !== 'Session notes are empty (0/6000 words).' || childEmpty !== empty
        || saved !== 'Notes saved (2/6000 words).' || read !== 'Session notes (2/6000 words):\n一 probe') {
        throw new Error('Cozy notes round trip failed')
      }
      const aboveThreshold = 'word '.repeat(6001)
      const crossed = await notes(root.agent, { action: 'write', content: aboveThreshold })
      assert.match(crossed, /^Notes saved \(6001\/6000 words\)\./)
      await assert.rejects(notes(root.agent, { action: 'write', content: aboveThreshold + 'extra' }), /a write must not raise the count/)
      const sameCount = await notes(root.agent, { action: 'write', content: 'term '.repeat(6001) })
      assert.equal(sameCount, crossed)
      const signal = new AbortController().signal
      const creator = await ctx.commands.execute(root.agent, '/creator', [], signal)
      if (creator?.result.kind !== 'success') throw new Error('Cozy /creator command absent')
      const notices = () => root.agent.session.ownEvents().flatMap(event =>
        event.type === 'user/message' && event.data.source.kind === 'cozy-creator' ? [event.data] : [])
      const send = async (marker) => {
        const at = requests.length
        root.agent.followup({ role: 'user', content: [{ type: 'text', text: marker }], source: { kind: 'user' } })
        await root.agent.whenIdle()
        const request = requests.slice(at).find(row => row.purpose === undefined && row.messages.some(message => message.role === 'user' && messageText(message) === marker))
        assert.ok(request, `no native model request for ${marker}`)
        assert.ok(request.messages.filter(message => message.role === 'system').every(message => !/DSH creator mode is (?:on|off)\./.test(messageText(message))))
        return request.messages.filter(message => message.role === 'user').map(messageText)
      }
      assert.deepEqual(notices(), [])
      const on = await send('Creator on probe')
      const [notice] = notices()
      assert.match(messageText(notice), /^#### DSH creator mode\n\nDSH creator mode is on\./)
      assert.equal(notice.source.enabled, true)
      assert.deepEqual(on.filter(value => value === messageText(notice)), [messageText(notice)])
      assert.equal((await ctx.commands.execute(root.agent, '/creator', [], signal))?.result.kind, 'success')
      const off = await send('Creator off probe')
      const committed = notices()
      assert.deepEqual(committed.map(row => row.source.enabled), [true, false])
      assert.match(messageText(committed[1]), /^DSH creator mode is off\./)
      assert.deepEqual(off.filter(value => value === messageText(committed[1])), [messageText(committed[1])])
      await send('Same mode probe')
      assert.deepEqual(notices().map(messageText), committed.map(messageText))
      const at = requests.length
      toolSteps.set(root.agent.id, 16)
      await send('Speak up probe')
      const conversation = requests.slice(at).filter(request => request.sessionId === root.agent.id && request.purpose === undefined)
      assert.equal(conversation.length, 17)
      const reminders = conversation.map(request => request.messages.filter(message => message.source?.kind === 'cozy-speak-up'))
      assert.ok(reminders.slice(0, 16).every(messages => messages.length === 0))
      const [reminder] = reminders[16]
      assert.equal(reminders[16].length, 1)
      assert.equal(messageText(reminder), 'You have taken 16 steps since you last wrote to the user. In one or two sentences, tell the user what you have done and what you will do next, then continue in the same response by calling your next tool. A response without a tool call ends your turn.')
      assert.equal(reminder.source.form, 'notice')
      results.push({ id, document, rootTools, childTools, delegation: { mechanics }, notes: { empty, saved, read, childEmpty, overThresholdWriteChecked: true }, creator: creator.result.kind, speakUp: true })
    } finally {
      await child.dispose()
      await root.dispose()
    }
  }

  // Real run_code -> subagent / subagent_fork delegation checks.
  const delegation = []
  try {
    await cozyEntry.update({ config: { subagentModel: null } })
    assert.equal(cozySettings.currentSubagentModel(), undefined)
    const leadRoute = { provider: fixtureProvider, model: fixtureModel, reasoningEffort: 'high' }
    delegation.push(await runDelegationCase(ctx, requests, turnRules, {
      presetId: 'cozy-lead',
      parentRoute: leadRoute,
      expectedChildRoute: leadRoute,
      triggerMarker: 'COZY_NATIVE_LEAD_SPAWN',
      toolName: 'subagent',
      childName: 'native-lead-spawn',
      childReply: 'CHILD_LEAD_SPAWN_OK',
    }))
    delegation.push(await runDelegationCase(ctx, requests, turnRules, {
      presetId: 'cozy-lead',
      parentRoute: leadRoute,
      expectedChildRoute: leadRoute,
      priorMarker: 'COZY_NATIVE_LEAD_FORK_HISTORY',
      triggerMarker: 'COZY_NATIVE_LEAD_FORK',
      toolName: 'subagent_fork',
      childName: 'native-lead-fork',
      childReply: 'CHILD_LEAD_FORK_OK',
    }))

    const override = { provider: secondaryProvider, model: secondaryModel, reasoningEffort: 'medium' }
    await cozyEntry.update({ config: { subagentModel: override } })
    assert.deepEqual(cozySettings.currentSubagentModel(), override)
    const soloParentRoute = { provider: fixtureProvider, model: fixtureModel, reasoningEffort: 'low' }
    delegation.push(await runDelegationCase(ctx, requests, turnRules, {
      presetId: 'cozy-solo',
      parentRoute: soloParentRoute,
      expectedChildRoute: override,
      triggerMarker: 'COZY_NATIVE_SOLO_SPAWN',
      toolName: 'subagent',
      childName: 'native-solo-spawn',
      childReply: 'CHILD_SOLO_SPAWN_OK',
    }))
    delegation.push(await runDelegationCase(ctx, requests, turnRules, {
      presetId: 'cozy-solo',
      parentRoute: soloParentRoute,
      expectedChildRoute: override,
      priorMarker: 'COZY_NATIVE_SOLO_FORK_HISTORY',
      triggerMarker: 'COZY_NATIVE_SOLO_FORK',
      toolName: 'subagent_fork',
      childName: 'native-solo-fork',
      childReply: 'CHILD_SOLO_FORK_OK',
    }))
  } finally {
    await cozyEntry.update({ config: { subagentModel: null } })
  }

  console.log(JSON.stringify({
    runtimeLoad: {
      cozyEntryFound: Boolean(cozyEntry),
      cozySettingsRegistered: Boolean(cozySettings),
      presetLibraryRegistered: Boolean(library),
      modesLoaded: results.map(r => r.id),
      rosterPresetCount: Array.isArray(roster) ? roster.length : 0,
    },
    functional: {
      results,
      delegation,
      presetLibrary: true,
    },
  }))
  process.exit(0)
}
