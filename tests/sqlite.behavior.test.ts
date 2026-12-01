import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import type { Agent } from '@deepseek-ai/dsh-agent'
import { ToolCallId } from '@deepseek-ai/dsh-llm'
import type { ToolExecutionToken } from '@deepseek-ai/dsh-tools'
import { creatorDomain, openCreatorStore } from '../src/creator-store.ts'
import { notesDomain } from '../src/notes-store.ts'
import en from '../locale/en.json' with { type: 'json' }
import { startHost } from './cozy-host.ts'

test('SQLite-only Host restores Cozy notes and creator mode and cleans orphan records', { timeout: 15_000 }, async t => {
  const scratch = await mkdtemp(join(tmpdir(), 'cozy-sqlite-'))
  const storage = join(scratch, 'cozy')
  const rows = [
    { id: 'session-persistence-sqlite', name: import.meta.resolve('@deepseek-ai/dsh-session-persistence-sqlite'), config: { root: join(scratch, 'sessions') } },
    { id: 'locale', name: import.meta.resolve('@deepseek-ai/dsh-client-locale'), config: { preference: 'en' } },
    { id: 'locale-settings-fixture', name: new URL('./fixtures/locale-settings.mjs', import.meta.url).href },
  ]
  const signal = new AbortController().signal
  const open = async () => {
    const fixture = await startHost(t, true, false, rows, undefined, storage)
    assert.ok(fixture.host.get('sessionPersistence'))
    assert.ok([...fixture.loader.entries()].find(entry => entry.options.id === 'session-persistence-sqlite')?.fiber)
    assert.equal([...fixture.loader.entries()].find(entry => entry.options.id === 'session-persistence-jsonl')?.fiber, undefined)
    return fixture
  }
  const notes = (fixture: Awaited<ReturnType<typeof open>>, agent: Agent, args: Record<string, string>) => {
    const definition = fixture.tool('cozy_notes', agent)!
    const callId = ToolCallId('sqlite-note')
    return definition.execute(args, { agent, name: definition.name, callId, rootCallId: callId, signal, arguments: args,
      token: Symbol() as ToolExecutionToken, deferContext() {}, concludeTurn() {} })
  }
  const creator = async (fixture: Awaited<ReturnType<typeof open>>, agent: Agent) =>
    (await fixture.host.commands.execute(agent, '/creator', [], signal))?.result

  let fixture: Awaited<ReturnType<typeof open>> | undefined
  try {
    fixture = await open()
    const root = await fixture.create()
    const id = root.agent.id
    assert.match(String(await notes(fixture, root.agent, { action: 'read' })), /Session notes are empty/)
    assert.match(String(await notes(fixture, root.agent, { action: 'write', content: 'stored in SQLite session' })), /Notes saved/)
    assert.deepEqual(await creator(fixture, root.agent), { kind: 'success', text: en.creatorOn })
    await fixture.host.get('sessionPersistence')!.flush()
    assert.ok(await fixture.host.get('sessionPersistence')!.stat(id))
    await root.dispose()
    await fixture.close()
    const orphan = randomUUID() as Agent['id']
    const aux = await startHost(t, false, false, rows, undefined, storage)
    const seedCreator = await aux.host.get('storageDomain')!.open(creatorDomain)
    const seedNotes = await aux.host.get('storageDomain')!.open(notesDomain)
    await seedCreator.table('state').put(orphan, { version: 1, enabled: true })
    await seedNotes.table('notes').put(orphan, { version: 1, text: 'orphan' })
    await seedCreator.close()
    await seedNotes.close()
    await aux.close()

    fixture = await open()
    assert.deepEqual((await fixture.host.get('sessionPersistence')!.list()).map((row: { header: { id: Agent['id'] } }) => row.header.id), [id])
    const { host } = fixture
    const resumed = await host.agents.resume({ resumeSessionId: id, setup: async ctx => { await host.agentPresets.mount(ctx, 'cozy-solo') } })
    assert.match(String(await notes(fixture, resumed.agent, { action: 'read' })), /stored in SQLite session/)
    assert.deepEqual(await creator(fixture, resumed.agent), { kind: 'success', text: en.creatorOff })
    await resumed.dispose()
    await fixture.close()
    const check = await startHost(t, false, false, rows, undefined, storage)
    const checkCreator = await check.host.get('storageDomain')!.open(creatorDomain)
    const checkNotes = await check.host.get('storageDomain')!.open(notesDomain)
    assert.equal(checkCreator.table('state').get(orphan), undefined)
    assert.equal(checkNotes.table('notes').get(orphan), undefined)
    await checkCreator.close()
    await checkNotes.close()
    const { read, update, close } = await openCreatorStore(check.host)
    try {
      const removed = Promise.withResolvers<void>()
      const dispose = check.host.on('domain/changed', change => {
        if (change.domain === creatorDomain.name && change.key === orphan && change.operation === 'deleted') removed.resolve()
      })
      try {
        await update(orphan, () => true)
        assert.equal(read(orphan), true)
        check.host.emit('api-session/removed', orphan)
        await removed.promise
        assert.equal(read(orphan), false)
      } finally { dispose() }
    } finally { await close() }
    await check.close()
  } finally {
    await fixture?.close()
    await rm(scratch, { recursive: true, force: true, maxRetries: 3 })
  }
})
