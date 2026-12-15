import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { log, run, stepBudgetMs } from './commands.mjs'
import { resolveDshVersionRange } from './dsh-versions.mjs'

const root = dirname(dirname(fileURLToPath(import.meta.url)))
const tempKeys = new Set(['dsh_home', 'tmpdir', 'temp', 'tmp'])
const seconds = (ms) => `${(ms / 1000).toFixed(2)}s`

function isolatedEnv(baseEnv, dshHome, tempDir) {
  const next = {}
  for (const [key, value] of Object.entries(baseEnv)) {
    if (!tempKeys.has(key.toLowerCase())) next[key] = value
  }
  next.DSH_HOME = dshHome
  next.DSH_TELEMETRY_DISABLED = '1'
  next.COZY_DSH_CACHE_DIR = baseEnv.COZY_DSH_CACHE_DIR || baseEnv.RUNNER_TEMP || tmpdir()
  next.TMPDIR = tempDir
  next.TEMP = tempDir
  next.TMP = tempDir
  return next
}

function discoverNodeTests(cwd) {
  const testsDir = join(cwd, 'tests')
  const files = readdirSync(testsDir, { withFileTypes: true })
    .filter((entry) => entry.isFile() && entry.name.endsWith('.test.ts'))
    .map((entry) => join('tests', entry.name))
    .sort()
  if (files.length === 0) throw new Error(`No *.test.ts files found in ${testsDir}`)
  return files
}

function createBranchEnv(baseEnv, scratch, label, mkdir = mkdirSync) {
  const safe = label.replace(/[^A-Za-z0-9._-]+/g, '_')
  const homeDir = join(scratch, `${safe}-dsh-home`)
  const tmpDir = join(scratch, `${safe}-tmp`)
  mkdir(homeDir, { recursive: true })
  mkdir(tmpDir, { recursive: true })
  return isolatedEnv(baseEnv, homeDir, tmpDir)
}

function defaultBuildStep(cwd, archivePath) {
  if (archivePath) {
    return { name: 'build', command: 'pnpm', args: ['pack', '--out', archivePath], cwd }
  }
  return { name: 'build', command: 'pnpm', args: ['run', 'build'], cwd }
}

function defaultFastBranches(cwd, nodeTestFiles) {
  return [
    {
      name: 'typecheck',
      command: process.execPath,
      args: [join(cwd, 'node_modules', 'typescript', 'bin', 'tsc'), '--noEmit'],
    },
    {
      name: 'node',
      command: process.execPath,
      args: ['--import', './tests/resolve-junctions.mjs', '--test', ...(nodeTestFiles ?? discoverNodeTests(cwd))],
    },
    {
      name: 'vitest',
      command: process.execPath,
      args: ['--import', './tests/resolve-junctions.mjs', join(cwd, 'node_modules', 'vitest', 'vitest.mjs'), 'run', 'tests/cozy-settings.client.spec.tsx', 'tests/persistence'],
    },
  ]
}

function defaultNativeSteps(versions, archivePath) {
  if (versions.length === 1) {
    return [{
      name: 'native',
      command: process.execPath,
      args: ['scripts/native.mjs', ...(archivePath ? ['--tgz', archivePath] : [])],
    }]
  }
  return versions.map((version) => ({
    name: `native (${version})`,
    version,
    command: process.execPath,
    args: ['scripts/native.mjs', ...(archivePath ? ['--tgz', archivePath] : []), '--version', version],
  }))
}

function defaultWebBranch(archivePath, targetVersion, multiVersion) {
  return {
    name: 'web',
    command: process.execPath,
    args: [
      'scripts/web.mjs',
      ...(archivePath ? ['--tgz', archivePath] : []),
      ...(multiVersion && targetVersion ? ['--version', targetVersion] : []),
    ],
  }
}

async function runWithConcurrency(items, concurrency, worker) {
  const results = new Array(items.length)
  let cursor = 0
  const workers = Array.from({ length: Math.min(concurrency, items.length) }, async () => {
    while (cursor < items.length) {
      const index = cursor++
      results[index] = await worker(items[index], index)
    }
  })
  await Promise.all(workers)
  return results
}

