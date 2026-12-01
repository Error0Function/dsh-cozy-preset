import assert from 'node:assert/strict'
import { createAdapter, fixtureModel, fixtureProvider } from './model.mjs'

export const inject = ['agentPresets', 'appReady', 'agents', 'tools', 'systemPrompt', 'commands', 'llm']
export function apply(ctx) {
  const requests = []
  const toolSteps = new Map()
  ctx.effect(() => ctx.llm.registerAdapter([fixtureProvider], createAdapter(requests, toolSteps)))
  ctx.appReady.onReady(() => { void probe(ctx, requests, toolSteps).catch(error => { console.error(error); process.exit(1) }) })
}
async function probe(ctx, requests, toolSteps) {
    const roster = await ctx.agentPresets.remoteExportList()
    const results = []
    const library = ctx.get('error0functionCozyPresetLibrary')
    if (!library) throw new Error('Cozy preset library service absent')
    const copy = await library.copy('cozy-solo-default', 'Native probe')
    if (!library.list().some(row => row.id === copy.id && row.name === 'Native probe') || !await library.deleteCopy(copy.id)) throw new Error('Cozy preset library round trip failed')
    for (const id of ['cozy-solo', 'cozy-lead']) {
      const preset = await ctx.agentPresets.resolve(id)
      const document = await ctx.agentPresets.readDocument(id)
      if (preset.broken) throw new Error(preset.broken)
      const create = async (sessionId, depth) => ctx.agents.create({ sessionId, meta: { delegationDepth: depth }, agentOptions: { provider: fixtureProvider, model: fixtureModel }, setup: async agentCtx => { await ctx.agentPresets.mount(agentCtx, id) } })
      const root = await create(id + '-probe-root-' + Date.now(), 0)
      const child = await create(id + '-probe-child-' + Date.now(), 1)
      try {
        const policy = agent => ctx.agentPresets.serviceFor(agent, 'error0functionCozyPresetPolicy')
        const tools = agent => ['subagent', 'subagent_fork', 'send_message', 'interrupt_agent'].flatMap(name => {
          const definition = policy(agent)?.registeredTool(name, agent)
          return definition ? [{ name, description: definition.description }] : []
        })
        const rootTools = tools(root.agent)
        const childTools = tools(child.agent)
        const names = ['subagent', 'subagent_fork']
        await using lease = await ctx.agentPresets.acquireScope(id)
        let legacy = false
        for (const name of names) {
          const official = policy(root.agent).registeredTool(name, lease.key).description
          const start = official.indexOf(' This tool starts an independently managed subagent and immediately returns its ')
          const visible = rootTools.find(row => row.name === name)?.description
          const opening = name === 'subagent' ? 'Start a subagent on a task you can brief in full' : 'Start a subagent that inherits this conversation'
          if (start < 0 || !visible?.startsWith(opening) || !visible.endsWith(official.slice(start))) throw new Error(`Cozy ${name} description did not preserve the official completion text`)
          legacy ||= official.slice(start).startsWith(' This tool starts an independently managed subagent and immediately returns its id.')
        }
        const sections = async agent => (await ctx.systemPrompt.assemble({ agent, session: agent.session, scope: agent })).sections
        const sectionName = typeof ctx.tools.setRoot === 'function' ? 'tool:subagent' : 'dsh-cozy-preset:delegation'
        const guidance = (await sections(root.agent)).find(section => section.name === sectionName)?.text ?? ''
        const mechanics = guidance.split('Start independent delegations with ')[1] ?? ''
        if (!mechanics.startsWith('`subagent` or `subagent_fork` together') || !mechanics.includes('end your turn instead of sleeping or polling')) throw new Error('Cozy lost the official parallel delegation guidance')
        if (mechanics.includes('Bash, formatters, code generators') === legacy || mechanics.includes(' is undefined.')) throw new Error('Cozy used coordination text from a different Host')
        if ((await sections(child.agent)).some(section => section.name === sectionName && section.text !== '')) throw new Error('Cozy child saw root delegation guidance')
        if (childTools.map(row => row.name).sort().join(',') !== 'interrupt_agent,send_message') throw new Error('Cozy child tool mask absent')
        for (const defs of [rootTools, childTools]) {
          if (!defs.some(row => row.name === 'interrupt_agent' && row.description.startsWith('Use this only when the user asks you'))) throw new Error('Cozy interrupt prefix absent')
        }
        const notes = (agent, args) => {
          const tool = policy(agent)?.registeredTool('cozy_notes', agent)
          if (!tool) throw new Error('Cozy notes definition absent')
          const callId = 'cozy-native-probe'
          return tool.execute(args, { agent, name: tool.name, arguments: args, callId, rootCallId: callId,
            token: Symbol(), signal: new AbortController().signal, deferContext() {}, concludeTurn() {} })
        }
        const empty = await notes(root.agent, { action: 'read' })
        const saved = await notes(root.agent, { action: 'write', content: '一 probe' })
        const read = await notes(root.agent, { action: 'read' })
        const childEmpty = await notes(child.agent, { action: 'read' })
        if (empty !== 'Session notes are empty (0/6000 words).' || childEmpty !== empty
          || saved !== 'Notes saved (2/6000 words).' || read !== 'Session notes (2/6000 words):\n一 probe') throw new Error('Cozy notes round trip failed')
        const aboveThreshold = 'word '.repeat(6001)
        const crossed = await notes(root.agent, { action: 'write', content: aboveThreshold })
        assert.match(crossed, /^Notes saved \(6001\/6000 words\)\./)
        await assert.rejects(notes(root.agent, { action: 'write', content: aboveThreshold + 'extra' }), /a write must not raise the count/)
        const sameCount = await notes(root.agent, { action: 'write', content: 'term '.repeat(6001) })
        assert.equal(sameCount, crossed)
        const signal = new AbortController().signal
        const creator = await ctx.commands.execute(root.agent, '/creator', [], signal)
        if (creator?.result.kind !== 'success') throw new Error('Cozy /creator command absent')
        const text = message => message.content.filter(block => block.type === 'text').map(block => block.text).join('\n')
        const notices = () => root.agent.session.ownEvents().flatMap(event =>
          event.type === 'user/message' && event.data.source.kind === 'cozy-creator' ? [event.data] : [])
        const send = async marker => {
          const at = requests.length
          root.agent.followup({ role: 'user', content: [{ type: 'text', text: marker }], source: { kind: 'user' } })
          await root.agent.whenIdle()
          const request = requests.slice(at).find(row => row.messages.some(message => message.role === 'user' && text(message) === marker))
          assert.ok(request, `no native model request for ${marker}`)
          assert.ok(request.messages.filter(message => message.role === 'system').every(message => !/DSH creator mode is (?:on|off)\./.test(text(message))))
          return request.messages.filter(message => message.role === 'user').map(text)
        }
        assert.deepEqual(notices(), [])
        const on = await send('Creator on probe')
        const [notice] = notices()
        assert.match(text(notice), /^#### DSH creator mode\n\nDSH creator mode is on\./)
        assert.equal(notice.source.enabled, true)
        assert.deepEqual(on.filter(value => value === text(notice)), [text(notice)])
        assert.equal((await ctx.commands.execute(root.agent, '/creator', [], signal))?.result.kind, 'success')
        const off = await send('Creator off probe')
        const committed = notices()
        assert.deepEqual(committed.map(row => row.source.enabled), [true, false])
        assert.match(text(committed[1]), /^DSH creator mode is off\./)
        assert.deepEqual(off.filter(value => value === text(committed[1])), [text(committed[1])])
        await send('Same mode probe')
        assert.deepEqual(notices().map(text), committed.map(text))
        const at = requests.length
        toolSteps.set(root.agent.id, 16)
        await send('Speak up probe')
        const conversation = requests.slice(at).filter(request => request.sessionId === root.agent.id && request.purpose === undefined)
        assert.equal(conversation.length, 17)
        const reminders = conversation.map(request => request.messages.filter(message => message.source?.kind === 'cozy-speak-up'))
        assert.ok(reminders.slice(0, 16).every(messages => messages.length === 0))
        const [reminder] = reminders[16]
        assert.equal(reminders[16].length, 1)
        assert.equal(text(reminder), 'You have taken 16 steps since you last wrote to the user. In one or two sentences, tell the user what you have done and what you will do next, then continue in the same response by calling your next tool. A response without a tool call ends your turn.')
        assert.equal(reminder.source.form, 'notice')
        results.push({ id, document, rootTools, childTools, delegation: { legacy, mechanics }, notes: { empty, saved, read, childEmpty, overThresholdWriteChecked: true }, creator: creator.result.kind, speakUp: true })
      } finally { await child.dispose(); await root.dispose() }
    }
    console.log(JSON.stringify({ roster, results, presetLibrary: true }))
    process.exit(0)
}
