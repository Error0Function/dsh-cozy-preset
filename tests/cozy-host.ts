import { randomUUID } from 'node:crypto'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createRequire } from 'node:module'
import type { TestContext } from 'node:test'
import { fileURLToPath, pathToFileURL } from 'node:url'
import type { Context } from '@deepseek-ai/cordis'
import { assembleContextFor, type Agent, type CreateAgentOptions } from '@deepseek-ai/dsh-agent'
import { boot, loadOptionalPatches } from '@deepseek-ai/dsh-app-boot'
import { ToolStep } from '@deepseek-ai/dsh-tools/pipeline'
import { registeredTool } from '../src/revision.ts'

const path = (url: string) => fileURLToPath(new URL(url, import.meta.url))
const base = import.meta.resolve('@deepseek-ai/dsh-base/cordis.patch.yml')
const requireBase = createRequire(base)
export function loadBasePatches() {
  const patches = loadOptionalPatches('test', fileURLToPath(base))!
  for (const patch of patches) {
    for (const row of patch.insert ?? []) {
      if (typeof row.name === 'string' && row.name.startsWith('@')) row.name = pathToFileURL(requireBase.resolve(row.name)).href
    }
  }
  return patches
}
export function presetRegistryPatch(patches: ReturnType<typeof loadBasePatches>, defaultPreset: string) {
  const row = { id: 'agent-preset-registry', name: import.meta.resolve('@deepseek-ai/dsh-agent-preset-registry'),
    disabled: false, config: { default: defaultPreset } }
  return patches.some(patch => patch.insert?.some(entry => entry.id === row.id)) ? row : { insert: [row] }
}
export const names = ['subagent', 'subagent_fork'] as const

/** A real Host with the base bundle, where `cozy` is the default preset and the policy row loads from the built package. */
export async function startHost(t: TestContext, loadCozy = false, creatorFixtures = false, extraRows: readonly { id: string, name: string, config?: object }[] = [], persistenceRoot?: string, storageRoot?: string) {
  const patches = loadBasePatches()
  // The base patch stores domains under the real DSH home; tests must never write there.
  const scratch = storageRoot === undefined ? mkdtempSync(join(tmpdir(), 'cozy-storage-')) : undefined
  storageRoot ??= scratch
  const ctx = await boot('cozy-test', path('fixtures/empty.yml'), [
    ...patches,
    { id: 'storage-json', config: { root: storageRoot } },
    presetRegistryPatch(patches, 'cozy-solo'),
    ...['session-persistence-jsonl', 'session-query-sqlite', 'session-projection-cache', 'spill-local', 'credentials', 'authorization', 'session-telemetry-otel', 'deepseek-account', 'agent-team', 'tool-agent-team', 'session-checkpoint-policy', 'subagent-spawn-in-process'].map(id => ({ id, disabled: true })),
    ...(persistenceRoot === undefined ? [] : [{ id: 'session-persistence-jsonl', disabled: false, config: { root: persistenceRoot } }]),
    { insert: [
      ...(creatorFixtures ? [{ id: 'creator-capability-fixture', name: new URL('./fixtures/creator-capability.mjs', import.meta.url).href }] : []),
      ...(loadCozy ? [{ id: 'cozy-fixture', name: new URL('../lib/index.js', import.meta.url).href, config: {} }] : []),
      ...extraRows,
    ] },
  ], undefined, base)
  t.after(async () => {
    await ctx.fiber.dispose()
    if (scratch !== undefined) rmSync(scratch, { recursive: true, force: true, maxRetries: 5 })
  })
  let host!: Context
  await ctx.extend({ baseUrl: new URL('../', import.meta.url).href }).plugin({
    inject: ['agentPresets', 'agents', 'tools', 'systemPrompt', 'subagents', 'llm', 'skills', 'commands', 'sessions', 'storageDomain'],
    apply(inner: Context) { host = inner },
  })
  const spawn = await import('@deepseek-ai/dsh-subagent-spawn-in-process')
  const create = async (depth = 0, mode: string = 'cozy-solo', agentOptions: CreateAgentOptions['agentOptions'] = { model: 'cozy-fixture-model' }) => await host.agents.create({
    sessionId: randomUUID() as CreateAgentOptions['sessionId'],
    meta: { delegationDepth: depth, cwd: process.cwd() },
    agentOptions,
    setup: async agentCtx => { await host.agentPresets.mount(agentCtx, mode) },
  })
  const sections = async (agent: Agent) => (await host.systemPrompt.assemble({
    ...assembleContextFor(agent), toolStep: ToolStep.capture(host.tools, agent),
  })).sections
  const sectionName = typeof host.tools.setRoot === 'function' ? 'tool:subagent' : 'dsh-cozy-preset:delegation'
  const policy = async (agent: Agent) => (await sections(agent)).find(row => row.name === sectionName)?.text ?? ''
  const tool = (name: string, agent: Agent) => registeredTool(host, name, agent)
  const officialGuidance = async (agent: Agent) => (await sections(agent)).filter(row => names.some(name => row.name === `tool:${name}`)).map(({ name, text }) => ({ name, text }))
  return { host, spawn, create, sections, policy, officialGuidance, tool, loader: ctx.loader, close: () => ctx.fiber.dispose() }
}