async function runStep(step, { cwd, env, prepareEnv, capture, echo, allowFailure, runCommand, stepTimeoutMs, enforceProcessBudget }) {
  const started = Date.now()
  try {
    const stepEnv = prepareEnv ? prepareEnv() : env
    const result = await runCommand(step.name, step.command, step.args, {
      cwd: step.cwd ?? cwd,
      env: stepEnv,
      capture,
      echo,
      allowFailure,
      timeoutMs: step.timeoutMs ?? stepTimeoutMs,
      enforceProcessBudget,
    })
    const durationMs = Date.now() - started
    const code = result?.code ?? 0
    return {
      name: step.name,
      status: code === 0 ? 'passed' : 'failed',
      code,
      durationMs,
      lines: result?.lines ?? [],
    }
  } catch (error) {
    return {
      name: step.name,
      status: 'failed',
      code: 1,
      durationMs: Date.now() - started,
      lines: [],
      error: error instanceof Error ? error.message : String(error),
    }
  }
}

export class TestSuiteError extends Error {
  constructor(message, summary) {
    super(message)
    this.name = 'TestSuiteError'
    this.summary = summary
  }
}

function failedBranch(name, reason) {
  return {
    name,
    status: 'failed',
    code: 1,
    durationMs: 0,
    lines: [],
    error: reason instanceof Error ? reason.message : String(reason),
  }
}

function settleBranchGroup(steps, promise) {
  return promise.then(
    (items) => items,
    (reason) => steps.map((step) => failedBranch(step.name, reason)),
  )
}

/**
 * Run a single build (and temporary scratch tarball pack when native/web branches run) first,
 * then execute `tsc --noEmit`, Node tests, Vitest, and optionally native/Web probes in parallel
 * with isolated per-branch temporary state. Waits for all started branches to finish before
 * reporting timings and failures, and cleans up scratch directories in all outcomes.
 */
