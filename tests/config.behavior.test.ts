import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'
import type { Context } from '@deepseek-ai/cordis'
import { boot } from '@deepseek-ai/dsh-app-boot'
import { defineDomain, domainTable } from '@deepseek-ai/dsh-storage-domain'
import { z } from 'zod'
import { settingsService } from '../src/index.ts'
import { presetDomain } from '../src/presets-store.ts'
import { copyId, presetNamespace, presetRecord } from '../src/presets-contract.ts'
import { builtinPromptPresets } from '../src/prompt.ts'
import { modeDefaults, removeCopy } from '../src/client/settings.ts'
import { loadBasePatches, presetRegistryPatch, startHost } from './cozy-host.ts'

test('preset copies commit with a stable ID and refresh the synchronous resolver', async t => {
  const scratch = mkdtempSync(join(tmpdir(), 'cozy-preset-library-'))
  const base = import.meta.resolve('@deepseek-ai/dsh-base/cordis.patch.yml')
  const patches = loadBasePatches()
  const ctx = await boot('cozy-config-test', fileURLToPath(new URL('fixtures/empty.yml', import.meta.url)), [
    ...patches,
    presetRegistryPatch(patches, 'cozy-solo'),
    ...['session-persistence-jsonl', 'session-query-sqlite', 'session-projection-cache', 'spill-local', 'credentials', 'authorization', 'session-telemetry-otel', 'deepseek-account', 'agent-team', 'tool-agent-team', 'session-checkpoint-policy'].map(id => ({ id, disabled: true })),
    { id: 'storage-json', config: { root: scratch } },
    { insert: [
      { id: 'cozy-fixture', name: new URL('../lib/index.js', import.meta.url).href, config: {} },
    ] },
  ], undefined, base)
  t.after(async () => { await ctx.fiber.dispose(); rmSync(scratch, { recursive: true, force: true }) })
  let host!: Context
  await ctx.plugin({ inject: ['storageDomain'], apply(inner: Context) { host = inner } })
  const entry = [...ctx.loader.entries()].find(row => row.options.id === 'cozy-fixture')!
  const settings = host.get(settingsService)!
  const store = host.get(presetNamespace)!
  const copy = await store.copy(modeDefaults.soloPromptPreset, '  Custom  ')
  assert.equal(copy.name, 'Custom')
  assert.equal(copyId.safeParse(copy.id).success, true)
  await entry.update({ config: { soloPromptPreset: copy.id } })
  assert.deepEqual(settings.currentPrompt('solo'), builtinPromptPresets[modeDefaults.soloPromptPreset])
  const updated = await store.save(copy.id, { name: 'Custom', sections: { ...copy.sections, delegationPolicy: 'Changed' } })
  assert.equal(updated.id, copy.id)
  assert.equal(settings.currentPrompt('solo').delegationPolicy, 'Changed')
  await assert.rejects(store.deleteCopy(copy.id), /still selected/)
  await entry.update({ config: { soloPromptPreset: modeDefaults.soloPromptPreset } })
  assert.deepEqual(settings.currentPrompt('solo'), builtinPromptPresets[modeDefaults.soloPromptPreset])
  const extra = await store.copy(copy.id, 'Custom')
  assert.equal(await store.deleteCopy(extra.id), true)
  assert.deepEqual(store.list(), [updated])
  await entry.update({ disabled: true })
  const domain = await host.storageDomain.open(presetDomain)
  try {
    const record = presetRecord.parse(domain.table('copies').get(copy.id))
    assert.deepEqual(record, { schemaVersion: 1, name: updated.name, sections: updated.sections })
    assert.equal(await domain.table('copies').delete(copy.id), true)
  } finally { await domain.close() }
})

