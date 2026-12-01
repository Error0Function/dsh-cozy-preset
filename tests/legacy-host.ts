import { cp, mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { TestContext } from 'node:test'
import { fileURLToPath } from 'node:url'
import type { Context } from '@deepseek-ai/cordis'
import { boot, loadOptionalPatches } from '@deepseek-ai/dsh-app-boot'
import type { CreateAgentOptions } from '@deepseek-ai/dsh-agent'
import { settingsService } from '../src/index.ts'
import { presetNamespace } from '../src/presets-contract.ts'
import { loadBasePatches, presetRegistryPatch } from './cozy-host.ts'

const path = (url: string) => fileURLToPath(new URL(url, import.meta.url))
const base = import.meta.resolve('@deepseek-ai/dsh-base/cordis.patch.yml')
const bundle = import.meta.resolve('dsh-cozy-preset/cordis.patch.yml')

// The base bundle supplies this service transitively. Use the public methods the test reads.
type SessionId = CreateAgentOptions['sessionId']
type SavedSession = { header: { id: SessionId; agentPreset?: string } }
interface SessionQuery {
  listSessions(): Promise<SavedSession[]>
  observeSession(id: SessionId): Promise<SavedSession & Disposable>
}

/**
 * Boot the real base bundle on a disposable copy of a scrubbed DSH home.
 * Each release adds a versioned directory with `home/`, the saved `cozy.patch.yml`,
 * and `expected.json`. Keep old fixtures frozen and adapt physical restoration here.
 */
export async function startLegacyHost(t: TestContext, fixture: string) {
  const scratch = await mkdtemp(join(tmpdir(), 'cozy-legacy-test-'))
  const savedHome = process.env.DSH_HOME
  let ctx: Context | undefined
  t.after(async () => {
    try { await ctx?.fiber.dispose() } finally {
      if (savedHome === undefined) delete process.env.DSH_HOME
      else process.env.DSH_HOME = savedHome
      await rm(scratch, { recursive: true, force: true, maxRetries: 3 })
    }
  })
  await cp(join(fixture, 'home'), scratch, { recursive: true })
  process.env.DSH_HOME = scratch

  const bundlePatches = loadOptionalPatches('cozy-legacy-test', fileURLToPath(bundle))!
  for (const patch of bundlePatches) {
    for (const row of patch.insert ?? []) {
      if (row.name === 'dsh-cozy-preset') row.name = import.meta.resolve('dsh-cozy-preset')
    }
  }
  const savedSettings = loadOptionalPatches('cozy-legacy-test', join(fixture, 'cozy.patch.yml'))!
  const patches = loadBasePatches()
  ctx = await boot('cozy-legacy-test', path('fixtures/empty.yml'), [
    ...patches,
    presetRegistryPatch(patches, 'ptc'),
    ...['credentials', 'authorization', 'session-telemetry-otel', 'deepseek-account', 'agent-team', 'tool-agent-team'].map(id => ({ id, disabled: true })),
    ...bundlePatches,
    ...savedSettings,
  ], undefined, base)
  let host: Context | undefined
  await ctx.plugin({
    inject: ['sessionQuery', 'agentPresets', settingsService, presetNamespace],
    apply(inner: Context) { host = inner },
  })
  const sessionQuery: SessionQuery | undefined = host?.get('sessionQuery')
  if (!host || !sessionQuery) throw new Error('Legacy replay requires session query and Cozy services')
  return { host, sessionQuery }
}