export async function runTestSuite(options = {}) {
  const {
    cwd = root,
    env = process.env,
    tempRoot = env.RUNNER_TEMP || tmpdir(),
    mkdir = mkdirSync,
    runCommand = run,
    includeNative = true,
    includeWeb = true,
    nodeTestFiles,
    dshVersions,
    fetchPublished,
    nativeConcurrency = 2,
    stepTimeoutMs = stepBudgetMs,
    enforceProcessBudget = false,
    quiet = false,
  } = options

  if (!Number.isInteger(nativeConcurrency) || nativeConcurrency < 1) {
    throw new Error(`Expected positive integer nativeConcurrency, got ${nativeConcurrency}`)
  }

  let resolvedVersions
  let targetVersion
  if (!options.branches && includeNative) {
    if (dshVersions !== undefined) {
      if (!Array.isArray(dshVersions) || dshVersions.length === 0 || dshVersions.some((v) => typeof v !== 'string' || !v)) {
        throw new Error('Expected a non-empty string array for dshVersions')
      }
      resolvedVersions = [...dshVersions]
      targetVersion = resolvedVersions.at(-1)
    } else {
      const range = await resolveDshVersionRange({ cwd, env, fetchPublished })
      resolvedVersions = range.versions
      targetVersion = range.target
    }
  }

  const suiteStarted = Date.now()
  const scratch = mkdtempSync(join(resolve(tempRoot), 'cozy-test-'))
  const needsArchive = !options.build && !options.branches && (includeNative || includeWeb)
  const manifestData = needsArchive ? JSON.parse(readFileSync(join(cwd, 'package.json'), 'utf8')) : undefined
  const archivePath = needsArchive
    ? join(scratch, 'candidate', `${manifestData.name.replace(/^@/, '').replace('/', '-')}.tgz`)
    : undefined
  if (archivePath) mkdir(dirname(archivePath), { recursive: true })
  const build = options.build ?? defaultBuildStep(cwd, archivePath)

  const customBranches = options.branches
  const fastBranches = customBranches ? [...customBranches] : defaultFastBranches(cwd, nodeTestFiles)
  const nativeSteps = customBranches || !includeNative ? [] : defaultNativeSteps(resolvedVersions, archivePath)
  const webBranch = customBranches || !includeWeb
    ? undefined
    : defaultWebBranch(archivePath, targetVersion, (resolvedVersions?.length ?? 1) > 1)
  const allBranchSpecs = [...fastBranches, ...nativeSteps, ...(webBranch ? [webBranch] : [])]

  let buildResult
  let branchResults = allBranchSpecs.map((branch) => ({ name: branch.name, status: 'skipped', durationMs: 0, lines: [] }))

  try {
    buildResult = await runStep(build, {
      cwd,
      prepareEnv: () => createBranchEnv(env, scratch, 'build', mkdir),
      capture: quiet,
      echo: !quiet,
      allowFailure: true,
      runCommand,
      stepTimeoutMs,
      enforceProcessBudget,
    })

    if (buildResult.status === 'passed') {
      const runBranch = (step, envLabel) => runStep(step, {
        cwd,
        prepareEnv: () => createBranchEnv(env, scratch, envLabel, mkdir),
        capture: true,
        echo: false,
        allowFailure: true,
        runCommand,
        stepTimeoutMs,
        enforceProcessBudget,
      })

      const fastPromise = Promise.allSettled(
        fastBranches.map((branch, index) => runBranch(branch, `${index}-${branch.name}`)),
      ).then((settled) => settled.map((entry, index) =>
        entry.status === 'fulfilled' ? entry.value : failedBranch(fastBranches[index].name, entry.reason)))
      const nativePromise = settleBranchGroup(
        nativeSteps,
        nativeSteps.length > 0
          ? runWithConcurrency(nativeSteps, Math.min(nativeConcurrency, nativeSteps.length), (step, index) =>
            runBranch(step, nativeSteps.length === 1 ? '3-native' : `native-${index}-${step.version}`))
          : Promise.resolve([]),
      )
      const webPromise = settleBranchGroup(
        webBranch ? [webBranch] : [],
        webBranch
          ? runBranch(webBranch, `${fastBranches.length + nativeSteps.length}-web`).then((item) => [item])
          : Promise.resolve([]),
      )

      const [mappedFast, mappedNative, mappedWeb] = await Promise.all([fastPromise, nativePromise, webPromise])
      branchResults = [...mappedFast, ...mappedNative, ...mappedWeb]
    }
  } finally {
    rmSync(scratch, { recursive: true, force: true, maxRetries: 3 })
  }

  const durationMs = Date.now() - suiteStarted
  const failed = [
    ...(buildResult.status === 'failed' ? [buildResult] : []),
    ...branchResults.filter((item) => item.status === 'failed'),
  ]
  const ok = failed.length === 0

  if (!quiet) {
    if (buildResult.error) {
      console.log(`\n=== ${buildResult.name} (${buildResult.status} in ${seconds(buildResult.durationMs)}) ===`)
      console.log(buildResult.error)
    }
    for (const branch of branchResults) {
      if (branch.status === 'skipped') continue
      console.log(`\n=== ${branch.name} (${branch.status} in ${seconds(branch.durationMs)}) ===`)
      for (const line of branch.lines) console.log(line)
      if (branch.error) console.log(branch.error)
    }
    const parts = [
      `total ${seconds(durationMs)}`,
      `build ${seconds(buildResult.durationMs)} (${buildResult.status})`,
      ...branchResults.map((branch) => `${branch.name} ${seconds(branch.durationMs)} (${branch.status})`),
    ]
    log(`Test summary: ${parts.join(' | ')}`)
  }

  const summary = {
    ok,
    durationMs,
    scratch,
    build: {
      name: buildResult.name,
      status: buildResult.status,
      code: buildResult.code,
      durationMs: buildResult.durationMs,
      ...(buildResult.error ? { error: buildResult.error } : {}),
    },
    branches: branchResults.map(({ name, status, code, durationMs: branchMs, error }) => ({
      name, status, ...(code !== undefined ? { code } : {}), durationMs: branchMs, ...(error ? { error } : {}),
    })),
  }

  if (!ok) {
    const detail = failed.map((item) => {
      const codePart = item.code !== undefined ? ` (exit ${item.code})` : ''
      const errorPart = item.error ? `: ${item.error}` : ''
      return `${item.name}${codePart}${errorPart}`
    }).join('; ')
    throw new TestSuiteError(`Unified test suite failed: ${detail}`, summary)
  }
  return summary
}

if (import.meta.main) {
  if (process.argv.slice(2).length > 0) {
    console.error('Usage: node scripts/test.mjs')
    process.exitCode = 1
  } else {
    try {
      await runTestSuite()
    } catch (error) {
      console.error(error instanceof Error ? error.message : String(error))
      process.exitCode = 1
    }
  }
}
