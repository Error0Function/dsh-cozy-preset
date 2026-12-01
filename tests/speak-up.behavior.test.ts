import assert from 'node:assert/strict'
import { test, type TestContext } from 'node:test'
import type { Agent } from '@deepseek-ai/dsh-agent'
import { createUserMessage, LlmAdapter, ToolCallId, type ContentBlock, type GenerateOptions, type StreamChunk } from '@deepseek-ai/dsh-llm'
import type {} from '../src/speak-up.ts'
import { presetNamespace } from '../src/presets-contract.ts'
import { startHost } from './cozy-host.ts'

const route = { provider: 'cozy-speak-up-test', model: 'deterministic' }
const defaultNotice = 'You have taken 2 steps since you last wrote to the user. In one or two sentences, tell the user what you have done and what you will do next, then continue in the same response by calling your next tool. A response without a tool call ends your turn.'

type Reply = 'tool' | 'reasoning-tool' | 'whitespace-tool' | 'text-tool' | 'reasoning' | 'text'

class Adapter extends LlmAdapter {
  readonly requests: GenerateOptions[] = []
  replies: Reply[] = []
  onRequest?: (step: number) => Promise<void>
  step = 0
  override async resolveModel(provider: string, model: string) {
    return { provider, id: model, name: model, systemPromptUpdate: 'in-history' as const }
  }
  async *stream(options: GenerateOptions): AsyncGenerator<StreamChunk> {
    let reply: Reply = 'text'
    if (options.purpose === undefined) {
      this.requests.push(options)
      await this.onRequest?.(++this.step)
      reply = this.replies.shift() ?? 'text'
    }
    const blocks: ContentBlock[] = []
    if (reply.startsWith('reasoning')) blocks.push({ type: 'reasoning', text: 'Private thought' })
    if (reply.startsWith('text')) blocks.push({ type: 'text', text: 'Public update' })
    if (reply.startsWith('whitespace')) blocks.push({ type: 'text', text: '  \n  ' })
    const tool = reply.endsWith('tool')
    if (tool) blocks.push({ type: 'tool-call', id: ToolCallId(`call-${this.requests.length}`), name: 'run_code',
      arguments: JSON.stringify({ code: 'inspect(await tools.cozy_notes({action: "read"}))', description: 'Read the test session notes' }) })
    for (const [index, block] of blocks.entries()) {
      yield { type: 'block-start', index, blockType: block.type }
      yield { type: 'block-end', index, block }
    }
    yield { type: 'usage', usage: { inputTokens: 10, outputTokens: 2 } }
    yield { type: 'finish', reason: { kind: tool ? 'tool-calls' : 'stop' } }
  }
}

async function fixture(t: TestContext, config: object, depth = 0) {
  const { host, create, loader } = await startHost(t, true, false, [
    { id: 'locale', name: import.meta.resolve('@deepseek-ai/dsh-client-locale'), config: { preference: 'en' } },
    { id: 'locale-settings-fixture', name: new URL('./fixtures/locale-settings.mjs', import.meta.url).href },
  ])
  const entry = [...loader.entries()].find(row => row.options.id === 'cozy-fixture')!
  const configure = async (config: object) => { await entry.update({ config }) }
  await configure(config)
  const adapter = new Adapter()
  host.effect(() => host.llm.registerAdapter([route.provider], adapter))
  const { agent, dispose } = await create(depth, 'cozy-solo', route)
  t.after(() => dispose())
  let turnNumber = 0
  const run = async (replies: Reply[], onRequest?: Adapter['onRequest']) => {
    const start = adapter.requests.length
    adapter.replies = [...replies]
    adapter.step = 0
    adapter.onRequest = onRequest
    agent.followup(createUserMessage({ content: [{ type: 'text', text: `Test turn ${++turnNumber}` }], source: { kind: 'user' } }))
    await agent.whenIdle()
    const end = agent.session.ownEvents().findLast(event => event.type === 'turn/end')
    assert.equal(end?.data.reason.kind, 'completed', JSON.stringify(end?.data.reason))
    const requests = adapter.requests.slice(start)
    assert.equal(requests.length, replies.length, 'Unexpected number of model requests')
    const previous = new Set(adapter.requests.slice(0, start).flatMap(request => request.messages.map(message => message.id)))
    return requests.map(request => request.messages.flatMap(message => {
      if (message.role !== 'user' || message.source?.kind !== 'cozy-speak-up' || previous.has(message.id)) return []
      previous.add(message.id)
      return [text(message)]
    }))
  }
  return { host, agent, configure, run }
}