test('deleting a selected copy first fences the two default writes', async () => {
  const snapshot = { status: 'ready' as const, value: { soloPromptPreset: 'copy', leadPromptPreset: 'copy', subagentModel: null, notesWordLimit: 6000, speakUpSteps: 16 }, writable: true, revision: 12, base: {}, user: {} }
  let removed = false
  const remove = async () => { removed = true; return { ok: true as const, value: true } }
  await assert.rejects(removeCopy('copy', ['soloPromptPreset'], snapshot, async () => assert.fail('unexpected write'), remove), /references changed/)
  await assert.rejects(removeCopy('copy', ['soloPromptPreset', 'leadPromptPreset'], snapshot, async () => false, remove), /refused/)
  assert.equal(removed, false)
  await removeCopy('copy', ['soloPromptPreset', 'leadPromptPreset'], snapshot, async (ops, revision) => {
    assert.equal(removed, false)
    assert.equal(revision, 12)
    assert.deepEqual(ops, Object.entries(modeDefaults).map(([field, value]) => ({ op: 'set', path: [field], value })))
    return true
  }, remove)
  assert.equal(removed, true)
})

test('startup writes the default Speak up prompt only to copies missing it', async t => {
  const scratch = mkdtempSync(join(tmpdir(), 'cozy-speak-up-migration-'))
  t.after(() => rmSync(scratch, { recursive: true, force: true }))
  const legacyId = 'c6813b85-d5dd-4b9b-a5e6-40a25d26b21a'
  const currentId = '62a4d5ba-e58f-4e16-a956-660237e7a5a9'
  const { speakUpPrompt, ...oldSections } = builtinPromptPresets[modeDefaults.leadPromptPreset]
  const old = { schemaVersion: 1, name: 'Old copy', sections: { ...oldSections, collaborationMain: 'Preserved old text' } }
  const current = { schemaVersion: 1, name: 'Current copy', sections: { ...oldSections, speakUpPrompt: 'Custom {{steps}}' } }
  const expected = { ...old, sections: { ...old.sections, speakUpPrompt } }
  const seed = await startHost(t, false, false, [], undefined, scratch)
  try {
    const domain = await seed.host.storageDomain.open(defineDomain({
      ...presetDomain, tables: { copies: domainTable<string, unknown>(z.unknown()) },
    }))
    try {
      await domain.table('copies').put(legacyId, old)
      await domain.table('copies').put(currentId, current)
    } finally { await domain.close() }
  } finally { await seed.close() }

  const missingId = '8c6033f2-07f7-427c-a4f7-d30461cfab07'
  const migrated = await startHost(t, false, false, [{
    id: 'cozy-fixture', name: new URL('../lib/index.js', import.meta.url).href,
    config: { soloPromptPreset: legacyId, leadPromptPreset: missingId },
  }], undefined, scratch)
  try {
    const settings = migrated.host.get(settingsService)!
    assert.equal(settings.currentPrompt('solo').collaborationMain, 'Preserved old text')
    assert.deepEqual(settings.currentPrompt('lead'), builtinPromptPresets[modeDefaults.leadPromptPreset])
    settings.refreshPromptPresets()
    const warnings = migrated.host.logger.buffer.filter(message => message.type === 'warn')
      .map(message => message.args.join(' ')).filter(text => text.includes('Cozy: prompt preset'))
    assert.equal(warnings.length, 1)
    assert.ok(warnings[0]!.includes(missingId))
    const copies = migrated.host.get(presetNamespace)!.list()
    assert.deepEqual(copies.find(copy => copy.id === legacyId), { id: legacyId, name: expected.name, sections: expected.sections })
    assert.deepEqual(copies.find(copy => copy.id === currentId), { id: currentId, name: current.name, sections: current.sections })
  } finally { await migrated.close() }

  const reopened = await startHost(t, false, false, [], undefined, scratch)
  try {
    const domain = await reopened.host.storageDomain.open(presetDomain)
    try {
      assert.deepEqual(domain.table('copies').get(legacyId), expected)
      assert.deepEqual(domain.table('copies').get(currentId), current)
    } finally { await domain.close() }
  } finally { await reopened.close() }
})
