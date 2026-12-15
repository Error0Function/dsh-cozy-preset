import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'
import type { Agent, CreateAgentOptions } from '@deepseek-ai/dsh-agent'
import { loadOptionalPatches } from '@deepseek-ai/dsh-app-boot'
import { delegationDepthOf as officialDepth } from '@deepseek-ai/dsh-subagent'
import { delegationDepthOf } from '../src/depth.ts'
import { cozyPreset, modes } from '../src/preset.ts'
import { describeTool, policyText } from '../src/prompt.ts'
import { policyService, revisionService, revisionServiceLabel } from '../src/revision.ts'
import { names, startHost } from './cozy-host.ts'

const path = (url: string) => fileURLToPath(new URL(url, import.meta.url))
const official = loadOptionalPatches('test', path('fixtures/ptc.patch.yml'))!
const upstream: { descriptions: string[]; sections: { name: string; text: string }[] } = JSON.parse(readFileSync(path('fixtures/upstream-prompt.json'), 'utf8'))
const requireBase = createRequire(import.meta.resolve('@deepseek-ai/dsh-base/cordis.patch.yml'))


test('official PTC differs only in the intended rows and settings', () => {
  const upstreamPath = process.env.COZY_WATCH_PTC_PATCH
  const published = loadOptionalPatches('test', upstreamPath ?? fileURLToPath(import.meta.resolve('@deepseek-ai/dsh-web-app/presets/ptc.patch.yml')))!
  assert.deepEqual(published, official, 'The official npm PTC patch differs from the pinned fixture')
  const [{ insert }] = structuredClone(published)
  const config = (insert as { config: { plugins: any[] } }[])[0].config
  const rows = config.plugins.filter(row => !['persona', 'command-goal', 'tool-goal', 'planning'].includes(row.id))
  Object.assign(rows.find(row => row.id === 'tool-registry-ptc'), {
    inject: [revisionService], isolate: { [revisionService]: revisionServiceLabel('r1') },
  })
  rows.find(row => row.id === 'tool-plugin-manager').disabled = { __jsExpr: "!ctx.get('profileContext') || !ctx.get('pluginManager') || !ctx.get('sandboxPolicy')" }
  rows.find(row => row.id === 'tool-plugin-market').disabled = { __jsExpr: "!ctx.get('profileContext') || !ctx.get('pluginMarket')" }
  rows.push({ id: 'tool-cordis', name: '@deepseek-ai/dsh-tool-cordis', disabled: { __jsExpr: "!ctx.get('cordisInspect')" } })
  const delegation = rows.find(row => row.id === 'delegation')
  delete delegation.isolate
  delegation.config = delegation.config.filter((row: { id: string }) => !['workflow-ptc', 'tool-workflow'].includes(row.id))
  Object.assign(delegation.config[0].config ??= {}, { interrupt: true })
  for (const row of delegation.config.slice(1)) Object.assign(row.config, { modelSelection: false, modelDiscovery: false, maxDepth: 1 })
  for (const mode of ['solo', 'lead'] as const) {
    const expected = structuredClone(rows)
    expected.splice(rows.indexOf(delegation) + 1, 0, {
      id: 'dsh-cozy-preset-policy', name: 'dsh-cozy-preset/policy', isolate: { [policyService]: true, [revisionService]: revisionServiceLabel('r1') },
      config: { presetId: modes[mode].id, revision: 'r1', mode },
    })
    const description = 'Cozy test preset'
    assert.deepEqual(cozyPreset(mode, 'r1', description, () => {}), { ...modes[mode], description, plugins: expected })
  }
})

test('depth calculation matches the pinned runtime', () => {
  for (const runtime of [undefined, 0, 1, 3, -1, -0, 0.5, Infinity]) {
    for (const header of [undefined, 0, 1, 2]) {
      const agent = { options: { subagentDepth: runtime }, session: { header: { delegationDepth: header } } } as Agent
      if (runtime !== undefined && (!Number.isSafeInteger(runtime) || runtime < 0 || Object.is(runtime, -0))) {
        assert.throws(() => officialDepth(agent), /non-negative safe integer/)
        assert.throws(() => delegationDepthOf(agent), /non-negative safe integer/)
      } else assert.equal(delegationDepthOf(agent), officialDepth(agent))
    }
  }
})

test('installed upstream delegation implementations match the pinned fragments', () => {
  const fixtures: { name: string; package: string; lines: string[] }[] = JSON.parse(
    readFileSync(path('fixtures/upstream-delegation.json'), 'utf8'),
  )
  for (const { name, package: packageName, lines } of fixtures) {
    const sourcePath = fileURLToPath(import.meta.resolve(packageName))
    const source = readFileSync(sourcePath, 'utf8').split(/\r?\n/)
    const message = `${packageName} ${name} changed; recheck src/delegation.ts against the official implementation before updating this fixture.`
    const start = source.findIndex(line => line.trimStart().startsWith(name === 'execute' ? 'async execute(' : `function ${name}(`)
      || (name !== 'execute' && line.trimStart().startsWith(`async function ${name}(`)))
    assert.notEqual(start, -1, message)
    assert.deepEqual(source.slice(start, start + lines.length), lines, message)
  }
})

test('the installed upstream literal editor matches its pinned implementation', () => {
  const artifact = readFileSync(createRequire(requireBase.resolve('@deepseek-ai/dsh-fs-local')).resolve('@deepseek-ai/dsh-util-file-operations'), 'utf8').split(/\r?\n/)
  const fixture: Record<string, string[]> = JSON.parse(readFileSync(path('fixtures/upstream-literal-edit.json'), 'utf8'))
  for (const [name, lines] of Object.entries(fixture)) {
    const start = artifact.findIndex(line => line.trimStart().startsWith(`const ${name} = `))
    assert.notEqual(start, -1, `${name} needs review against the installed filesystem implementation`)
    assert.deepEqual(artifact.slice(start, start + lines.length), lines)
  }
})

test('installed upstream delegation descriptions and prompt sections match the pinned text', async t => {
  const { host, spawn, officialGuidance } = await startHost(t)
  await host.plugin(spawn, { providerName: 'spawn' })
  const bare = await host.agents.create({ sessionId: randomUUID() as CreateAgentOptions['sessionId'] })
  try {
    const sections = await officialGuidance(bare.agent)
    assert.deepEqual({
      descriptions: names.map(name => host.tools.get(name, bare.agent)?.description),
      sections,
    }, upstream)
    const policy = 'Fixture delegation policy.'
    assert.equal(policyText(policy, names, host.subagents.maxActiveSubagents), `${policy}\n\n${sections.find(section => section.name === 'tool:subagent')?.text}`)
  } finally { await bare.dispose() }
})

test('official delegation descriptions contain the completion sentence Cozy uses', async t => {
  const { host, spawn } = await startHost(t)
  await host.plugin(spawn, { providerName: 'spawn' })
  const bare = await host.agents.create({ sessionId: randomUUID() as CreateAgentOptions['sessionId'] })
  try {
    for (const name of names) {
      const official = host.tools.get(name, bare.agent)?.description
      assert.ok(official && describeTool(name, official), `${name} lacks the completion sentence used by src/prompt.ts`)
    }
  } finally { await bare.dispose() }
})
