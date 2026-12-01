import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { mkdtempSync, rmSync } from 'node:fs'
import { createRequire } from 'node:module'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { fileURLToPath, pathToFileURL } from 'node:url'
import type { Context } from '@deepseek-ai/cordis'
import type { Agent, CreateAgentOptions } from '@deepseek-ai/dsh-agent'
import { boot, loadOptionalPatches } from '@deepseek-ai/dsh-app-boot'
import { ToolCallId } from '@deepseek-ai/dsh-llm'
import { SUBAGENT_DESCRIPTOR_VERSION } from '@deepseek-ai/dsh-subagent'
import type { ToolExecutionToken } from '@deepseek-ai/dsh-tools'
import { settingsService } from '../src/index.ts'
import { notesDomain, openNotesStore } from '../src/notes-store.ts'
import { countNotesWords, editNotes } from '../src/notes.ts'
import { builtinPromptPresets } from '../src/prompt.ts'
import { registeredTool } from '../src/revision.ts'
import { presetRegistryPatch } from './cozy-host.ts'

const path = (url: string) => fileURLToPath(new URL(url, import.meta.url))
const base = import.meta.resolve('@deepseek-ai/dsh-base/cordis.patch.yml')
const requireBase = createRequire(base)
const id = () => randomUUID() as CreateAgentOptions['sessionId']
const thresholdRule = 'When the notes are over the word-count threshold, an edit must lower the count and a write must not raise it.'
const notesDescription = (instructions: string) => `${instructions}\n\n${thresholdRule}`

test('counts East Asian characters, Latin words and decimal runs', () => {
  assert.equal(countNotesWords('中文𠮷・かなカナー 한글, hello world! 123 ４５'), 14)
  assert.equal(countNotesWords("we’re mother's well-known café cafe\u0301"), 5)
  assert.equal(countNotesWords(' 💬 ？！ . ... \t　 '), 0)
})

test('literal edits use exact, non-overlapping matches and normalized line endings', () => {
  assert.deepEqual(editNotes('aaaaa', 'aa', '$&', true), { content: '$&$&a', replacements: 2 })
  assert.deepEqual(editNotes('a\nb', 'a\nb', 'c\r\nd', false), { content: 'c\nd', replacements: 1 })
  assert.deepEqual(editNotes('abc', 'b', '', false), { content: 'ac', replacements: 1 })
})

async function startHost(t: import('node:test').TestContext, loadCozy: boolean) {
  const scratch = mkdtempSync(join(tmpdir(), 'cozy-notes-test-'))
  const basePatches = loadOptionalPatches('test', fileURLToPath(base))!
  for (const patch of basePatches) {
    for (const row of patch.insert ?? []) {
      if (typeof row.name === 'string' && row.name.startsWith('@')) row.name = pathToFileURL(requireBase.resolve(row.name)).href
    }
  }
  const ctx = await boot('cozy-notes-test', path('fixtures/empty.yml'), [
    ...basePatches,
    presetRegistryPatch(basePatches, 'cozy-solo'),
    ...['session-persistence-jsonl', 'session-query-sqlite', 'session-projection-cache', 'spill-local', 'credentials', 'authorization', 'session-telemetry-otel', 'deepseek-account', 'agent-team', 'tool-agent-team', 'session-checkpoint-policy'].map(id => ({ id, disabled: true })),
    { id: 'storage-json', config: { root: scratch } },
    { insert: [
      ...(loadCozy ? [{ id: 'cozy-fixture', name: new URL('../lib/index.js', import.meta.url).href, config: { notesWordLimit: 2 } }] : []),
    ] },
  ], undefined, base)
  t.after(async () => { await ctx.fiber.dispose(); rmSync(scratch, { recursive: true, force: true }) })
  let host!: Context
  await ctx.plugin({ inject: ['agentPresets', 'agents', 'tools', 'sessions', 'storageDomain', ...(loadCozy ? [settingsService] : [])], apply(inner: Context) { host = inner } })
  return { ctx, host }
}

