import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { test } from 'node:test'
import { adaptOfficialPtcRows, detectHostCapabilities, fallbackCozyPtcRows, officialPtcPreset, parseLoaderYaml, readOfficialPtcPlugins } from '../src/compatibility.ts'

const patchText = readFileSync(new URL('./fixtures/ptc.patch.yml', import.meta.url), 'utf8')
const official = officialPtcPreset(parseLoaderYaml(patchText))
assert.ok(official, 'fixture must contain the official PTC declaration')

test('adapts the official PTC roles for 0.3.0-rc.2', () => {
  const capabilities = detectHostCapabilities(name =>
    name === '@deepseek-ai/dsh-tool-registry-ptc' || name === '@deepseek-ai/dsh-tool-document')
  const warnings: string[] = []
  const rows = adaptOfficialPtcRows(official.plugins, 'lead', 'revision', capabilities, message => warnings.push(message))
  assert.ok(rows)
  assert.equal(rows.some(row => row.id === 'tool-registry-ptc'), true)
  assert.deepEqual(rows.filter(row => row.id === 'tool-document').map(row => row.id), ['tool-document'])
  const replacedRows = new Set(['persona', 'command-goal', 'tool-goal', 'planning'])
  assert.equal(rows.some(row => row.id !== undefined && replacedRows.has(row.id)), false)
  const delegation = rows.find(row => row.id === 'delegation')!
  assert.deepEqual((delegation.config as { id: string }[]).map(row => row.id), [
    'tool-subagent-control', 'tool-subagent', 'tool-subagent-fork',
  ])
  for (const row of (delegation.config as { config: Record<string, unknown> }[]).slice(1)) {
    assert.equal(row.config.maxDepth, 1)
    assert.equal(row.config.modelSelection, false)
    assert.equal(row.config.modelDiscovery, false)
  }
  assert.equal((delegation.config as { config: { interrupt?: boolean } }[])[0].config.interrupt, true)
  assert.equal(rows[rows.indexOf(delegation) + 1]?.id, 'dsh-cozy-preset-policy')
  assert.deepEqual(warnings, [])
})

test('omits optional document tool when the host capability is absent', () => {
  const warnings: string[] = []
  const rows = adaptOfficialPtcRows(official.plugins, 'solo', 'revision', {
    ptcRegistry: true, documentTool: false,
  }, message => warnings.push(message))
  assert.ok(rows)
  assert.equal(rows.some(row => row.id === 'tool-document'), false)
  assert.ok(warnings.some(message => message.includes('document tool is not available')))
})

test('reads the PTC preset from an exported official bundle patch', () => {
  const warnings: string[] = []
  const rows = readOfficialPtcPlugins(specifier => {
    assert.equal(specifier, '@deepseek-ai/dsh-web-app/presets/ptc.patch.yml')
    return 'file:///official/ptc.patch.yml'
  }, url => {
    assert.equal(url, 'file:///official/ptc.patch.yml')
    return patchText
  }, message => warnings.push(message))
  assert.deepEqual(rows, official.plugins)
  assert.deepEqual(warnings, [])
})

test('warns and retains the PTC registry row when host capabilities are unknown', () => {
  const warnings: string[] = []
  const rows = fallbackCozyPtcRows('lead', 'revision', message => warnings.push(message), detectHostCapabilities(() => false))
  assert.ok(rows.some(row => row.id === 'tool-registry-ptc'))
  assert.equal(rows.some(row => row.id === 'tool-document'), false)
  assert.equal(warnings.length, 2)
  assert.match(warnings[1], /PTC registry row is not available/)
})

test('warns about a new official row but preserves it unchanged', () => {
  const rows: Parameters<typeof adaptOfficialPtcRows>[0] = [...official.plugins, { id: 'future-ptc-tool', name: '@future/ptc-tool' }]
  const warnings: string[] = []
  const adapted = adaptOfficialPtcRows(rows, 'solo', 'revision', {
    ptcRegistry: true, documentTool: true,
  }, message => warnings.push(message))
  assert.ok(adapted)
  assert.deepEqual(adapted.find(row => row.id === 'future-ptc-tool'), { id: 'future-ptc-tool', name: '@future/ptc-tool' })
  assert.ok(warnings.some(message => message.includes('future-ptc-tool') && message.includes('not recognized')))
})

test('rejects missing, duplicate and mismatched delegation roles before applying Cozy policy', () => {
  for (const change of ['missing', 'duplicate', 'mismatch']) {
    const rows: Parameters<typeof adaptOfficialPtcRows>[0] = structuredClone(official!.plugins)
    const group = rows.find(row => row.id === 'delegation')!.config as typeof rows
    const fork = group.find(row => row.id === 'tool-subagent-fork')!
    if (change === 'missing') group.splice(group.indexOf(fork), 1)
    if (change === 'duplicate') group.push(fork)
    if (change === 'mismatch') fork.config = { provider: 'spawn', toolName: 'subagent_fork' }
    const warnings: string[] = []
    assert.equal(adaptOfficialPtcRows(rows, 'solo', 'r', detectHostCapabilities(() => true), message => warnings.push(message)), undefined)
    assert.match(warnings.join(' '), /spawn or fork/)
  }
})