const text = (message: GenerateOptions['messages'][number]) => message.content.flatMap(block => block.type === 'text' ? [block.text] : []).join('\n')
const notices = (agent: Agent) => agent.session.ownEvents().flatMap(event =>
  event.type === 'user/message' && event.data.source.kind === 'cozy-speak-up' ? [event.data] : [])

test('tool-only steps get the exact logged notice at N+1 and every N silent steps', async t => {
  const { agent, run } = await fixture(t, { speakUpSteps: 2 })
  assert.deepEqual(await run(['tool', 'tool', 'tool', 'tool', 'text']), [[], [], [defaultNotice], [], [defaultNotice]])
  const logged = notices(agent)
  assert.deepEqual(logged.map(text), [defaultNotice, defaultNotice])
  for (const { source } of logged) assert.deepEqual(source, {
    kind: 'cozy-speak-up', version: 1, form: 'notice', summary: 'Asked the agent to speak up after 2 steps without a reply',
  })
})

test('text resets the count; reasoning and whitespace do not', async t => {
  const { run } = await fixture(t, { speakUpSteps: 2 })
  assert.deepEqual(await run(['tool', 'text-tool', 'reasoning-tool', 'whitespace-tool', 'text']), [[], [], [], [], [defaultNotice]])
})

test('a silent final step does not extend the turn, and the next turn starts from zero', async t => {
  const { agent, run } = await fixture(t, { speakUpSteps: 2 })
  assert.deepEqual(await run(['tool', 'reasoning']), [[], []])
  assert.deepEqual(notices(agent), [])
  assert.deepEqual(await run(['tool', 'text']), [[], []])
  assert.deepEqual(notices(agent), [])
})

test('changes to the switch and step count apply only at the next turn', async t => {
  const { configure, run } = await fixture(t, { speakUp: false, speakUpSteps: 1 })
  const replies: Reply[] = ['tool', 'tool', 'tool', 'text']
  const configureOnFirstStep = (config: object) => async (step: number) => { if (step === 1) await configure(config) }
  assert.deepEqual(await run(replies, configureOnFirstStep({ speakUp: true, speakUpSteps: 2 })), [[], [], [], []])
  assert.deepEqual(await run(replies, configureOnFirstStep({ speakUp: true, speakUpSteps: 3 })), [[], [], [defaultNotice], []])
  assert.deepEqual(await run(replies, configureOnFirstStep({ speakUp: false })), [[], [], [], [defaultNotice.replace('2 steps', '3 steps')]])
  assert.deepEqual(await run(replies), [[], [], [], []])
})

test('subagents do not get Speak up notices', async t => {
  const { agent, run } = await fixture(t, { speakUpSteps: 1 }, 1)
  assert.deepEqual(await run(['tool', 'tool', 'text']), [[], [], []])
  assert.deepEqual(notices(agent), [])
})

test('custom notice text is snapshotted for the turn and replaces all step tokens', async t => {
  const { host, configure, run } = await fixture(t, { speakUpSteps: 2 })
  const library = host.get(presetNamespace)!
  const copy = await library.copy('cozy-solo-default', 'Custom reminder')
  const save = async (speakUpPrompt: string) => library.save(copy.id, { name: copy.name, sections: { ...copy.sections, speakUpPrompt } })
  await save('Custom {{steps}} / {{steps}}')
  await configure({ speakUpSteps: 2, soloPromptPreset: copy.id })
  assert.deepEqual(await run(['tool', 'tool', 'text'], async step => {
    if (step === 1) await save('Updated {{steps}}')
  }), [[], [], ['Custom 2 / 2']])
  assert.deepEqual(await run(['tool', 'tool', 'text']), [[], [], ['Updated 2']])
})
