import assert from 'node:assert/strict'
import { readdir, readFile } from 'node:fs/promises'
import { join } from 'node:path'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'
import type { CreateAgentOptions } from '@deepseek-ai/dsh-agent'
import { startLegacyHost } from './legacy-host.ts'
import { builtinPromptPresets } from '../src/prompt.ts'

interface Expected {
  sessions: { id: CreateAgentOptions['sessionId']; preset: string }[]
  soloNotes: { sessionId: CreateAgentOptions['sessionId']; text: string }
  copy: { id: string; name: string; workingStyleMain: string }
  notesWordLimit: number
}

const legacy = fileURLToPath(new URL('fixtures/legacy/', import.meta.url))

test('Cozy opens data saved by older releases', async t => {
  const versions = (await readdir(legacy, { withFileTypes: true }))
    .filter(entry => entry.isDirectory()).map(entry => entry.name).sort()
  assert(versions.length > 0, 'No legacy fixtures found')

  // Run serially: each fixture points DSH_HOME at its own throwaway home.
  for (const version of versions) await t.test(version, async t => {
    const fixture = join(legacy, version)
    const expected: Expected = JSON.parse(await readFile(join(fixture, 'expected.json'), 'utf8'))
    const { host, sessionQuery } = await startLegacyHost(t, fixture)

    const listed = await sessionQuery.listSessions()
    for (const { id, preset } of expected.sessions) {
      const saved = listed.find(row => row.header.id === id)
      assert(saved, `Session ${id} is missing from the list`)
      assert.equal(saved.header.agentPreset, preset)
      using opened = await sessionQuery.observeSession(id)
      assert.equal(opened.header.id, id)
      assert.equal(opened.header.agentPreset, preset)
      assert.equal((await host.agentPresets.resolve(preset)).broken, undefined, `Cannot use saved mode ${preset}`)
    }

    const settings = host.error0functionCozyPresetSettings
    assert.equal(settings.notes.read(expected.soloNotes.sessionId), expected.soloNotes.text)
    assert.equal(settings.currentNotesWordLimit(), expected.notesWordLimit)

    const copy = host.error0functionCozyPresetLibrary.list().find(row => row.id === expected.copy.id)
    assert(copy, `Preset copy ${expected.copy.id} is missing`)
    assert.equal(copy.name, expected.copy.name)
    assert.equal(copy.sections.workingStyleMain, expected.copy.workingStyleMain)
    assert.equal(copy.sections.speakUpPrompt, builtinPromptPresets['cozy-solo-default'].speakUpPrompt)
  })
})
