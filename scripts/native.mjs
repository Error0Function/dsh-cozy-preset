import { existsSync, mkdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { parseArgs } from 'node:util'
import { assertCozyEnabledInConfigDump, dshVersionFromManifest, fetchDsh, log, reportHome, run, sanitizeDiagnosticError, scratchDir } from './commands.mjs'

const root = fileURLToPath(new URL('..', import.meta.url))
const manifest = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8'))
const defaultArchive = join(root, 'dist', manifest.name.replace(/^@/, '').replace('/', '-') + '.tgz')
const probeFile = join(root, 'tests', 'native', 'probe.mjs')
const probePatch = join(root, 'tests', 'native', 'patch.mjs')

const isPlainObject = (value) => typeof value === 'object' && value !== null && !Array.isArray(value)

export function assertNativeProbeEvidence(summary) {
  if (!isPlainObject(summary)) {
    throw new Error('Native probe summary must be a JSON object')
  }
  const { runtimeLoad, functional } = summary
  if (!isPlainObject(runtimeLoad)) {
    throw new Error('Native probe output is missing runtimeLoad evidence')
  }
  if (runtimeLoad.cozyEntryFound !== true) {
    throw new Error('Native probe runtimeLoad evidence did not confirm cozyEntryFound')
  }
  if (runtimeLoad.cozySettingsRegistered !== true) {
    throw new Error('Native probe runtimeLoad evidence did not confirm cozySettingsRegistered')
  }
  if (runtimeLoad.presetLibraryRegistered !== true) {
    throw new Error('Native probe runtimeLoad evidence did not confirm presetLibraryRegistered')
  }
  const modes = ['cozy-solo', 'cozy-lead']
  if (!Array.isArray(runtimeLoad.modesLoaded) || !modes.every(id => runtimeLoad.modesLoaded.includes(id))) {
    throw new Error('Native probe runtimeLoad evidence is missing loaded modes')
  }

  if (!isPlainObject(functional)) {
    throw new Error('Native probe output is missing functional evidence')
  }
  if (functional.presetLibrary !== true) {
    throw new Error('Native probe functional evidence did not confirm presetLibrary')
  }
  if (!Array.isArray(functional.results) || !modes.every(id => functional.results.some(row => row?.id === id))) {
    throw new Error('Native probe functional evidence is missing mode results')
  }
  if (!Array.isArray(functional.delegation)) throw new Error('Native probe functional evidence is missing delegation results')
  for (const id of modes) {
    for (const tool of ['subagent', 'subagent_fork']) {
      const matches = functional.delegation.filter(row => row?.presetId === id && row.toolName === tool)
      if (matches.length !== 1 || matches[0].stopReason !== 'completed' || matches[0].parentSettledReplyVerified !== true) {
        throw new Error(`Native probe functional evidence is missing delegation results or has conflicting results for ${id}/${tool}`)
      }
    }
  }
  return { runtimeLoad, functional }
}

export function parseNativeProbeSummary(probeRun) {
  const lines = Array.isArray(probeRun)
    ? probeRun
    : (typeof probeRun?.stdout === 'string' && probeRun.stdout.length > 0
      ? probeRun.stdout.split(/\r?\n/)
      : (probeRun?.lines ?? []))

  let lastParseError
  for (const line of [...lines].reverse()) {
    const trimmed = typeof line === 'string' ? line.trim() : ''
    if (!trimmed.startsWith('{')) continue
    try {
      const parsed = JSON.parse(trimmed)
      if (isPlainObject(parsed) && ('runtimeLoad' in parsed || 'functional' in parsed)) {
        return assertNativeProbeEvidence(parsed)
      }
    } catch (error) {
      lastParseError ??= error
    }
  }
  if (lastParseError) {
    throw new Error(`Native probe exited without a valid JSON summary (${lastParseError.message})`)
  }
  throw new Error('Native probe exited without emitting a runtimeLoad/functional JSON summary')
}

export async function nativeProbe(version, install, deps = {}) {
  const probePath = deps.probeFilePath ?? probeFile
  if (!existsSync(probePath)) throw new Error('Missing the native probe tests/native/probe.mjs')
  const makeScratch = deps.scratchDir ?? scratchDir
  const fetchCli = deps.fetchDsh ?? fetchDsh
  const runCli = deps.run ?? run
  const assertConfigDump = deps.assertCozyEnabledInConfigDump ?? assertCozyEnabledInConfigDump
  const inspectHome = deps.reportHome ?? reportHome
  const loadExtraPatches = deps.loadPatches ?? (async (bin) => (
    existsSync(probePatch) ? (await import(pathToFileURL(probePatch).href)).patches(bin) : []
  ))

  const scratch = makeScratch('dsh-native-')
  try {
    const env = { ...process.env, DSH_HOME: join(scratch, 'home'), DSH_TELEMETRY_DISABLED: '1' }
    const patch = join(scratch, 'probe.patch.yml')
    const row = { id: 'native-probe', name: pathToFileURL(realpathSync(probePath)).href }
    const options = { cwd: scratch, env }

    try {
      const bin = await fetchCli(version)
      const extra = await loadExtraPatches(bin)
      // JSON is valid YAML, so the patch needs no YAML serializer.
      writeFileSync(patch, JSON.stringify([{ id: 'headless-runner', disabled: true }, ...extra, { insert: [row] }], null, 2) + '\n')
      const cli = (name, args, overrides) => runCli(name, process.execPath, [bin, ...args], { ...options, ...overrides })
      const actualCliVersion = (await cli('check the DSH CLI', ['--version'], { capture: true, echo: false })).stdout.trim()
      if (actualCliVersion !== version) {
        throw new Error(`Expected DSH CLI version ${version}, got ${actualCliVersion || '(empty)'}`)
      }
      await install(cli, options)
      const dump = await cli('dump headless profile configuration', ['--profile', 'headless', '--patch', patch, '--dump-config'], { capture: true, echo: false })
      const configurationExport = await assertConfigDump(dump.stdout, { bin, profile: 'headless' })
      log(`Verified headless --dump-config (cli=${actualCliVersion}, entry=${configurationExport.entryName}, enabled=true, entries=${configurationExport.entryCount})`)
      const probeRun = await cli('run the native probe', ['--profile', 'headless', '--patch', patch, 'probe'], { capture: true, echo: true })
      const { runtimeLoad, functional } = parseNativeProbeSummary(probeRun)
      return {
        actualCliVersion,
        configurationExport,
        runtimeLoad,
        functional,
      }
    } catch (error) {
      inspectHome(env.DSH_HOME)
      throw sanitizeDiagnosticError(error)
    }
  } finally {
    try { rmSync(scratch, { recursive: true, force: true, maxRetries: 3 }) } catch (error) { console.warn(`Cleanup skipped: ${error.message}`) }
  }
}

export async function probeArchive(input = defaultArchive, version = dshVersionFromManifest(manifest), deps) {
  const target = realpathSync(input)
  return nativeProbe(version, (cli, options) => cli('install the archive', ['plugin', '--profile', 'headless', 'add', target, '--ignore-scripts'], options), deps)
}

export function parseNativeCliArgs(argv = process.argv.slice(2)) {
  const cliArgs = argv[0] === '--' ? argv.slice(1) : argv
  const { values, positionals } = parseArgs({
    args: cliArgs,
    allowPositionals: true,
    options: {
      tgz: { type: 'string' },
      version: { type: 'string' },
    },
  })
  return {
    input: values.tgz ?? positionals[0],
    version: values.version ?? process.env.CI_DSH_VERSION ?? dshVersionFromManifest(manifest),
  }
}

if (import.meta.main) {
  try {
    const { input, version } = parseNativeCliArgs(process.argv.slice(2))
    if (input) {
      await probeArchive(input, version)
    } else {
      const tempPackDir = scratchDir('dsh-native-pack-')
      try {
        const outDir = join(tempPackDir, 'candidate')
        mkdirSync(outDir, { recursive: true })
        const archivePath = join(outDir, `${manifest.name.replace(/^@/, '').replace('/', '-')}.tgz`)
        await run('pack temporary archive for native probe', 'pnpm', ['pack', '--out', archivePath], { cwd: root })
        await probeArchive(archivePath, version)
      } finally {
        try { rmSync(tempPackDir, { recursive: true, force: true, maxRetries: 3 }) } catch (error) { console.warn(`Cleanup skipped: ${error.message}`) }
      }
    }
  } catch (error) {
    const clean = sanitizeDiagnosticError(error)
    console.error(clean.stack || clean.message)
    process.exitCode = 1
  }
}