test('cleanup retains live or stored notes and removes orphaned records', { timeout: 5_000 }, async t => {
  const { host } = await startHost(t, false)
  const live = await host.agents.create({ sessionId: id() })
  const stored = id()
  const orphan = id()
  const snapshot = { header: { id: stored } }
  const checked = new Set<string>()
  const persistence = {
    async list() { return [snapshot] },
    async stat(sessionId: string) { checked.add(sessionId); return sessionId === stored ? snapshot : undefined },
  }
  const fiber = await host.plugin((ctx: Context) => { ctx.provide('sessionPersistence', persistence) })
  const seed = await host.storageDomain.open(notesDomain)
  const table = seed.table('notes')
  for (const key of [live.agent.id, stored, orphan]) await table.put(key, { version: 1, text: 'seed' })
  await seed.close()
  const { store, close } = await openNotesStore(host, () => false)
  try {
    assert.equal(store.read(live.agent.id), 'seed')
    assert.equal(store.read(stored), 'seed')
    assert.equal(store.read(orphan), '')
    await store.change(orphan, () => 'orphan')
    const deleted = Promise.withResolvers<void>()
    const off = host.on('domain/changed', change => {
      if (change.domain === notesDomain.name && change.key === orphan && change.operation === 'deleted') deleted.resolve()
    })
    try {
      for (const key of [live.agent.id, stored, orphan]) host.emit('api-session/removed', key)
      await deleted.promise
      assert.deepEqual(checked, new Set([stored, orphan]))
      assert.equal(store.read(live.agent.id), 'seed')
      assert.equal(store.read(stored), 'seed')
      assert.equal(store.read(orphan), '')
    } finally { off() }
    const detached = Promise.withResolvers<void>()
    const offDetach = host.on('domain/changed', change => {
      if (change.domain === notesDomain.name && change.key === live.agent.id && change.operation === 'deleted') detached.resolve()
    })
    try {
      await live.dispose()
      await detached.promise
      assert.equal(store.read(live.agent.id), '')
    } finally { offDetach() }
  } finally { await live.dispose(); await close(); await fiber.dispose() }
})

test('Cozy Loader exposes scoped notes and persists separate fork and spawn state', async t => {
  const { ctx, host } = await startHost(t, true)
  const create = async (mode?: string, parent?: Agent, provider?: string) => {
    const handle = await host.agents.create({
      sessionId: id(),
      meta: { delegationDepth: parent ? 1 : 0, ...(parent && { origin: 'subagent', parentSession: parent.id }) },
      setup: async (agentCtx, agent) => {
        if (mode) await host.agentPresets.mount(agentCtx, mode)
        if (provider) agent.session.append('subagent/descriptor', { version: SUBAGENT_DESCRIPTOR_VERSION, mode: 'one-shot', provider })
      },
    })
    return handle
  }
  const tool = (agent: Agent) => registeredTool(host, 'cozy_notes', agent)
  const call = (agent: Agent, args: Record<string, string | boolean>) => {
    const definition = tool(agent)!
    const callId = ToolCallId('cozy-notes-test')
    return definition.execute(args, { callId, rootCallId: callId, token: Symbol() as ToolExecutionToken,
      name: definition.name, arguments: args, agent, signal: new AbortController().signal, deferContext() {}, concludeTurn() {} })
  }
  const normal = await create()
  const parent = await create('cozy-solo')
  const lead = await create('cozy-lead')
  try {
    assert.equal(tool(normal.agent), undefined)
    assert.equal(tool(parent.agent)?.description, notesDescription(builtinPromptPresets['cozy-solo-default'].notesInstructionMain))
    assert.equal(tool(lead.agent)?.description, notesDescription(builtinPromptPresets['cozy-lead-default'].notesInstructionMain))
    assert.equal(await call(parent.agent, { action: 'read' }), 'Session notes are empty (0/2 words).')
    const warning = '\n\nThe notes are over the word-count threshold. An edit must lower the count; a write must not raise it.'
    assert.equal(await call(parent.agent, { action: 'write', content: '一 two' }), 'Notes saved (2/2 words).')
    assert.equal(await call(parent.agent, { action: 'edit', old_string: 'two', new_string: 'two two' }), 'Notes saved (3/2 words).' + warning)
    await assert.rejects(call(parent.agent, { action: 'write', content: '一 two two three' }), {
      message: 'Write rejected: the notes are over the word-count threshold (3/2 words); a write must not raise the count.',
    })
    assert.equal(await call(parent.agent, { action: 'read' }), 'Session notes (3/2 words):\n一 two two' + warning)
    for (const [old_string, new_string, message] of [
      ['', '', 'old_string must be a non-empty string'],
      ['missing', '', 'old_string was not found in "session notes"'],
      ['two', '', 'old_string matched 2 times in "session notes"; provide a more specific old_string or set replace_all to true'],
      ['一', '二', 'Edit rejected: the notes are over the word-count threshold (3/2 words); an edit must lower the count.'],
    ]) await assert.rejects(call(parent.agent, { action: 'edit', old_string, new_string }), { message })
    await assert.rejects(call(parent.agent, { action: 'edit', old_string: 'two', new_string: 'two two', replace_all: true }), /an edit must lower the count/)
    assert.equal(await call(parent.agent, { action: 'edit', old_string: 'two', new_string: '', replace_all: true }), 'Notes saved (1/2 words).')
    assert.equal(await call(parent.agent, { action: 'write', content: 'one two three four five' }), 'Notes saved (5/2 words).' + warning)
    assert.equal(await call(parent.agent, { action: 'write', content: 'one two three' }), 'Notes saved (3/2 words).' + warning)
    assert.equal(await call(parent.agent, { action: 'write', content: '一' }), 'Notes saved (1/2 words).')
    const session = parent.agent.session
    session.append('turn/start', { turn: 1 })
    const loaderEntry = [...ctx.loader.entries()].find(entry => entry.options.id === 'cozy-fixture')!
    await loaderEntry.update({ config: { notesWordLimit: 1, soloPromptPreset: 'cozy-lead-default' } })
    assert.equal(await call(parent.agent, { action: 'read' }), 'Session notes (1/1 words):\n一')
    assert.equal(tool(parent.agent)?.description, notesDescription(builtinPromptPresets['cozy-solo-default'].notesInstructionMain))
    session.append('turn/end', { turn: 1, reason: { kind: 'completed' } })
    session.append('turn/start', { turn: 2 })
    assert.equal(tool(parent.agent)?.description, notesDescription(builtinPromptPresets['cozy-lead-default'].notesInstructionMain))
    assert.equal(await call(parent.agent, { action: 'write', content: 'fork basis' }), 'Notes saved (2/1 words).' + warning)
    const fork = await create('cozy-solo', parent.agent, 'fork')
    const spawn = await create('cozy-solo', parent.agent, 'spawn')
    try {
      assert.equal(tool(fork.agent)?.description, notesDescription(builtinPromptPresets['cozy-lead-default'].notesInstructionSubagent))
      assert.equal(await call(fork.agent, { action: 'read' }), 'Session notes (2/1 words):\nfork basis' + warning)
      assert.equal(await call(spawn.agent, { action: 'read' }), 'Session notes are empty (0/1 words).')
      assert.equal(await call(parent.agent, { action: 'write', content: 'changed later' }), 'Notes saved (2/1 words).' + warning)
      assert.equal(await call(fork.agent, { action: 'read' }), 'Session notes (2/1 words):\nfork basis' + warning)
      await call(fork.agent, { action: 'write', content: 'fork changed' })
      assert.equal(await call(parent.agent, { action: 'read' }), 'Session notes (2/1 words):\nchanged later' + warning)
    } finally { await spawn.dispose(); await fork.dispose() }
  } finally { await lead.dispose(); await parent.dispose(); await normal.dispose() }
})
