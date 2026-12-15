import { hash } from 'node:crypto'
import assert from 'node:assert/strict'
import { spawnSync, type ChildProcess } from 'node:child_process'
import { appendFileSync, chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { delimiter, join } from 'node:path'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'
import {
  assertCandidateRun as ciAssertCandidateRun,
  assertIdentity as ciAssertIdentity,
  assertWebProbeEvidence as ciAssertWebProbeEvidence,
  dispatchRelease as ciDispatchRelease,
  expectedCiJobs as ciExpectedCiJobs,
  fetchAllRunJobs as ciFetchAllRunJobs,
  formatNativeConsumeSummary as ciFormatNativeConsumeSummary,
  formatWebConsumeSummary as ciFormatWebConsumeSummary,
  isOlderRelease as ciIsOlderRelease,
  MAX_MATRIX_JOBS,
  planDshMatrix as ciPlanDshMatrix,
  publishVerified as ciPublishVerified,
  releaseCheck as ciReleaseCheck,
  releaseVersion as ciReleaseVersion,
  reportRunChecks as ciReportRunChecks,
  verifyCandidate as ciVerifyCandidate,
  verifyCandidateInventory as ciVerifyCandidateInventory,
} from '../scripts/ci.mjs'
import {
  assertNativeProbeEvidence,
  nativeProbe,
  parseNativeCliArgs,
  parseNativeProbeSummary,
} from '../scripts/native.mjs'
import {
  compareSemver,
  fetchPublishedDshVersions,
  parseSemver,
  readDshEndpoints,
  readMinimumDshVersion,
  readTargetDshVersion,
  resolveDshVersionRange,
  validateVersionInventory,
} from '../scripts/dsh-versions.mjs'
import {
  assertCozyEnabledInConfigDump,
  run as runCommandReal,
  sanitizeDiagnosticError,
  sanitizeDiagnosticText,
} from '../scripts/commands.mjs'
import { runTestSuite, TestSuiteError } from '../scripts/test.mjs'
import { parseWebCliArgs } from '../scripts/web.mjs'
import { assertDelegationResult } from './native/probe.mjs'
import { assertWebDelegationTurn } from './web/assertions.mjs'
import { summarizeObservedRequest } from './web/observer.mjs'
import { startWebServer } from './web/server.mjs'
import { createTraceReader, waitForCondition } from './web/wait.mjs'

const root = fileURLToPath(new URL('..', import.meta.url))
const manifest = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8'))

function packTarFixture(baseDir: string, pkgManifest: Record<string, unknown>, identityMeta: Record<string, unknown>) {
  const pkgDir = join(baseDir, 'pkg', 'package')
  mkdirSync(pkgDir, { recursive: true })
  writeFileSync(join(pkgDir, 'package.json'), JSON.stringify(pkgManifest))
  const archivePath = join(baseDir, 'candidate.tgz')
  const tarRes = spawnSync('tar', ['-czf', archivePath, '-C', join(baseDir, 'pkg'), 'package'], { encoding: 'utf8' })
  assert.equal(tarRes.status, 0, tarRes.stderr)
  const sha256 = hash('sha256', readFileSync(archivePath)).toUpperCase()
  const digestPath = join(baseDir, 'SHA256')
  const identityPath = join(baseDir, 'candidate.json')
  writeFileSync(digestPath, `${sha256}\n`)
  writeFileSync(identityPath, JSON.stringify({ ...identityMeta, sha256 }))
  return { archivePath, digestPath, identityPath, sha256 }
}

function createStubPnpmBin(scratch: string, versions: string[]): string {
  const binDir = join(scratch, 'stub-bin')
  mkdirSync(binDir, { recursive: true })
  const scriptPath = join(binDir, 'fake-pnpm.mjs')
  writeFileSync(scriptPath, [
    'const expected = "view @deepseek-ai/dsh versions --json --registry https://registry.npmjs.org --ignore-workspace"',
    'const badReg = Object.entries(process.env).filter(([k, v]) => /^(?:npm|pnpm)_config_.*registry$/i.test(k) && v !== "https://registry.npmjs.org")',
    'if (process.argv.slice(2).join(" ") === expected && badReg.length === 0 && process.env.npm_config_registry === "https://registry.npmjs.org") {',
    '  console.error("pnpm warn simulated registry notice on stderr")',
    `  process.stdout.write(${JSON.stringify(JSON.stringify(versions))} + "\\n")`,
    '} else {',
    '  console.error("Unexpected pnpm args/env: " + process.argv.slice(2).join(" ") + " badReg=" + JSON.stringify(badReg))',
    '  process.exitCode = 2',
    '}',
  ].join('\n'))
  if (process.platform === 'win32') {
    writeFileSync(join(binDir, 'pnpm.cmd'), `@echo off\r\n"${process.execPath}" "${scriptPath}" %*\r\n`)
  } else {
    const shPath = join(binDir, 'pnpm')
    writeFileSync(shPath, `#!/bin/sh\nexec "${process.execPath}" "${scriptPath}" "$@"\n`)
    chmodSync(shPath, 0o755)
  }
  return binDir
}

test('dsh-versions reads real manifest dynamically and resolves synthetic equal endpoints offline', async () => {
  const real = readDshEndpoints(manifest)
  assert.equal(real.range, manifest.engines?.dsh)
  assert.doesNotThrow(() => parseSemver(real.min))
  assert.doesNotThrow(() => parseSemver(real.target))
  assert.ok(compareSemver(real.min, real.target) <= 0)

  let realFetched = 0
  const realResolved = await resolveDshVersionRange({
    manifest,
    fetchPublished: async () => {
      realFetched++
      return real.min === real.target ? [real.target] : [real.min, real.target]
    },
  })
  assert.equal(realFetched, real.min === real.target ? 0 : 1)
  assert.equal(realResolved.versions[0], real.min)
  assert.equal(realResolved.versions.at(-1), real.target)

  let syntheticFetched = 0
  const equalResult = await resolveDshVersionRange({
    manifest: {
      engines: { dsh: '>=0.3.0-rc.1' },
      devDependencies: { '@deepseek-ai/dsh-agent': '0.3.0-rc.1' },
    },
    fetchPublished: async () => {
      syntheticFetched++
      return []
    },
  })
  assert.equal(syntheticFetched, 0)
  assert.equal(equalResult.source, 'equal-endpoints')
  assert.deepEqual(equalResult.versions, ['0.3.0-rc.1'])
})

test('dsh-versions resolves closed intervals with prereleases, sorting, deduplication, and equal injected endpoints', async () => {
  const injected = [
    '0.3.0',
    '0.3.0-rc.1',
    '0.2.2-rc.1',
    '0.2.2-rc.10',
    '0.2.2-rc.2',
    '0.2.2',
    '0.2.3-alpha.1',
    '0.2.2-rc.2',
    '0.2.1-rc.5',
    '0.3.0-alpha.1',
  ]
  const spanned = await resolveDshVersionRange({
    manifest: {
      engines: { dsh: '>=0.2.2-rc.1' },
      devDependencies: { '@deepseek-ai/dsh-agent': '0.3.0-rc.1' },
    },
    published: injected,
  })
  assert.equal(spanned.source, 'injected')
  assert.deepEqual(spanned.versions, [
    '0.2.2-rc.1',
    '0.2.2-rc.2',
    '0.2.2-rc.10',
    '0.2.2',
    '0.2.3-alpha.1',
    '0.3.0-alpha.1',
    '0.3.0-rc.1',
  ])

  const equalInjected = await resolveDshVersionRange({
    manifest: {
      engines: { dsh: '>=0.3.0-rc.1' },
      devDependencies: { '@deepseek-ai/dsh-agent': '0.3.0-rc.1' },
    },
    published: ['0.3.0-rc.1', '0.3.0-rc.1', '0.3.0'],
  })
  assert.equal(equalInjected.source, 'injected')
  assert.deepEqual(equalInjected.versions, ['0.3.0-rc.1'])

  let fetchCount = 0
  const viaFetch = await resolveDshVersionRange({
    min: '0.2.2',
    target: '0.3.0-rc.1',
    fetchPublished: async () => {
      fetchCount++
      return ['0.2.2', '0.3.0-alpha.1', '0.3.0-rc.1']
    },
  })
  assert.equal(fetchCount, 1)
  assert.equal(viaFetch.source, 'registry')
  assert.deepEqual(viaFetch.versions, ['0.2.2', '0.3.0-alpha.1', '0.3.0-rc.1'])
})

test('dsh-versions supports only >=<exact-semver> for engines.dsh and preserves SemVer precedence', () => {
  assert.equal(readMinimumDshVersion({ engines: { dsh: '>=0.2.2-rc.1' } }).min, '0.2.2-rc.1')
  assert.equal(readMinimumDshVersion({ engines: { dsh: '>= 0.3.0-rc.1' } }).min, '0.3.0-rc.1')
  assert.equal(compareSemver('0.2.2-rc.2', '0.2.2-rc.10'), -1)
  assert.equal(compareSemver('0.3.0-rc.1', '0.3.0'), -1)
  assert.equal(ciIsOlderRelease('0.3.0-rc.1', '0.3.0'), true)
  assert.ok(ciReleaseVersion('0.3.0-rc.1'))

  for (const invalidRange of [
    '^0.3.0-rc.1',
    '~0.3.0-rc.1',
    '0.3.0-rc.1',
    '>0.3.0-rc.1',
    '<0.4.0',
    '>=0.2.2-rc.1 <0.4.0',
    '>=0.3.0 || >=0.4.0',
    'workspace:*',
    '*',
  ]) {
    assert.throws(() => readMinimumDshVersion({ engines: { dsh: invalidRange } }), /Unsupported engines\.dsh range/)
  }

  for (const invalidSemver of ['>=0.3', '>=0.3.0-rc.01', '>=v0.3.0', '>=0.3.0+build.1']) {
    assert.throws(() => readMinimumDshVersion({ engines: { dsh: invalidSemver } }), /release SemVer/)
  }
})

test('dsh-versions rejects missing endpoints, inverted intervals, fictitious endpoints, query failures, and missing intermediate versions', async () => {
  assert.throws(() => readMinimumDshVersion({}), /Missing engines\.dsh/)
  assert.throws(() => readMinimumDshVersion({ engines: { dsh: '   ' } }), /Missing engines\.dsh/)

  assert.throws(() => readTargetDshVersion({ devDependencies: {} }), /Missing @deepseek-ai\/dsh\*/)
  assert.throws(() => readTargetDshVersion({
    devDependencies: { '@deepseek-ai/dsh-agent': '0.3.0-rc.1', '@deepseek-ai/dsh-llm': '0.2.2' },
  }), /one exact version/)
  assert.throws(() => readTargetDshVersion({ devDependencies: { '@deepseek-ai/dsh-agent': '^0.3.0-rc.1' } }), /release SemVer/)

  assert.throws(() => readDshEndpoints({
    engines: { dsh: '>=0.4.0' },
    devDependencies: { '@deepseek-ai/dsh-agent': '0.3.0-rc.1' },
  }), /exceeds target/)

  await assert.rejects(() => resolveDshVersionRange({
    min: '0.2.2-rc.1',
    target: '0.3.0-rc.1',
    published: ['0.2.2', '0.3.0-rc.1'],
  }), /Missing lower endpoint 0\.2\.2-rc\.1/)
  await assert.rejects(() => resolveDshVersionRange({
    min: '0.2.2-rc.1',
    target: '0.3.0-rc.1',
    published: ['0.2.2-rc.1', '0.2.2'],
  }), /Missing target endpoint 0\.3\.0-rc\.1/)

  const published = ['0.2.2-rc.1', '0.2.2-rc.2', '0.2.2', '0.3.0-rc.1']
  const valid = await validateVersionInventory({
    min: '0.2.2-rc.1',
    target: '0.3.0-rc.1',
    published,
    versions: published,
  })
  assert.deepEqual(valid.versions, published)

  let authoritativeCalls = 0
  await assert.rejects(() => validateVersionInventory({
    min: '0.3.0-rc.1',
    target: '0.3.0-rc.3',
    versions: ['0.3.0-rc.1', '0.3.0-rc.3'],
    fetchPublished: async () => {
      authoritativeCalls++
      return ['0.3.0-rc.1', '0.3.0-rc.2']
    },
  }), /Missing target endpoint 0\.3\.0-rc\.3/)
  assert.equal(authoritativeCalls, 1)

  await assert.rejects(() => validateVersionInventory({
    min: '0.3.0-rc.1',
    target: '0.3.0-rc.3',
    versions: ['0.3.0-rc.1', '0.3.0-rc.3'],
    fetchPublished: async () => ['0.3.0-rc.1', '0.3.0-rc.2', '0.3.0-rc.3'],
  }), /Missing intermediate versions.*0\.3\.0-rc\.2/)

  await assert.rejects(() => validateVersionInventory({
    min: '0.3.0-rc.1',
    target: '0.3.0-rc.3',
    versions: ['0.3.0-rc.1', '0.3.0-rc.3'],
    fetchPublished: async () => {
      throw new Error('registry query failed')
    },
  }), /registry query failed/)

  const validViaFetch = await validateVersionInventory({
    min: '0.3.0-rc.1',
    target: '0.3.0-rc.3',
    versions: ['0.3.0-rc.1', '0.3.0-rc.2', '0.3.0-rc.3'],
    fetchPublished: async () => ['0.3.0-rc.1', '0.3.0-rc.2', '0.3.0-rc.3'],
  })
  assert.deepEqual(validViaFetch.versions, ['0.3.0-rc.1', '0.3.0-rc.2', '0.3.0-rc.3'])

  await assert.rejects(() => validateVersionInventory({
    min: '0.2.2-rc.1',
    target: '0.3.0-rc.1',
    published,
    versions: ['0.2.2-rc.1', '0.3.0-rc.1'],
  }), /Missing intermediate versions.*0\.2\.2-rc\.2, 0\.2\.2/)

  await assert.rejects(() => validateVersionInventory({
    min: '0.2.2-rc.1',
    target: '0.3.0-rc.1',
    published,
    versions: ['0.2.2-rc.2', '0.2.2', '0.3.0-rc.1'],
  }), /Missing lower endpoint 0\.2\.2-rc\.1/)

  await assert.rejects(() => validateVersionInventory({
    min: '0.2.2-rc.1',
    target: '0.3.0-rc.1',
    published,
    versions: ['0.2.2-rc.1', '0.2.2', '0.2.2-rc.2', '0.3.0-rc.1'],
  }), /not sorted/)

  await assert.rejects(() => validateVersionInventory({
    min: '0.2.2-rc.1',
    target: '0.3.0-rc.1',
    published,
    versions: ['0.2.2-rc.1', '0.2.2-rc.1', '0.2.2-rc.2', '0.2.2', '0.3.0-rc.1'],
  }), /Duplicate versions/)

  await assert.rejects(() => validateVersionInventory({
    min: '0.2.2-rc.1',
    target: '0.3.0-rc.1',
    published,
    versions: ['0.2.1', '0.2.2-rc.1', '0.2.2-rc.2', '0.2.2', '0.3.0-rc.1'],
  }), /Out-of-range versions/)
})

test('dsh-versions and ci versions CLIs output pure JSON on stdout and reject unverified inventories', () => {
  const scratch = mkdtempSync(join(tmpdir(), 'cozy-versions-cli-'))
  try {
    const equalManifest = join(scratch, 'equal-package.json')
    writeFileSync(equalManifest, JSON.stringify({
      engines: { dsh: '>=0.3.0-rc.1' },
      devDependencies: { '@deepseek-ai/dsh-agent': '0.3.0-rc.1' },
    }))
    const okRun = spawnSync(process.execPath, ['scripts/dsh-versions.mjs', '--manifest', equalManifest], {
      cwd: root,
      encoding: 'utf8',
    })
    assert.equal(okRun.status, 0, okRun.stderr)
    const parsedEqual = JSON.parse(okRun.stdout)
    assert.deepEqual(parsedEqual.versions, ['0.3.0-rc.1'])
    assert.equal(parsedEqual.source, 'equal-endpoints')

    const binDir = createStubPnpmBin(scratch, ['0.3.0-rc.1', '0.3.0-rc.2'])
    const pathKey = Object.keys(process.env).find((key) => key.toLowerCase() === 'path') ?? 'PATH'
    const stubEnv: NodeJS.ProcessEnv = {
      ...process.env,
      [pathKey]: `${binDir}${delimiter}${process.env[pathKey] ?? ''}`,
      npm_config_registry: 'https://custom-mirror.invalid/',
      NPM_CONFIG_REGISTRY: 'https://custom-mirror.invalid/',
      PNPM_CONFIG_REGISTRY: 'https://custom-mirror.invalid/',
      'npm_config_@deepseek-ai:registry': 'https://custom-mirror.invalid/',
    }

    const directQuery = spawnSync(process.execPath, [
      'scripts/dsh-versions.mjs',
      '--min', '0.3.0-rc.1',
      '--target', '0.3.0-rc.2',
    ], { cwd: root, env: stubEnv, encoding: 'utf8' })
    assert.equal(directQuery.status, 0, directQuery.stderr)
    assert.equal(directQuery.stdout.trimStart().startsWith('{'), true, `stdout polluted: ${directQuery.stdout}`)
    const parsedDirect = JSON.parse(directQuery.stdout)
    assert.equal(parsedDirect.source, 'registry')
    assert.deepEqual(parsedDirect.versions, ['0.3.0-rc.1', '0.3.0-rc.2'])

    const ciQuery = spawnSync(process.execPath, [
      'scripts/ci.mjs',
      'versions',
      '--min', '0.3.0-rc.1',
      '--target', '0.3.0-rc.2',
    ], { cwd: root, env: stubEnv, encoding: 'utf8' })
    assert.equal(ciQuery.status, 0, ciQuery.stderr)
    assert.equal(ciQuery.stdout.trimStart().startsWith('{'), true, `ci stdout polluted: ${ciQuery.stdout}`)
    assert.deepEqual(JSON.parse(ciQuery.stdout).versions, ['0.3.0-rc.1', '0.3.0-rc.2'])

    const failFictitious = spawnSync(process.execPath, [
      'scripts/dsh-versions.mjs',
      '--min', '0.3.0-rc.1',
      '--target', '0.3.0-rc.3',
      '--verify', '["0.3.0-rc.1","0.3.0-rc.3"]',
    ], { cwd: root, env: stubEnv, encoding: 'utf8' })
    assert.notEqual(failFictitious.status, 0)
    assert.equal(failFictitious.stdout, '')
    assert.match(failFictitious.stderr, /Missing target endpoint 0\.3\.0-rc\.3/)

    const spannedManifest = join(scratch, 'spanned-package.json')
    writeFileSync(spannedManifest, JSON.stringify({
      engines: { dsh: '>=0.2.2-rc.1' },
      devDependencies: { '@deepseek-ai/dsh-agent': '0.3.0-rc.1' },
    }))
    const failVerify = spawnSync(process.execPath, [
      'scripts/dsh-versions.mjs',
      '--manifest', spannedManifest,
      '--published', '["0.2.2-rc.1","0.2.2","0.3.0-rc.1"]',
      '--verify', '["0.2.2-rc.1","0.3.0-rc.1"]',
    ], { cwd: root, encoding: 'utf8' })
    assert.notEqual(failVerify.status, 0)
    assert.match(failVerify.stderr, /Missing intermediate versions.*0\.2\.2/)

    const failCiPublished = spawnSync(process.execPath, [
      'scripts/ci.mjs',
      'versions',
      '--min', '0.3.0-rc.1',
      '--target', '0.3.0-rc.2',
      '--published', '["0.3.0-rc.1","0.3.0-rc.2"]',
    ], { cwd: root, env: stubEnv, encoding: 'utf8' })
    assert.notEqual(failCiPublished.status, 0)
    assert.match(failCiPublished.stderr, /does not accept --published/)
  } finally {
    rmSync(scratch, { recursive: true, force: true, maxRetries: 3 })
  }
})

test('test runner runs single build before parallel isolated branches and cleans scratch on pass', async () => {
  const scratchParent = mkdtempSync(join(tmpdir(), 'cozy-runner-pass-'))
  try {
    const traceFile = join(scratchParent, 'trace.jsonl')
    const helperScript = join(scratchParent, 'step.mjs')
    writeFileSync(helperScript, [
      "import { appendFileSync, writeFileSync } from 'node:fs'",
      "import { tmpdir } from 'node:os'",
      "import { join } from 'node:path'",
      'const [name, delayMs, exitCode] = process.argv.slice(2)',
      'const started = Date.now()',
      "writeFileSync(join(process.env.DSH_HOME, `${name}.marker`), 'ok')",
      "writeFileSync(join(tmpdir(), `${name}.tmp`), 'ok')",
      'await new Promise(resolve => setTimeout(resolve, Number(delayMs)))',
      'appendFileSync(process.env.TRACE_FILE, JSON.stringify({',
      '  name, started, ended: Date.now(), dshHome: process.env.DSH_HOME, tmp: tmpdir(),',
      '}) + "\\n")',
      'process.exitCode = Number(exitCode)',
    ].join('\n'))

    const summary = await runTestSuite({
      cwd: root,
      tempRoot: scratchParent,
      quiet: true,
      env: { ...process.env, TRACE_FILE: traceFile },
      build: { name: 'build', command: process.execPath, args: [helperScript, 'build', '20', '0'] },
      branches: [
        { name: 'typecheck', command: process.execPath, args: [helperScript, 'typecheck', '60', '0'] },
        { name: 'node', command: process.execPath, args: [helperScript, 'node', '60', '0'] },
        { name: 'vitest', command: process.execPath, args: [helperScript, 'vitest', '60', '0'] },
      ],
    })

    assert.equal(summary.ok, true)
    assert.equal(summary.build.status, 'passed')
    assert.deepEqual(summary.branches.map((b) => [b.name, b.status]), [
      ['typecheck', 'passed'],
      ['node', 'passed'],
      ['vitest', 'passed'],
    ])
    assert.equal(existsSync(summary.scratch), false, 'scratch directory must be removed after pass')

    const events = readFileSync(traceFile, 'utf8').trim().split(/\r?\n/).map((line) => JSON.parse(line))
    const buildEvent = events.find((e) => e.name === 'build')
    assert.ok(buildEvent)
    const branchEvents = events.filter((e) => e.name !== 'build')
    assert.equal(branchEvents.length, 3)
    for (const entry of branchEvents) {
      assert.ok(entry.started >= buildEvent.ended - 5, `${entry.name} started before build finished`)
    }
    assert.equal(new Set(events.map((e) => e.dshHome)).size, 4, 'each step must get its own DSH_HOME')
    assert.equal(new Set(events.map((e) => e.tmp)).size, 4, 'each step must get its own temp directory')
  } finally {
    rmSync(scratchParent, { recursive: true, force: true, maxRetries: 3 })
  }
})

test('test runner waits for all branches on command or temp-dir failures, surfaces error, and cleans scratch', async () => {
  const scratchParent = mkdtempSync(join(tmpdir(), 'cozy-runner-fail-'))
  try {
    const markerFile = join(scratchParent, 'slow-finished.txt')
    const helperScript = join(scratchParent, 'branch.mjs')
    writeFileSync(helperScript, [
      "import { writeFileSync } from 'node:fs'",
      'const [mode, delayMs, exitCode] = process.argv.slice(2)',
      'await new Promise(resolve => setTimeout(resolve, Number(delayMs)))',
      "if (mode === 'mark') writeFileSync(process.env.MARKER_FILE, 'done')",
      'if (Number(exitCode) !== 0) console.error(`simulated failure ${mode}`)',
      'process.exitCode = Number(exitCode)',
    ].join('\n'))

    let caught: unknown
    try {
      await runTestSuite({
        cwd: root,
        tempRoot: scratchParent,
        quiet: true,
        env: { ...process.env, MARKER_FILE: markerFile },
        build: { name: 'build', command: process.execPath, args: [helperScript, 'build', '0', '0'] },
        branches: [
          { name: 'typecheck', command: process.execPath, args: [helperScript, 'fast-fail', '10', '2'] },
          { name: 'node', command: process.execPath, args: [helperScript, 'mark', '180', '0'] },
          { name: 'vitest', command: process.execPath, args: [helperScript, 'vitest-fail', '30', '3'] },
        ],
      })
    } catch (error) {
      caught = error
    }

    if (!(caught instanceof TestSuiteError)) assert.fail('Expected TestSuiteError on branch failure')
    assert.equal(existsSync(markerFile), true, 'slow branch must finish before suite rejects')
    assert.equal(existsSync(caught.summary.scratch), false, 'scratch directory must be removed after failure')
    assert.equal(caught.summary.ok, false)
    assert.deepEqual(caught.summary.branches.map((b) => [b.name, b.status, b.code]), [
      ['typecheck', 'failed', 2],
      ['node', 'passed', 0],
      ['vitest', 'failed', 3],
    ])

    const mkdirMarkerFile = join(scratchParent, 'mkdir-slow-finished.txt')
    let mkdirCaught: unknown
    try {
      await runTestSuite({
        cwd: root,
        tempRoot: scratchParent,
        quiet: true,
        env: { ...process.env, MARKER_FILE: mkdirMarkerFile },
        mkdir: (targetPath, mkdirOptions) => {
          if (targetPath.includes('0-typecheck')) {
            throw new Error('EACCES: cannot create branch temp dir')
          }
          return mkdirSync(targetPath, mkdirOptions)
        },
        build: { name: 'build', command: process.execPath, args: [helperScript, 'build', '0', '0'] },
        branches: [
          { name: 'typecheck', command: process.execPath, args: [helperScript, 'unused', '0', '0'] },
          { name: 'node', command: process.execPath, args: [helperScript, 'mark', '180', '0'] },
          { name: 'vitest', command: process.execPath, args: [helperScript, 'ok', '20', '0'] },
        ],
      })
    } catch (error) {
      mkdirCaught = error
    }

    if (!(mkdirCaught instanceof TestSuiteError)) assert.fail('Expected TestSuiteError on branch mkdir failure')
    assert.equal(existsSync(mkdirMarkerFile), true, 'other parallel branches must run and finish when one branch temp dir fails')
    assert.equal(existsSync(mkdirCaught.summary.scratch), false, 'scratch directory must be removed after mkdir failure')
    assert.match(mkdirCaught.message, /EACCES: cannot create branch temp dir/)
    assert.deepEqual(mkdirCaught.summary.branches.map((b) => [b.name, b.status]), [
      ['typecheck', 'failed'],
      ['node', 'passed'],
      ['vitest', 'passed'],
    ])
    assert.equal(mkdirCaught.summary.branches[0].error, 'EACCES: cannot create branch temp dir')

    let buildMkdirCaught: unknown
    try {
      await runTestSuite({
        cwd: root,
        tempRoot: scratchParent,
        quiet: true,
        mkdir: (targetPath, mkdirOptions) => {
          if (targetPath.includes('build')) throw new Error('ENOSPC: build temp dir failed')
          return mkdirSync(targetPath, mkdirOptions)
        },
        build: { name: 'build', command: process.execPath, args: [helperScript, 'build', '0', '0'] },
        branches: [
          { name: 'typecheck', command: process.execPath, args: [helperScript, 'skip', '0', '0'] },
        ],
      })
    } catch (error) {
      buildMkdirCaught = error
    }
    if (!(buildMkdirCaught instanceof TestSuiteError)) assert.fail('Expected TestSuiteError on build mkdir failure')
    assert.equal(buildMkdirCaught.summary.build.status, 'failed')
    assert.equal(buildMkdirCaught.summary.build.error, 'ENOSPC: build temp dir failed')
    assert.match(buildMkdirCaught.message, /ENOSPC: build temp dir failed/)
    assert.equal(buildMkdirCaught.summary.branches[0].status, 'skipped')
    assert.equal(existsSync(buildMkdirCaught.summary.scratch), false)

    let buildCaught: unknown
    try {
      await runTestSuite({
        cwd: root,
        tempRoot: scratchParent,
        quiet: true,
        build: { name: 'build', command: process.execPath, args: [helperScript, 'build-fail', '10', '4'] },
        branches: [
          { name: 'typecheck', command: process.execPath, args: [helperScript, 'skip', '0', '0'] },
        ],
      })
    } catch (error) {
      buildCaught = error
    }
    if (!(buildCaught instanceof TestSuiteError)) assert.fail('Expected TestSuiteError on build failure')
    assert.equal(buildCaught.summary.build.status, 'failed')
    assert.equal(buildCaught.summary.branches[0].status, 'skipped')
    assert.equal(existsSync(buildCaught.summary.scratch), false)

    const cliFail = spawnSync(process.execPath, ['scripts/test.mjs', '--unexpected-arg'], { cwd: root, encoding: 'utf8' })
    assert.notEqual(cliFail.status, 0)
  } finally {
    rmSync(scratchParent, { recursive: true, force: true, maxRetries: 3 })
  }
})

test('package scripts and ci.mjs preserve standalone guarantees and exports without recursion', () => {
  assert.equal(manifest.scripts.test, 'node scripts/test.mjs')
  assert.equal(manifest.scripts.typecheck, 'pnpm run build && tsc --noEmit')
  assert.equal(manifest.scripts.prepack, 'pnpm run build')
  assert.equal(manifest.scripts['test:web'], 'node scripts/web.mjs')
  assert.equal(typeof ciAssertIdentity, 'function')
  assert.equal(typeof ciAssertCandidateRun, 'function')
  assert.equal(typeof ciPublishVerified, 'function')
  assert.equal(typeof ciVerifyCandidate, 'function')
  const ciSource = readFileSync(join(root, 'scripts', 'ci.mjs'), 'utf8')
  const testSource = readFileSync(join(root, 'scripts', 'test.mjs'), 'utf8')
  assert.equal(/\bpnpm['",\s]+test\b/.test(ciSource), false, 'ci.mjs must not recurse into pnpm test')
  assert.equal(/ci\.mjs/.test(testSource), false, 'test.mjs must not recurse into ci.mjs')
})

test('runTestSuite default plan packs once into scratch and shares tgz and CLI cache across parallel branches', async () => {
  const scratchParent = mkdtempSync(join(tmpdir(), 'cozy-runner-default-'))
  const cacheDir = join(scratchParent, 'shared-dsh-cache')
  const equalRoot = join(scratchParent, 'equal-fixture')
  mkdirSync(cacheDir, { recursive: true })
  mkdirSync(join(equalRoot, 'tests'), { recursive: true })
  writeFileSync(join(equalRoot, 'tests', 'equal.test.ts'), '')
  writeFileSync(join(equalRoot, 'package.json'), JSON.stringify({
    name: manifest.name,
    version: manifest.version,
    engines: { dsh: '>=0.3.0-rc.1' },
    devDependencies: { '@deepseek-ai/dsh-agent': '0.3.0-rc.1' },
  }))
  try {
    const makeCommandRecorder = (events: Array<{ name: string; command: string; args: string[]; started: number; ended: number; dshHome: string; tmp: string; cache: string }>) => {
      let packExistsAtBuild = false
      return {
        getPackExistsAtBuild: () => packExistsAtBuild,
        runCommand: async (name: string, command: string, args: readonly string[], options: { env: Record<string, string | undefined> }) => {
          const started = Date.now()
          if (name === 'build') {
            const outFlag = args.indexOf('--out')
            assert.notEqual(outFlag, -1)
            const tgzPath = args[outFlag + 1]
            packExistsAtBuild = existsSync(join(tgzPath, '..'))
            writeFileSync(tgzPath, 'stub-tarball')
          }
          await new Promise((resolveWait) => setTimeout(resolveWait, 15))
          events.push({
            name,
            command,
            args: [...args],
            started,
            ended: Date.now(),
            dshHome: options.env.DSH_HOME ?? '',
            tmp: options.env.TMPDIR ?? '',
            cache: options.env.COZY_DSH_CACHE_DIR ?? '',
          })
          return { code: 0, lines: [] }
        },
      }
    }

    // Fixed equal-endpoint (B=T) single-package/single-native regression on isolated fixture
    const equalEvents: Array<{ name: string; command: string; args: string[]; started: number; ended: number; dshHome: string; tmp: string; cache: string }> = []
    const equalRecorder = makeCommandRecorder(equalEvents)
    const summary = await runTestSuite({
      cwd: equalRoot,
      tempRoot: scratchParent,
      quiet: true,
      env: { ...process.env, COZY_DSH_CACHE_DIR: cacheDir },
      runCommand: equalRecorder.runCommand,
    })

    assert.equal(summary.ok, true)
    assert.equal(equalRecorder.getPackExistsAtBuild(), true)
    assert.deepEqual(summary.branches.map((b) => b.name), ['typecheck', 'node', 'vitest', 'native', 'web'])
    const buildEvent = equalEvents.find((e) => e.name === 'build')
    assert.ok(buildEvent)
    assert.equal(buildEvent.command, 'pnpm')
    assert.equal(buildEvent.args[0], 'pack')
    const outArg = buildEvent.args[buildEvent.args.indexOf('--out') + 1]
    assert.ok(outArg.startsWith(summary.scratch), 'scratch archive must never overwrite dist/')
    assert.equal(existsSync(summary.scratch), false, 'scratch directory must be cleaned after default run')

    const nativeEvent = equalEvents.find((e) => e.name === 'native')
    const webEvent = equalEvents.find((e) => e.name === 'web')
    assert.ok(nativeEvent && webEvent)
    assert.deepEqual(nativeEvent.args, ['scripts/native.mjs', '--tgz', outArg])
    assert.deepEqual(webEvent.args, ['scripts/web.mjs', '--tgz', outArg])
    for (const event of equalEvents.filter((e) => e.name !== 'build')) {
      assert.ok(event.started >= buildEvent.ended - 5)
    }
    assert.equal(new Set(equalEvents.map((e) => e.dshHome)).size, 6)
    assert.equal(new Set(equalEvents.map((e) => e.tmp)).size, 6)
    assert.deepEqual(Array.from(new Set(equalEvents.map((e) => e.cache))), [cacheDir])

    // Dynamic real-manifest plan follows [B, T] (1 native when B=T, versioned native lane when B<T)
    const realResolved = await resolveDshVersionRange({ cwd: root, env: process.env })
    const realEvents: Array<{ name: string; command: string; args: string[]; started: number; ended: number; dshHome: string; tmp: string; cache: string }> = []
    const realRecorder = makeCommandRecorder(realEvents)
    const realSummary = await runTestSuite({
      cwd: root,
      tempRoot: scratchParent,
      quiet: true,
      env: { ...process.env, COZY_DSH_CACHE_DIR: cacheDir },
      runCommand: realRecorder.runCommand,
    })
    assert.equal(realSummary.ok, true)
    const expectedNativeBranches = realResolved.versions.length === 1
      ? ['native']
      : realResolved.versions.map((v) => `native (${v})`)
    assert.deepEqual(realSummary.branches.map((b) => b.name), ['typecheck', 'node', 'vitest', ...expectedNativeBranches, 'web'])
    const realBuild = realEvents.find((e) => e.name === 'build')!
    const realOut = realBuild.args[realBuild.args.indexOf('--out') + 1]
    const realWeb = realEvents.find((e) => e.name === 'web')!
    assert.deepEqual(
      realWeb.args,
      realResolved.versions.length === 1
        ? ['scripts/web.mjs', '--tgz', realOut]
        : ['scripts/web.mjs', '--tgz', realOut, '--version', realResolved.target],
    )
    assert.equal(new Set(realEvents.map((e) => e.dshHome)).size, 1 + realSummary.branches.length)
    assert.equal(new Set(realEvents.map((e) => e.tmp)).size, 1 + realSummary.branches.length)

    const ciOnlyEvents: string[] = []
    const ciSummary = await runTestSuite({
      cwd: root,
      tempRoot: scratchParent,
      quiet: true,
      includeNative: false,
      includeWeb: false,
      runCommand: async (name, command, args) => {
        ciOnlyEvents.push(`${name}:${command} ${args.join(' ')}`)
        return { code: 0, lines: [] }
      },
    })
    assert.deepEqual(ciSummary.branches.map((b) => b.name), ['typecheck', 'node', 'vitest'])
    assert.match(ciOnlyEvents[0], /^build:pnpm run build$/)
  } finally {
    rmSync(scratchParent, { recursive: true, force: true, maxRetries: 3 })
  }
})

test('assertCandidateRun, ci report, and verifyCandidate enforce dynamic matrix gate and package identity', async () => {
  const repository = 'Error0Function/dsh-cozy-preset'
  const commit = 'a'.repeat(40)
  const tag = '0.2.0'
  const runInfo = {
    path: '.github/workflows/ci.yml',
    event: 'push',
    status: 'completed',
    conclusion: 'success',
    head_sha: commit,
    head_repository: { full_name: repository },
    head_branch: tag,
  }
  const makeJobsForPlan = (versions: string[], { includeSummary = true, summaryPending = false } = {}) => {
    const plan = ciPlanDshMatrix({ min: versions[0], target: versions.at(-1)!, versions })
    const expected = ciExpectedCiJobs(plan, { baseline: true })
    return expected
      .filter((spec) => includeSummary || !spec.isSummary)
      .map((spec, index) => ({
        id: index + 1,
        name: spec.name,
        status: spec.isSummary && summaryPending ? 'in_progress' : 'completed',
        conclusion: spec.isSummary && summaryPending ? null : 'success',
        labels: [spec.runner],
      }))
  }

  // N=1 (equal endpoints) and N=4 (with prerelease + intermediates) matrix sizing & deduplication
  const singlePlan = ciPlanDshMatrix({ min: '0.3.0-rc.1', target: '0.3.0-rc.1', versions: ['0.3.0-rc.1'] })
  assert.equal(singlePlan.native.length, 6)
  assert.equal(singlePlan.web.length, 1)

  const twoVersions = ['0.3.0-rc.1', '0.3.0-rc.2']
  const twoPlan = ciPlanDshMatrix({ min: '0.3.0-rc.1', target: '0.3.0-rc.2', versions: twoVersions })
  assert.equal(twoPlan.native.length, 12)
  assert.equal(twoPlan.web.length, 2)
  assert.equal(ciExpectedCiJobs(twoPlan, { baseline: true }).length, 21)

  const multiVersions = ['0.2.2-rc.1', '0.2.2', '0.3.0-rc.1', '0.3.0']
  const multiPlan = ciPlanDshMatrix({ min: '0.2.2-rc.1', target: '0.3.0', versions: multiVersions })
  assert.equal(multiPlan.native.length, 12 + 2 * (multiVersions.length - 2))
  assert.equal(multiPlan.web.length, multiVersions.length)
  assert.equal(
    new Set(multiPlan.native.map((item) => `${item.version}::${item.runner}`)).size,
    multiPlan.native.length,
    'native matrix entries must never duplicate (version, runner)',
  )
  assert.deepEqual(
    multiPlan.native.filter((item) => item.version === '0.2.2').map((item) => item.runner),
    ['ubuntu-26.04', 'windows-2025'],
  )

  // Exceeding GitHub Actions matrix capacity must fail loudly without silent truncation
  const overCapVersions = Array.from({ length: 125 }, (_, i) => `0.3.${i}`)
  assert.throws(
    () => ciPlanDshMatrix({ min: overCapVersions[0], target: overCapVersions.at(-1)!, versions: overCapVersions }),
    new RegExp(`exceeding platform capacity \\(${MAX_MATRIX_JOBS}\\).*refusing to silently truncate`),
  )

  // Single-version and multi-version assertCandidateRun gates
  assert.doesNotThrow(() => ciAssertCandidateRun(
    runInfo,
    makeJobsForPlan(['0.3.0-rc.1']),
    { repository, commit, tag, minDsh: '0.3.0-rc.1', targetDsh: '0.3.0-rc.1', versions: ['0.3.0-rc.1'], baseline: true },
  ))
  assert.doesNotThrow(() => ciAssertCandidateRun(
    runInfo,
    makeJobsForPlan(multiVersions),
    { repository, commit, tag, minDsh: '0.2.2-rc.1', targetDsh: '0.3.0', versions: multiVersions, baseline: true },
  ))

  const baselineJobName = 'Minimum DSH archive probe (ubuntu-26.04, DSH 0.3.0-rc.1, Node 24.22.3)'
  const skippedBaselineJobs = makeJobsForPlan(['0.3.0-rc.1']).map((j) =>
    j.name === baselineJobName ? { ...j, conclusion: 'skipped' } : j,
  )
  assert.doesNotThrow(() => ciAssertCandidateRun(
    runInfo,
    skippedBaselineJobs,
    { repository, commit, tag, minDsh: '0.3.0-rc.1', targetDsh: '0.3.0-rc.1', versions: ['0.3.0-rc.1'], baseline: false },
  ))
  assert.throws(
    () => ciAssertCandidateRun(
      runInfo,
      skippedBaselineJobs,
      { repository, commit, tag, minDsh: '0.3.0-rc.1', targetDsh: '0.3.0-rc.1', versions: ['0.3.0-rc.1'], baseline: true },
    ),
    /Minimum DSH archive probe/,
  )

  // Negative cases for multi-version Web E2E, native matrix, duplicates, wrong runner, wrong version, and summary state
  const middleWebName = 'Web E2E (ubuntu-26.04, DSH 0.2.2)'
  assert.throws(
    () => ciAssertCandidateRun(
      runInfo,
      makeJobsForPlan(multiVersions).filter((j) => j.name !== middleWebName),
      { repository, commit, tag, minDsh: '0.2.2-rc.1', targetDsh: '0.3.0', versions: multiVersions, baseline: true },
    ),
    /Web E2E \(ubuntu-26\.04, DSH 0\.2\.2\)/,
  )
  for (const badConclusion of ['skipped', 'cancelled', 'failure']) {
    const badJobs = makeJobsForPlan(multiVersions).map((j) => j.name === middleWebName ? { ...j, conclusion: badConclusion } : j)
    assert.throws(
      () => ciAssertCandidateRun(
        runInfo,
        badJobs,
        { repository, commit, tag, minDsh: '0.2.2-rc.1', targetDsh: '0.3.0', versions: multiVersions, baseline: true },
      ),
      /Web E2E \(ubuntu-26\.04, DSH 0\.2\.2\)|did not succeed/,
    )
  }
  assert.throws(
    () => ciAssertCandidateRun(
      runInfo,
      [...makeJobsForPlan(multiVersions), { id: 999, name: middleWebName, status: 'completed', conclusion: 'success', labels: ['ubuntu-26.04'] }],
      { repository, commit, tag, minDsh: '0.2.2-rc.1', targetDsh: '0.3.0', versions: multiVersions, baseline: true },
    ),
    /Duplicate CI job Web E2E \(ubuntu-26\.04, DSH 0\.2\.2\)/,
  )
  assert.throws(
    () => ciAssertCandidateRun(
      runInfo,
      makeJobsForPlan(multiVersions).map((j) => j.name === middleWebName ? { ...j, labels: ['windows-2025'] } : j),
      { repository, commit, tag, minDsh: '0.2.2-rc.1', targetDsh: '0.3.0', versions: multiVersions, baseline: true },
    ),
    /wrong runner/,
  )
  assert.throws(
    () => ciAssertCandidateRun(
      runInfo,
      [...makeJobsForPlan(multiVersions), { id: 998, name: 'Archive probe (ubuntu-26.04, DSH 0.2.1)', status: 'completed', conclusion: 'success', labels: ['ubuntu-26.04'] }],
      { repository, commit, tag, minDsh: '0.2.2-rc.1', targetDsh: '0.3.0', versions: multiVersions, baseline: true },
    ),
    /Unexpected or mismatched CI job/,
  )
  assert.throws(
    () => ciAssertCandidateRun(
      runInfo,
      makeJobsForPlan(['0.3.0-rc.1'], { summaryPending: true }),
      { repository, commit, tag, minDsh: '0.3.0-rc.1', targetDsh: '0.3.0-rc.1', versions: ['0.3.0-rc.1'], baseline: true, allowPendingSummary: false },
    ),
    /Required checks/,
  )
  assert.doesNotThrow(() => ciAssertCandidateRun(
    { ...runInfo, status: 'in_progress', conclusion: null, event: 'pull_request', head_branch: 'feature', repository: { full_name: repository }, head_repository: { full_name: 'fork/dsh-cozy-preset' } },
    makeJobsForPlan(['0.3.0-rc.1'], { summaryPending: true }),
    { repository, commit, tag: null, minDsh: '0.3.0-rc.1', targetDsh: '0.3.0-rc.1', versions: ['0.3.0-rc.1'], baseline: true, allowPendingRun: true, allowPendingSummary: true },
  ))

  // ci.mjs report positive & negative checks: fixed equal-endpoint fixture + dynamic real-manifest gate
  const reportScratch = mkdtempSync(join(tmpdir(), 'cozy-report-3c-'))
  try {
    const equalManifest = {
      name: manifest.name,
      version: manifest.version,
      engines: { dsh: '>=0.3.0-rc.1' },
      devDependencies: { '@deepseek-ai/dsh-agent': '0.3.0-rc.1' },
    }
    const equalPlan = ciPlanDshMatrix({ min: '0.3.0-rc.1', target: '0.3.0-rc.1', versions: ['0.3.0-rc.1'] })
    const equalFixture = packTarFixture(join(reportScratch, 'equal'), equalManifest, {
      name: manifest.name,
      version: manifest.version,
      commit,
      tag: null,
      dsh: { min: '0.3.0-rc.1', target: '0.3.0-rc.1', range: '>=0.3.0-rc.1', source: 'equal-endpoints', versions: ['0.3.0-rc.1'] },
      matrix: { nativeCount: equalPlan.native.length, webCount: equalPlan.web.length },
    })

    const prHeadCommit = 'd'.repeat(40)
    const liveJobs = makeJobsForPlan(['0.3.0-rc.1'], { summaryPending: true })
    let jobsOverride = liveJobs
    const liveRun = {
      path: '.github/workflows/ci.yml',
      event: 'pull_request',
      status: 'in_progress',
      conclusion: null,
      head_sha: prHeadCommit,
      repository: { full_name: repository },
      head_repository: { full_name: 'fork/dsh-cozy-preset' },
    }
    const server = createServer((req, res) => {
      if (req.url === `/repos/${repository}/actions/runs/42`) {
        res.writeHead(200, { 'content-type': 'application/json' })
        res.end(JSON.stringify(liveRun))
        return
      }
      if (req.url?.startsWith(`/repos/${repository}/actions/runs/42/jobs`)) {
        res.writeHead(200, { 'content-type': 'application/json' })
        res.end(JSON.stringify({ total_count: jobsOverride.length, jobs: jobsOverride }))
        return
      }
      res.writeHead(404)
      res.end()
    })
    await new Promise<void>((resolveListen) => server.listen(0, '127.0.0.1', resolveListen))
    const addr = server.address() as { port: number }
    try {
      const apiBase = `http://127.0.0.1:${addr.port}`
      const summaryLines: string[] = []
      const baseReportEnv = {
        GITHUB_EVENT_NAME: liveRun.event,
        GITHUB_REF_TYPE: 'branch',
        GITHUB_REF_NAME: '1/merge',
        GH_TOKEN: 'stub-token',
        GITHUB_API_URL: apiBase,
        GITHUB_RUN_ID: '42',
        GITHUB_REPOSITORY: repository,
        GITHUB_SHA: commit,
        EXPECTED_RUN_HEAD_SHA: prHeadCommit,
        CANDIDATE: 'success',
        TESTS: 'success',
        SOURCE: 'success',
        CONSUMPTION: 'success',
        WEB: 'success',
        BASELINE: 'success',
        BASELINE_REQUIRED: 'true',
      }
      const reportOut = await ciReportRunChecks({
        env: baseReportEnv,
        manifestFile: equalManifest,
        archivePath: equalFixture.archivePath,
        digestPath: equalFixture.digestPath,
        identityPath: equalFixture.identityPath,
        writeSummary: (text) => summaryLines.push(text),
      })
      assert.equal(reportOut.checked.expected.length, liveJobs.length)
      assert.match(summaryLines.join('\n'), /Verified jobs \(14\)/)

      // Even when all needs.*.result == 'success', a missing matrix job must block reportRunChecks
      jobsOverride = liveJobs.filter((j) => !j.name.startsWith('Web E2E ('))
      await assert.rejects(
        () => ciReportRunChecks({
          env: baseReportEnv,
          manifestFile: equalManifest,
          archivePath: equalFixture.archivePath,
          digestPath: equalFixture.digestPath,
          identityPath: equalFixture.identityPath,
          writeSummary: () => {},
        }),
        /Missing required CI job Web E2E/,
      )
      jobsOverride = liveJobs

      // Dynamic real-manifest report check (offline for B=T, live pnpm/registry inventory for B<T)
      const realResolved = await resolveDshVersionRange({ manifest, env: process.env })
      const realPlan = ciPlanDshMatrix(realResolved)
      const realFixture = packTarFixture(join(reportScratch, 'real'), {
        name: manifest.name,
        version: manifest.version,
        engines: manifest.engines,
        devDependencies: manifest.devDependencies,
      }, {
        name: manifest.name,
        version: manifest.version,
        commit,
        tag: null,
        dsh: {
          min: realResolved.min,
          target: realResolved.target,
          range: realResolved.range,
          source: realResolved.source,
          versions: realResolved.versions,
        },
        matrix: { nativeCount: realPlan.native.length, webCount: realPlan.web.length },
      })
      const realLiveJobs = makeJobsForPlan(realResolved.versions, { summaryPending: true })
      jobsOverride = realLiveJobs
      const realReportOut = await ciReportRunChecks({
        env: baseReportEnv,
        manifestFile: manifest,
        archivePath: realFixture.archivePath,
        digestPath: realFixture.digestPath,
        identityPath: realFixture.identityPath,
        writeSummary: () => {},
      })
      assert.equal(realReportOut.checked.expected.length, realLiveJobs.length)
      assert.deepEqual(realReportOut.inventory.versions, realResolved.versions)
      jobsOverride = realLiveJobs.filter((j) => j.name !== `Web E2E (ubuntu-26.04, DSH ${realResolved.target})`)
      await assert.rejects(
        () => ciReportRunChecks({
          env: baseReportEnv,
          manifestFile: manifest,
          archivePath: realFixture.archivePath,
          digestPath: realFixture.digestPath,
          identityPath: realFixture.identityPath,
          writeSummary: () => {},
        }),
        /Missing required CI job Web E2E/,
      )
      jobsOverride = liveJobs

      await assert.rejects(
        () => ciReportRunChecks({
          env: {
            CANDIDATE: 'success',
            TESTS: 'success',
            SOURCE: 'success',
            CONSUMPTION: 'success',
            WEB: 'success',
            BASELINE: 'success',
            BASELINE_REQUIRED: 'true',
          },
          manifestFile: equalManifest,
          archivePath: equalFixture.archivePath,
          digestPath: equalFixture.digestPath,
          identityPath: equalFixture.identityPath,
          writeSummary: () => {},
        }),
        /Missing GitHub Actions context/,
      )

      for (const badWeb of ['', 'skipped', 'cancelled', 'failure']) {
        const badEnv: Record<string, string | undefined> = { ...baseReportEnv, WEB: badWeb }
        if (!badWeb) delete badEnv.WEB
        const summaries: string[] = []
        await assert.rejects(
          () => ciReportRunChecks({
            env: badEnv,
            manifestFile: equalManifest,
            archivePath: equalFixture.archivePath,
            digestPath: equalFixture.digestPath,
            identityPath: equalFixture.identityPath,
            writeSummary: (text) => summaries.push(text),
          }),
          /upstream job result did not succeed/,
        )
        assert.equal(summaries.length, 1, `reportRunChecks must write summary once even when WEB=${badWeb || 'missing'}`)
      }

      const failCliReport = spawnSync(process.execPath, ['scripts/ci.mjs', 'report'], {
        cwd: root,
        encoding: 'utf8',
        env: { CANDIDATE: 'success', TESTS: 'success', SOURCE: 'success', CONSUMPTION: 'success', WEB: 'success', BASELINE: 'success', BASELINE_REQUIRED: 'true' },
      })
      assert.notEqual(failCliReport.status, 0)
    } finally {
      await new Promise<void>((resolveClose) => server.close(() => resolveClose()))
    }
  } finally {
    rmSync(reportScratch, { recursive: true, force: true, maxRetries: 3 })
  }

  // verifyCandidate positive & negative package identity checks
  const scratch = mkdtempSync(join(tmpdir(), 'cozy-verify-candidate-'))
  try {
    const pkgDir = join(scratch, 'pkg', 'package')
    mkdirSync(pkgDir, { recursive: true })
    writeFileSync(join(pkgDir, 'package.json'), JSON.stringify({ name: manifest.name, version: manifest.version }))
    const archivePath = join(scratch, 'candidate.tgz')
    const tarRes = spawnSync('tar', ['-czf', archivePath, '-C', join(scratch, 'pkg'), 'package'], { encoding: 'utf8' })
    assert.equal(tarRes.status, 0, tarRes.stderr)
    const sha256 = hash('sha256', readFileSync(archivePath)).toUpperCase()
    const digestPath = join(scratch, 'SHA256')
    const identityPath = join(scratch, 'candidate.json')
    writeFileSync(digestPath, `${sha256}\n`)
    writeFileSync(identityPath, JSON.stringify({ name: manifest.name, version: manifest.version, commit, tag: null, sha256 }))

    const verified = await ciVerifyCandidate({ manifestFile: manifest, commit, archivePath, digestPath, identityPath })
    assert.equal(verified.sha256, sha256)

    await assert.rejects(
      () => ciVerifyCandidate({ manifestFile: manifest, commit: 'b'.repeat(40), archivePath, digestPath, identityPath }),
      /expected package and source commit/,
    )
    writeFileSync(digestPath, `${'0'.repeat(64)}\n`)
    await assert.rejects(
      () => ciVerifyCandidate({ manifestFile: manifest, commit, archivePath, digestPath, identityPath }),
      /recorded SHA-256/,
    )
    writeFileSync(digestPath, `${sha256}\n`)
    writeFileSync(join(pkgDir, 'package.json'), JSON.stringify({ name: 'other-plugin', version: manifest.version }))
    spawnSync('tar', ['-czf', archivePath, '-C', join(scratch, 'pkg'), 'package'], { encoding: 'utf8' })
    const tamperedSha = hash('sha256', readFileSync(archivePath)).toUpperCase()
    writeFileSync(digestPath, `${tamperedSha}\n`)
    writeFileSync(identityPath, JSON.stringify({ name: manifest.name, version: manifest.version, commit, tag: null, sha256: tamperedSha }))
    await assert.rejects(
      () => ciVerifyCandidate({ manifestFile: manifest, commit, archivePath, digestPath, identityPath }),
      /packed package\.json/,
    )
  } finally {
    rmSync(scratch, { recursive: true, force: true, maxRetries: 3 })
  }
})

test('native entry paths stay free of Playwright and missing browser or mismatched model route fails loudly', async () => {
  for (const rel of [
    'scripts/ci.mjs',
    'scripts/commands.mjs',
    'scripts/native.mjs',
    'scripts/test.mjs',
    'scripts/web.mjs',
    'tests/delegation-assertions.mjs',
    'tests/native/patch.mjs',
    'tests/native/model.mjs',
    'tests/native/probe.mjs',
  ]) {
    const src = readFileSync(join(root, rel), 'utf8')
    assert.equal(/^\s*import\s+[^'"]*['"]playwright['"]/m.test(src), false, `${rel} must not statically import playwright`)
  }
  const ciWorkflow = readFileSync(join(root, '.github', 'workflows', 'ci.yml'), 'utf8')
  const readmeEn = readFileSync(join(root, 'README.md'), 'utf8')
  const readmeZh = readFileSync(join(root, 'README.zh.md'), 'utf8')
  const webUiSrc = readFileSync(join(root, 'tests', 'web', 'ui.mjs'), 'utf8')
  assert.match(ciWorkflow, /name:\s*Archive probe \(\$\{\{ matrix\.target\.runner \}\}, DSH \$\{\{ matrix\.target\.version \}\}\)/)
  assert.match(ciWorkflow, /name:\s*Web E2E \(\$\{\{ matrix\.target\.runner \}\}, DSH \$\{\{ matrix\.target\.version \}\}\)/)
  assert.match(ciWorkflow, /name:\s*Minimum DSH archive probe \(ubuntu-26\.04, DSH \$\{\{ needs\.candidate\.outputs\.min_dsh \}\}, Node 24\.22\.3\)/)
  assert.match(ciWorkflow, /needs:\s*\[candidate,\s*tests,\s*source,\s*consume,\s*web,\s*baseline\]/)
  assert.match(ciWorkflow, /WEB:\s*\$\{\{\s*needs\.web\.result\s*\}\}/)
  assert.match(ciWorkflow, /EXPECTED_RUN_HEAD_SHA:/)
  assert.match(ciWorkflow, /actions:\s*read/)
  const stepTimeouts = [...ciWorkflow.matchAll(/timeout-minutes:\s*(\d+)/g)].map((m) => Number(m[1]))
  assert.ok(stepTimeouts.length > 0 && stepTimeouts.every((n) => n >= 1 && n <= 5), 'every CI step must cap timeout-minutes <= 5')
  assert.equal(/sudo\s+pnpm/.test(ciWorkflow), false, 'CI must not use sudo pnpm')
  assert.equal(/sudo\s+pnpm/.test(readmeEn), false, 'README.md must not use sudo pnpm')
  assert.equal(/sudo\s+pnpm/.test(readmeZh), false, 'README.zh.md must not use sudo pnpm')
  assert.match(ciWorkflow, /pnpm run test:web -- --install-browser/)
  assert.match(ciWorkflow, /pnpm exec playwright install-deps chromium/)
  assert.match(readmeEn, /pnpm run test:web -- --install-browser/)
  assert.match(readmeZh, /pnpm run test:web -- --install-browser/)
  assert.match(webUiSrc, /pnpm run test:web -- --install-browser/)

  // pnpm `run test:web -- --install-browser` forwards a leading `--` sentinel
  assert.equal(parseWebCliArgs(['--', '--install-browser']).installBrowser, true)
  assert.equal(parseWebCliArgs(['--install-browser']).installBrowser, true)
  assert.deepEqual(
    parseWebCliArgs(['--', '--tgz', 'candidate.tgz', '--version', '0.3.0-rc.1']),
    { tgz: 'candidate.tgz', version: '0.3.0-rc.1', installBrowser: false },
  )

  // Missing Playwright browser must fail loudly instead of skipping
  const scratch = mkdtempSync(join(tmpdir(), 'cozy-missing-browser-'))
  try {
    const emptyBrowsers = join(scratch, 'empty-browsers')
    mkdirSync(emptyBrowsers, { recursive: true })
    const missingBrowser = spawnSync(
      process.execPath,
      ['-e', "import('./tests/web/run.mjs').then(m => m.assertChromiumAvailable())"],
      { cwd: root, encoding: 'utf8', env: { ...process.env, PLAYWRIGHT_BROWSERS_PATH: emptyBrowsers } },
    )
    assert.notEqual(missingBrowser.status, 0)
    assert.match(missingBrowser.stderr, /Playwright Chromium executable was not found/)

    // Route-aware native adapter must fail on mismatched or unknown route instead of silently returning expected model
    const { createAdapter } = await import('./native/model.mjs')
    const adapter = createAdapter([], new Map(), {
      providers: {
        'cozy-native-probe': {
          displayName: 'Cozy test primary',
          models: {
            deterministic: {
              provider: 'cozy-native-probe',
              id: 'deterministic',
              name: 'Deterministic',
              reasoning: { efforts: [{ id: 'high', name: 'High' }], defaultEffort: 'high' },
            },
          },
        },
        'cozy-native-secondary': {
          displayName: 'Cozy test secondary',
          models: {
            'secondary-child': {
              provider: 'cozy-native-secondary',
              id: 'secondary-child',
              name: 'Secondary Child',
              reasoning: { efforts: [{ id: 'medium', name: 'Medium' }], defaultEffort: 'medium' },
            },
          },
        },
      },
      onTurn: () => ({ text: 'ok' }),
    })
    await assert.rejects(() => adapter.resolveModel('cozy-native-probe', 'secondary-child'), /Unknown fixture model/)
    await assert.rejects(() => adapter.prepareCall('wrong-provider', 'deterministic'), /Unknown fixture provider route/)
  } finally {
    rmSync(scratch, { recursive: true, force: true, maxRetries: 3 })
  }
})

test('assertCozyEnabledInConfigDump validates --dump-config YAML layers and enabled entry', async () => {
  const validDump = [
    '# == profile (yaml)',
    '- id: agent-preset-registry',
    '  config:',
    '    default: cozy-lead',
    '- id: dsh-cozy-preset',
    '  name: dsh-cozy-preset',
    '  disabled: false',
    '',
  ].join('\n')
  const ok = await assertCozyEnabledInConfigDump(validDump, { profile: 'web' })
  assert.equal(ok.disabled, false)
  assert.equal(ok.entryName, 'dsh-cozy-preset')
  assert.equal(ok.entryCount, 2)

  await assert.rejects(
    () => assertCozyEnabledInConfigDump('- id: dsh-cozy-preset\n', { profile: 'web' }),
    /expected # == sections/,
  )
  await assert.rejects(
    () => assertCozyEnabledInConfigDump('# == profile\n- id: agent-preset-registry\n', { profile: 'web' }),
    /missing dsh-cozy-preset/,
  )
  await assert.rejects(
    () => assertCozyEnabledInConfigDump('# == profile\n- id: dsh-cozy-preset\n  name: dsh-cozy-preset\n  disabled: true\n', { profile: 'web' }),
    /exported .* as disabled/,
  )
})

test('assertDelegationResult and assertWebDelegationTurn reject valid-but-wrong routes, missing child requests, and missing settlement', () => {
  const childSystem = 'type ToolOutputMap = {\n  send_message: string;\n  interrupt_agent: string;\n} & keyof ToolOutputMap'
  const validNative = {
    presetId: 'cozy-solo',
    toolName: 'subagent_fork',
    parentRoute: { provider: 'cozy-native-probe', model: 'deterministic', reasoningEffort: 'high' },
    expectedChildRoute: { provider: 'cozy-native-secondary', model: 'secondary-child', reasoningEffort: 'medium' },
    childReply: 'CHILD_REPLY_OK',
    priorMarker: 'SEED_MARKER',
    startInfo: { runId: 'run-1', id: 'child-1', provider: 'fork', parentSessionId: 'parent-1' },
    endInfo: { runId: 'run-1', stopReason: 'completed', lastAssistantMessage: [{ type: 'text', text: 'CHILD_REPLY_OK' }] },
    childAgent: { session: { header: { delegationDepth: 1 } } },
    guidanceSection: 'delegation-guidance',
    childAssembledSections: [{ name: 'delegation-guidance', text: '' }],
    parentEvents: [
      {
        type: 'user/message',
        data: {
          role: 'user',
          source: { kind: 'subagent-settled', form: 'notice', stopReason: 'completed', senderSessionId: 'child-1' },
          content: [{ type: 'text', text: 'Subagent finished: CHILD_REPLY_OK' }],
        },
      },
    ],
    childReqs: [
      {
        sessionId: 'child-1',
        provider: 'cozy-native-secondary',
        model: 'secondary-child',
        reasoningEffort: 'medium',
        messages: [
          { role: 'system', content: [{ type: 'text', text: childSystem }] },
          { role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: 'SEED_MARKER' }] },
        ],
      },
    ],
    parentReqs: [
      { sessionId: 'parent-1', provider: 'cozy-native-probe', model: 'deterministic', reasoningEffort: 'high', messages: [{ role: 'user', content: [{ type: 'text', text: 'PARENT_TURN' }] }] },
      {
        sessionId: 'parent-1',
        provider: 'cozy-native-probe',
        model: 'deterministic',
        reasoningEffort: 'high',
        messages: [{ role: 'user', source: { kind: 'subagent-settled', form: 'notice', stopReason: 'completed', senderSessionId: 'child-1' }, content: [{ type: 'text', text: 'Notice: CHILD_REPLY_OK' }] }],
      },
    ],
  }

  assert.doesNotThrow(() => assertDelegationResult(validNative))
  // Valid alternative model/effort must fail instead of passing silently
  assert.throws(
    () =>
      assertDelegationResult({
        ...validNative,
        childReqs: [{ ...validNative.childReqs[0], provider: 'cozy-native-probe', model: 'deterministic', reasoningEffort: 'high' }],
      }),
    /child provider mismatch/,
  )
  assert.throws(
    () =>
      assertDelegationResult({
        ...validNative,
        childReqs: [{ ...validNative.childReqs[0], reasoningEffort: 'high' }],
      }),
    /child reasoningEffort mismatch/,
  )
  assert.throws(
    () => assertDelegationResult({ ...validNative, childReqs: [] }),
    /expected exactly 1 child conversation request/,
  )
  assert.throws(
    () => assertDelegationResult({ ...validNative, parentEvents: [] }),
    /missing subagent-settled event/,
  )
  assert.throws(
    () => assertDelegationResult({ ...validNative, parentReqs: [validNative.parentReqs[0]] }),
    /missing subagent-settled notice/,
  )
  assert.throws(
    () =>
      assertDelegationResult({
        ...validNative,
        parentReqs: [
          validNative.parentReqs[0],
          {
            ...validNative.parentReqs[1],
            messages: [{ role: 'user', source: { kind: 'subagent-settled', form: 'notice', stopReason: 'completed', senderSessionId: 'child-1' }, content: [{ type: 'text', text: 'Notice: OTHER' }] }],
          },
        ],
      }),
    /missing settled child reply/,
  )

  const webChildReply = 'WEB_CHILD_OK:cozy-web-sub/sub-beta/medium'
  const validWebTrace = [
    { type: 'subagent-start', runId: 'run-1', parentSessionId: 'p-1', childId: 'c-1', provider: 'fork', delegationDepth: 1 },
    { type: 'llm-request', purpose: null, sessionId: 'p-1', provider: 'cozy-web-main', model: 'main-alpha', settledNotices: [] },
    { type: 'llm-request', purpose: null, sessionId: 'c-1', provider: 'cozy-web-sub', model: 'sub-beta', reasoningEffort: 'medium', sdkTools: ['send_message', 'interrupt_agent'], userPrompts: ['WEB_PROBE_HISTORY_SEED'] },
    { type: 'subagent-end', runId: 'run-1', parentSessionId: 'p-1', stopReason: 'completed', lastAssistantText: webChildReply },
    { type: 'llm-request', purpose: null, sessionId: 'p-1', provider: 'cozy-web-main', model: 'main-alpha', settledNotices: [{ senderSessionId: 'c-1', stopReason: 'completed', text: `Settlement: ${webChildReply}` }] },
  ]
  assert.doesNotThrow(() =>
    assertWebDelegationTurn({
      label: 'web-ok',
      expectedParentSessionId: 'p-1',
      expectedProvider: 'fork',
      expectedParentRoute: { provider: 'cozy-web-main', model: 'main-alpha' },
      expectedChildRoute: { provider: 'cozy-web-sub', model: 'sub-beta', reasoningEffort: 'medium' },
      expectedChildReply: webChildReply,
      expectedInheritedMarker: 'WEB_PROBE_HISTORY_SEED',
      traceSlice: validWebTrace,
    }),
  )
  assert.throws(
    () =>
      assertWebDelegationTurn({
        label: 'web-wrong-route',
        expectedParentSessionId: 'p-1',
        expectedProvider: 'fork',
        expectedParentRoute: { provider: 'cozy-web-main', model: 'main-alpha' },
        expectedChildRoute: { provider: 'cozy-web-sub', model: 'sub-beta', reasoningEffort: 'medium' },
        expectedChildReply: webChildReply,
        traceSlice: validWebTrace.map(e => e.sessionId === 'c-1' ? { ...e, provider: 'cozy-web-main', model: 'main-alpha' } : e),
      }),
    /child provider mismatch/,
  )
  assert.throws(
    () =>
      assertWebDelegationTurn({
        label: 'web-wrong-runid',
        expectedParentSessionId: 'p-1',
        expectedProvider: 'fork',
        expectedParentRoute: { provider: 'cozy-web-main', model: 'main-alpha' },
        expectedChildRoute: { provider: 'cozy-web-sub', model: 'sub-beta', reasoningEffort: 'medium' },
        expectedChildReply: webChildReply,
        traceSlice: validWebTrace.map(e => e.type === 'subagent-end' ? { ...e, runId: 'run-other' } : e),
      }),
    /missing subagent-end matching runId/,
  )
  assert.throws(
    () =>
      assertWebDelegationTurn({
        label: 'web-bad-stop-reason',
        expectedParentSessionId: 'p-1',
        expectedProvider: 'fork',
        expectedParentRoute: { provider: 'cozy-web-main', model: 'main-alpha' },
        expectedChildRoute: { provider: 'cozy-web-sub', model: 'sub-beta', reasoningEffort: 'medium' },
        expectedChildReply: webChildReply,
        traceSlice: validWebTrace.map(e => e.type === 'subagent-end' ? { ...e, stopReason: 'error' } : e),
      }),
    /stopReason must be completed/,
  )
  assert.throws(
    () =>
      assertWebDelegationTurn({
        label: 'web-wrong-parent-session',
        expectedParentSessionId: 'p-expected',
        expectedProvider: 'fork',
        expectedParentRoute: { provider: 'cozy-web-main', model: 'main-alpha' },
        expectedChildRoute: { provider: 'cozy-web-sub', model: 'sub-beta', reasoningEffort: 'medium' },
        expectedChildReply: webChildReply,
        traceSlice: validWebTrace,
      }),
    /missing subagent-start/,
  )
  assert.throws(
    () =>
      assertWebDelegationTurn({
        label: 'web-parent-route-drift',
        expectedParentSessionId: 'p-1',
        expectedProvider: 'fork',
        expectedParentRoute: { provider: 'cozy-web-main', model: 'main-alpha' },
        expectedChildRoute: { provider: 'cozy-web-sub', model: 'sub-beta', reasoningEffort: 'medium' },
        expectedChildReply: webChildReply,
        traceSlice: validWebTrace.map((e, i) => i === 4 ? { ...e, model: 'sub-beta' } : e),
      }),
    /parent model mismatch/,
  )
})

test('startWebServer keeps detached=false, clears stop timers, rejects stop timeouts, handles abort, and redacts sensitive diagnostics', async () => {
  const scratch = mkdtempSync(join(tmpdir(), 'cozy-web-server-test-'))
  try {
    const serverScript = join(scratch, 'mock-server.mjs')
    writeFileSync(serverScript, [
      "import { createServer } from 'node:http'",
      "const ignoreSigterm = process.argv.includes('--ignore-sigterm')",
      "if (ignoreSigterm) process.on('SIGTERM', () => {})",
      "const srv = createServer((_, res) => res.end('ok'))",
      "srv.listen(0, '127.0.0.1', () => {",
      '  const addr = srv.address()',
      "  console.log(`http://127.0.0.1:${addr.port}/?token=secret-auth-token-123`)",
      '})',
    ].join('\n'))

    // 1. Clean exit must leave detached=false, exit cleanly, and leave zero active timers
    const exitCheck = spawnSync(process.execPath, [
      '--input-type=module',
      '-e',
      `import assert from 'node:assert/strict'; import { startWebServer } from ${JSON.stringify(new URL('./web/server.mjs', import.meta.url).href)}; ` +
      `const srv = await startWebServer({ args: [${JSON.stringify(serverScript)}], workspaceDir: ${JSON.stringify(scratch)}, stopTimeoutMs: 5000 }); ` +
      `assert.equal(srv.detached, false); assert.match(srv.origin, /^http:\\/\\/127\\.0\\.0\\.1:\\d+$/); ` +
      `await srv.stop(); assert.equal(srv.exited, true);`,
    ], { cwd: root, encoding: 'utf8', timeout: 3000 })
    assert.equal(exitCheck.status, 0, exitCheck.stderr)

    // 2. Hung stop must fail explicitly on stopTimeoutMs
    let childToClean: ChildProcess | undefined
    const hungServer = await startWebServer({
      args: [serverScript],
      workspaceDir: scratch,
      stopTimeoutMs: 60,
      graceMs: 30,
      killChild: (child: ChildProcess) => { childToClean = child },
    })
    await assert.rejects(() => hungServer.stop(), /Timed out waiting for DSH Web server .* to exit after 60ms/)
    if (childToClean && childToClean.exitCode === null) {
      childToClean.kill('SIGKILL')
    }

    // 3. Startup AbortSignal must reject and terminate child cleanly
    const hangScript = join(scratch, 'hang-startup.mjs')
    writeFileSync(hangScript, 'setTimeout(() => {}, 30000)\n')
    const controller = new AbortController()
    setTimeout(() => controller.abort(new Error('cancelled by caller')), 60)
    await assert.rejects(
      () => startWebServer({ args: [hangScript], workspaceDir: scratch, startupTimeoutMs: 5000, signal: controller.signal }),
      /cancelled by caller/,
    )

    // 4. Redaction helper & openTrackedPage error paths must strip auth tokens, headers, cookies, and session secrets
    const rawDiag = [
      'Error navigating to http://127.0.0.1:41234/?token=secret-token-xyz&session=sess-secret-1',
      'Authorization: Bearer super-secret-bearer',
      'Cookie: dsh_session=cookie-secret-val',
      'Set-Cookie: dsh_auth=set-cookie-val; HttpOnly',
      'x-session-secret: header-secret-abc',
    ].join('\n')
    const sanitized = sanitizeDiagnosticText(rawDiag, ['http://127.0.0.1:41234/?token=secret-token-xyz&session=sess-secret-1'])
    for (const secret of ['secret-token-xyz', 'sess-secret-1', 'super-secret-bearer', 'cookie-secret-val', 'set-cookie-val', 'header-secret-abc']) {
      assert.equal(sanitized.includes(secret), false, `Sanitized output leaked secret: ${secret}`)
    }
    const sanitizedErr = sanitizeDiagnosticError(
      new Error('Navigation failed at http://127.0.0.1:41234/?token=abc999 (Cookie: sid=mycookie)'),
      ['http://127.0.0.1:41234/?token=abc999'],
    )
    assert.equal(sanitizedErr.message.includes('abc999'), false)
    assert.equal(sanitizedErr.message.includes('mycookie'), false)

    const { openTrackedPage } = await import('./web/run.mjs')
    const listeners = new Map<string, (...args: unknown[]) => void>()
    const fakeBrowser = {
      newContext: async () => ({
        close: async () => undefined,
        newPage: async () => ({
          on: (event: string, cb: (...args: unknown[]) => void) => listeners.set(event, cb),
          addInitScript: async () => undefined,
        }),
      }),
    }
    await assert.rejects(
      () => openTrackedPage(fakeBrowser, 'http://127.0.0.1:50000/?token=live-entry-secret', {
        goto: async () => { throw new Error('ERR_CONNECTION_REFUSED at http://127.0.0.1:50000/?token=live-entry-secret') },
      }),
      (error) => error instanceof Error && !error.message.includes('live-entry-secret') && !String(error.stack).includes('live-entry-secret'),
    )
    const tracked = await openTrackedPage(fakeBrowser, 'http://127.0.0.1:50000/?token=live-entry-secret', { goto: async () => undefined })
    listeners.get('console')?.({ type: () => 'error', text: () => 'Failed fetch http://127.0.0.1:50000/?token=live-entry-secret Authorization: Bearer tok123' })
    assert.throws(
      () => tracked.assertClean(),
      (error) => error instanceof Error && !error.message.includes('live-entry-secret') && !error.message.includes('tok123'),
    )

    // 5. Premature host exit during startup must reject immediately without waiting out startupTimeoutMs
    const crashScript = join(scratch, 'crash-startup.mjs')
    writeFileSync(crashScript, 'console.error("fatal startup error"); process.exit(1)\n')
    const crashStart = Date.now()
    await assert.rejects(
      () => startWebServer({ args: [crashScript], workspaceDir: scratch, startupTimeoutMs: 10_000 }),
      /DSH Web exited before publishing an entry URL.*fatal startup error/s,
    )
    assert.ok(Date.now() - crashStart < 2_500, 'Premature server exit must not wait out startupTimeoutMs')
  } finally {
    rmSync(scratch, { recursive: true, force: true, maxRetries: 3 })
  }
})

test('waitForCondition, createTraceReader, and summarizeObservedRequest fail fast without leaking raw session context', async () => {
  const scratch = mkdtempSync(join(tmpdir(), 'cozy-wait-reader-test-'))
  try {
    const traceFile = join(scratch, 'trace.jsonl')
    const reader = createTraceReader(traceFile)
    assert.equal(reader.sync().length, 0)

    appendFileSync(traceFile, `${JSON.stringify({ type: 'subagent-start', provider: 'spawn', runId: 'r1', childId: 'c1' })}\n`)
    assert.equal(reader.sync().length, 1)
    // A half-written line without trailing newline must wait cleanly instead of triggering a false SyntaxError
    appendFileSync(traceFile, '{"type":"subagent-end","runId":"r1"')
    assert.equal(reader.sync().length, 1)
    appendFileSync(traceFile, ',"stopReason":"completed"}\n')
    assert.equal(reader.slice(1).length, 1)
    assert.equal(reader.slice(0).length, 2)

    // Complete malformed JSONL line must fail immediately without leaking raw line content
    appendFileSync(traceFile, '{corrupt json SECRET_RAW_LINE_TEXT\n')
    const parseStarted = Date.now()
    await assert.rejects(
      () => waitForCondition(() => reader.slice(0).length > 5, {
        scenario: 'trace-parse-fail',
        description: 'trace entries',
        timeoutMs: 5_000,
        intervalMs: 50,
      }),
      (error) => {
        if (!(error instanceof Error)) return false
        const clean = sanitizeDiagnosticError(error)
        const stackHead = (clean.stack ?? '').split('\n')[0] ?? ''
        return /\[trace-parse-fail\] Failed while waiting for trace entries: Malformed trace JSONL at line 3/.test(error.message)
          && stackHead.includes('[trace-parse-fail]')
          && stackHead.includes('trace entries')
          && !error.message.includes('SECRET_RAW_LINE_TEXT')
          && !(clean.stack ?? '').includes('SECRET_RAW_LINE_TEXT')
      },
    )
    assert.ok(Date.now() - parseStarted < 1_000, 'Malformed trace JSONL must fail immediately')

    // Assertion errors must fail immediately and preserve scenario/description in both message and stack header
    const assertStarted = Date.now()
    await assert.rejects(
      () => waitForCondition(() => {
        assert.equal('error', 'completed', 'stopReason mismatch')
        return true
      }, {
        scenario: 'assert-fail-fast',
        description: 'settlement status',
        timeoutMs: 5_000,
        intervalMs: 50,
      }),
      (error) => {
        if (!(error instanceof Error)) return false
        const clean = sanitizeDiagnosticError(error)
        const stackHead = (clean.stack ?? '').split('\n')[0] ?? ''
        return /\[assert-fail-fast\] Failed while waiting for settlement status:.*stopReason mismatch/.test(error.message)
          && stackHead.includes('[assert-fail-fast]')
          && stackHead.includes('settlement status')
      },
    )
    assert.ok(Date.now() - assertStarted < 1_000, 'Assertion errors must fail immediately')

    // Mid-wait server early exit must abort wait immediately and sanitize secrets
    let exited = false
    const listeners = new Set<() => void>()
    const mockServer = {
      get exited() { return exited },
      secrets: ['http://127.0.0.1:43210/?token=mid-wait-secret'],
      exitDetail: () => 'exit=1 http://127.0.0.1:43210/?token=mid-wait-secret',
      onExit(cb: () => void) {
        listeners.add(cb)
        return () => { listeners.delete(cb) }
      },
    }
    setTimeout(() => {
      exited = true
      for (const cb of listeners) cb()
    }, 40)
    const exitStarted = Date.now()
    await assert.rejects(
      () => waitForCondition(() => false, {
        scenario: 'server-exit-mid-wait',
        description: 'subagent settlement',
        timeoutMs: 5_000,
        intervalMs: 500,
        server: mockServer,
      }),
      (error) => {
        if (!(error instanceof Error)) return false
        const stackHead = (error.stack ?? '').split('\n')[0] ?? ''
        return /\[server-exit-mid-wait\] Failed while waiting for subagent settlement: DSH Web server exited prematurely/.test(error.message)
          && stackHead.includes('[server-exit-mid-wait]')
          && stackHead.includes('subagent settlement')
          && !error.message.includes('mid-wait-secret')
          && !(error.stack ?? '').includes('mid-wait-secret')
      },
    )
    assert.ok(Date.now() - exitStarted < 1_000, 'Server premature exit mid-wait must wake and fail immediately')

    // Genuine timeout must report scenario, target description, and sanitized observed summary
    await assert.rejects(
      () => waitForCondition(() => false, {
        scenario: 'timeout-diag',
        description: 'parent settled notice',
        timeoutMs: 60,
        intervalMs: 20,
        describeState: () => 'entries=2, settled=[]',
      }),
      /\[timeout-diag\] Timed out waiting for parent settled notice after 60ms \(observed: entries=2, settled=\[\]\)/,
    )

    // Observer projection must emit only minimal required fields without leaking system prompt or runtime-context
    const { entry } = summarizeObservedRequest({
      sessionId: 'parent-1',
      purpose: null,
      provider: 'cozy-web-main',
      model: 'main-alpha',
      reasoningEffort: 'high',
      messages: [
        {
          role: 'system',
          content: [{
            type: 'text',
            text: [
              'SECRET_SYSTEM_PROMPT_BODY',
              'WEB_CUSTOM_PRESET_MARKER_3B',
              'type ToolOutputMap = {\n  send_message: string;\n  web_search: string;\n} & keyof ToolOutputMap',
            ].join('\n'),
          }],
        },
        { role: 'user', source: { kind: 'runtime-context' }, content: [{ type: 'text', text: 'RAW_RUNTIME_CONTEXT_SECRET' }] },
        { role: 'user', source: { kind: 'skill-catalog' }, content: [{ type: 'text', text: 'RAW_SKILL_CATALOG_SECRET' }] },
        { role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: 'WEB_PROBE_HISTORY_SEED' }] },
        {
          role: 'user',
          source: { kind: 'subagent-settled', senderSessionId: 'child-1', stopReason: 'completed' },
          content: [{ type: 'text', text: 'Settled: WEB_CHILD_OK:cozy-web-main/main-alpha/high' }],
        },
      ],
    })
    assert.equal('lastSystemText' in entry, false)
    assert.equal('userTexts' in entry, false)
    assert.equal('lastUserText' in entry, false)
    const serialized = JSON.stringify(entry)
    assert.equal(serialized.includes('SECRET_SYSTEM_PROMPT_BODY'), false)
    assert.equal(serialized.includes('RAW_RUNTIME_CONTEXT_SECRET'), false)
    assert.equal(serialized.includes('RAW_SKILL_CATALOG_SECRET'), false)
    assert.deepEqual(entry.systemMarkers, ['WEB_CUSTOM_PRESET_MARKER_3B'])
    assert.deepEqual(entry.sdkTools, ['send_message', 'web_search'])
    assert.deepEqual(entry.userPrompts, ['WEB_PROBE_HISTORY_SEED'])
    assert.deepEqual(entry.settledNotices, [
      { senderSessionId: 'child-1', stopReason: 'completed', text: 'Settled: WEB_CHILD_OK:cozy-web-main/main-alpha/high' },
    ])
  } finally {
    rmSync(scratch, { recursive: true, force: true, maxRetries: 3 })
  }
})

test('runTestSuite schedules multi-version native lane with bounded concurrency, isolation, failure collection, and per-step budget', async () => {
  const scratchParent = mkdtempSync(join(tmpdir(), 'cozy-runner-multi-'))
  try {
    const versions = ['0.3.0-rc.1', '0.3.0-rc.2', '0.3.0']
    const events: Array<{ name: string; args: string[]; dshHome: string; tmp: string; started: number; ended: number }> = []
    let activeNative = 0
    let maxActiveNative = 0

    let caught: unknown
    try {
      await runTestSuite({
        cwd: root,
        tempRoot: scratchParent,
        quiet: true,
        dshVersions: versions,
        nativeConcurrency: 2,
        runCommand: async (name, _command, args, options) => {
          const started = Date.now()
          if (name === 'build') {
            writeFileSync(args[args.indexOf('--out') + 1], 'stub-tarball')
          }
          const isNative = name.startsWith('native (')
          if (isNative) {
            activeNative++
            if (activeNative > maxActiveNative) maxActiveNative = activeNative
          }
          try {
            await new Promise((resolveWait) => setTimeout(resolveWait, isNative ? 45 : 20))
            events.push({
              name,
              args: [...args],
              dshHome: options.env.DSH_HOME ?? '',
              tmp: options.env.TMPDIR ?? '',
              started,
              ended: Date.now(),
            })
            if (name === 'native (0.3.0-rc.1)') {
              return { code: 2, lines: ['simulated native failure on rc.1'] }
            }
            return { code: 0, lines: [] }
          } finally {
            if (isNative) activeNative--
          }
        },
      })
    } catch (error) {
      caught = error
    }

    if (!(caught instanceof TestSuiteError)) assert.fail('Expected TestSuiteError when one version fails')
    assert.ok(maxActiveNative >= 1 && maxActiveNative <= 2, `native concurrency must stay bounded (got ${maxActiveNative})`)
    assert.deepEqual(
      caught.summary.branches.map((b) => [b.name, b.status]),
      [
        ['typecheck', 'passed'],
        ['node', 'passed'],
        ['vitest', 'passed'],
        ['native (0.3.0-rc.1)', 'failed'],
        ['native (0.3.0-rc.2)', 'passed'],
        ['native (0.3.0)', 'passed'],
        ['web', 'passed'],
      ],
    )
    const buildEvent = events.find((e) => e.name === 'build')!
    const webEvent = events.find((e) => e.name === 'web')!
    const nativeEvents = events.filter((e) => e.name.startsWith('native ('))
    assert.equal(events.filter((e) => e.name === 'build').length, 1)
    assert.equal(nativeEvents.length, 3, 'remaining native versions must still run after an earlier version fails')
    const outArg = buildEvent.args[buildEvent.args.indexOf('--out') + 1]
    assert.deepEqual(webEvent.args, ['scripts/web.mjs', '--tgz', outArg, '--version', '0.3.0'])
    assert.deepEqual(
      nativeEvents.map((e) => e.args).sort((a, b) => a[4].localeCompare(b[4])),
      versions.map((v) => ['scripts/native.mjs', '--tgz', outArg, '--version', v]).sort((a, b) => a[4].localeCompare(b[4])),
    )
    assert.equal(new Set(events.map((e) => e.dshHome)).size, 8, 'build + 3 fast + 3 native + web each need isolated DSH_HOME')
    assert.equal(new Set(events.map((e) => e.tmp)).size, 8, 'each step must get its own temp directory')

    const helper = join(scratchParent, 'sleep-step.mjs')
    writeFileSync(helper, 'await new Promise(r => setTimeout(r, 90))')
    const seqSummary = await runTestSuite({
      cwd: root,
      tempRoot: scratchParent,
      quiet: true,
      runCommand: runCommandReal,
      stepTimeoutMs: 220,
      enforceProcessBudget: false,
      build: { name: 'build', command: process.execPath, args: [helper] },
      branches: [
        { name: 'seq-1', command: process.execPath, args: [helper] },
        { name: 'seq-2', command: process.execPath, args: [helper] },
        { name: 'seq-3', command: process.execPath, args: [helper] },
      ],
    })
    assert.equal(seqSummary.ok, true)
    assert.equal(seqSummary.branches.every((b) => b.status === 'passed'), true)
  } finally {
    rmSync(scratchParent, { recursive: true, force: true, maxRetries: 3 })
  }
})

test('fetchPublishedDshVersions without pnpm, fetchAllRunJobs pagination >100, and dynamic release-dispatch/release-check', async () => {
  const scratch = mkdtempSync(join(tmpdir(), 'cozy-release-3c-'))
  try {
    const versions = Array.from({ length: 45 }, (_, i) => `0.3.0-rc.${i + 1}`)
    const registryServer = createServer((req, res) => {
      if (req.url === '/%40deepseek-ai%2Fdsh') {
        res.writeHead(200, { 'content-type': 'application/json' })
        res.end(JSON.stringify({
          name: '@deepseek-ai/dsh',
          versions: Object.fromEntries([...versions].reverse().map((v) => [v, {}])),
        }))
        return
      }
      res.writeHead(404)
      res.end()
    })
    await new Promise<void>((resolveListen) => registryServer.listen(0, '127.0.0.1', resolveListen))
    const regAddr = registryServer.address() as { port: number }
    const registryUrl = `http://127.0.0.1:${regAddr.port}`
    try {
      const noPnpmEnv: NodeJS.ProcessEnv = { ...process.env }
      for (const key of Object.keys(noPnpmEnv)) {
        if (key.toLowerCase() === 'path') noPnpmEnv[key] = join(scratch, 'empty-path')
      }
      const fetched = await fetchPublishedDshVersions({ env: noPnpmEnv, registry: registryUrl })
      assert.equal(fetched.length, 45)
    } finally {
      await new Promise<void>((resolveClose) => registryServer.close(() => resolveClose()))
    }

    const paginatedJobs = await ciFetchAllRunJobs(async (page) => {
      if (page === 1) {
        return {
          total_count: 150,
          jobs: Array.from({ length: 100 }, (_, i) => ({ id: i + 1, name: `job-${i + 1}` })),
        }
      }
      if (page === 2) {
        return {
          total_count: 150,
          jobs: [
            { id: 100, name: 'job-100' },
            ...Array.from({ length: 50 }, (_, i) => ({ id: 101 + i, name: `job-${101 + i}` })),
          ],
        }
      }
      throw new Error('Unexpected page > 2')
    })
    assert.equal(paginatedJobs.length, 150)

    await assert.rejects(
      () => ciFetchAllRunJobs(async () => ({ total_count: 150, jobs: [{ id: 1, name: 'only-one' }] })),
      /Expected 150 GitHub Actions jobs across pages, collected 1/,
    )

    const tag = '9.9.9-test.1'
    const commit = 'c'.repeat(40)
    const repository = 'Error0Function/dsh-cozy-preset'
    const tagManifest = {
      name: manifest.name,
      version: tag,
      repository: manifest.repository,
      engines: { dsh: '>=0.3.0-rc.1' },
      devDependencies: { '@deepseek-ai/dsh': '0.3.0-rc.45' },
    }
    const plan = ciPlanDshMatrix({ min: '0.3.0-rc.1', target: '0.3.0-rc.45', versions })
    const expectedJobs = ciExpectedCiJobs(plan, { baseline: true })
    assert.equal(expectedJobs.length, 150)
    const allRunJobs = expectedJobs.map((spec, index) => ({
      id: index + 1,
      name: spec.name,
      status: 'completed',
      conclusion: 'success',
      labels: [spec.runner],
    }))
    const { archivePath, digestPath, identityPath, sha256 } = packTarFixture(scratch, tagManifest, {
      name: manifest.name,
      version: tag,
      commit,
      tag,
      dsh: { min: '0.3.0-rc.1', target: '0.3.0-rc.45', range: '>=0.3.0-rc.1', source: 'registry', versions },
      matrix: { nativeCount: plan.native.length, webCount: plan.web.length },
    })

    const eventPath = join(scratch, 'workflow_run.json')
    writeFileSync(eventPath, JSON.stringify({ workflow_run: { id: 777, head_sha: commit } }))

    const dispatches: unknown[] = []
    const mockGitHubApi = async (path: string, options?: { body?: unknown }) => {
      if (path === `contents/package.json?ref=${commit}`) {
        return { content: Buffer.from(JSON.stringify(tagManifest), 'utf8').toString('base64') }
      }
      if (path === `git/ref/tags/${encodeURIComponent(tag)}`) {
        return { object: { type: 'commit', sha: commit } }
      }
      if (path === 'actions/runs/777') {
        return {
          path: `.github/workflows/ci.yml@refs/tags/${tag}`,
          event: 'push',
          status: 'completed',
          conclusion: 'success',
          head_sha: commit,
          head_repository: { full_name: repository },
          head_branch: tag,
        }
      }
      if (path === 'actions/runs/777/jobs?filter=latest&per_page=100&page=1') {
        return { total_count: allRunJobs.length, jobs: allRunJobs.slice(0, 100) }
      }
      if (path === 'actions/runs/777/jobs?filter=latest&per_page=100&page=2') {
        return { total_count: allRunJobs.length, jobs: allRunJobs.slice(100) }
      }
      if (path === 'actions/workflows/release.yml/dispatches') {
        dispatches.push(options?.body)
        return undefined
      }
      throw new Error(`Unexpected GitHub API call: ${path}`)
    }

    const dispatched = await ciDispatchRelease({
      env: { GITHUB_EVENT_PATH: eventPath, GITHUB_REPOSITORY: repository, BASELINE_REQUIRED: 'true' },
      githubApi: mockGitHubApi,
      fetchPublished: async () => versions,
      archivePath,
      digestPath,
      identityPath,
      repoManifestName: manifest.name,
    })
    assert.equal(dispatched.inventory.versions.length, 45)
    assert.deepEqual(dispatches, [{ ref: tag, inputs: { candidate_run: '777' } }])

    const checked = await ciReleaseCheck('777', {
      env: {
        GITHUB_REF_TYPE: 'tag',
        GITHUB_REF_NAME: tag,
        GITHUB_REPOSITORY: repository,
        GITHUB_SHA: commit,
        BASELINE_REQUIRED: 'true',
      },
      manifestFile: tagManifest,
      archivePath,
      digestPath,
      identityPath,
      githubApi: mockGitHubApi,
      fetchPublished: async () => versions,
      headCommit: commit,
    })
    assert.equal(checked.identity.sha256, sha256)

    const incompleteIdentityPath = join(scratch, 'candidate-incomplete.json')
    const truncatedVersions = versions.filter((v) => v !== '0.3.0-rc.10')
    writeFileSync(incompleteIdentityPath, JSON.stringify({
      name: manifest.name,
      version: tag,
      commit,
      tag,
      sha256,
      dsh: { min: '0.3.0-rc.1', target: '0.3.0-rc.45', range: '>=0.3.0-rc.1', source: 'registry', versions: truncatedVersions },
    }))
    await assert.rejects(
      () => ciDispatchRelease({
        env: { GITHUB_EVENT_PATH: eventPath, GITHUB_REPOSITORY: repository, BASELINE_REQUIRED: 'true' },
        githubApi: mockGitHubApi,
        fetchPublished: async () => versions,
        archivePath,
        digestPath,
        identityPath: incompleteIdentityPath,
        repoManifestName: manifest.name,
      }),
      /Missing intermediate versions.*0\.3\.0-rc\.10/,
    )

    await assert.rejects(
      () => ciVerifyCandidateInventory({
        identity: JSON.parse(readFileSync(identityPath, 'utf8')),
        packed: tagManifest,
        expectedManifest: manifest,
        fetchPublished: async () => versions,
      }),
      /does not match the expected package name and version/,
    )

    await assert.rejects(
      () => ciVerifyCandidateInventory({
        identity: JSON.parse(readFileSync(identityPath, 'utf8')),
        packed: tagManifest,
        expectedManifest: { ...manifest, version: tag },
        fetchPublished: async () => versions,
      }),
      /do not match manifest/,
    )
  } finally {
    rmSync(scratch, { recursive: true, force: true, maxRetries: 3 })
  }
})

test('nativeProbe and consume summaries reject exit-0 runs lacking parseable runtimeLoad or functional evidence', async () => {
  const validSummary = {
    runtimeLoad: {
      cozyEntryFound: true,
      cozySettingsRegistered: true,
      presetLibraryRegistered: true,
      modesLoaded: ['cozy-solo', 'cozy-lead'],
    },
    functional: {
      results: [{ id: 'cozy-solo' }, { id: 'cozy-lead' }],
      delegation: ['cozy-solo', 'cozy-lead'].flatMap(presetId => ['subagent', 'subagent_fork'].map(toolName => ({
        presetId, toolName, stopReason: 'completed', parentSettledReplyVerified: true,
      }))),
      presetLibrary: true,
    },
  }

  const parsedWithTrailingNoise = parseNativeProbeSummary({
    stdout: `${JSON.stringify(validSummary)}\n{"debug":true}\n`,
  })
  assert.deepEqual(parsedWithTrailingNoise.runtimeLoad.modesLoaded, ['cozy-solo', 'cozy-lead'])
  assert.equal(parsedWithTrailingNoise.functional.delegation.length, 4)
  const { functional, runtimeLoad } = validSummary
  assert.throws(() => assertNativeProbeEvidence({ functional, runtimeLoad: { ...runtimeLoad, modesLoaded: ['cozy-solo'] } }), /missing loaded modes/)
  for (const partial of [
    { results: functional.results.slice(0, 1) },
    { delegation: functional.delegation.slice(0, 3) },
    { delegation: [...functional.delegation, functional.delegation[0]] },
    { delegation: functional.delegation.map(row => ({ ...row, stopReason: 'failed' })) },
  ]) {
    assert.throws(() => assertNativeProbeEvidence({ runtimeLoad, functional: { ...functional, ...partial } }), /missing/)
  }

  for (const badRun of [
    { stdout: 'probe exited cleanly without json\n' },
    { stdout: '{"runtimeLoad":\n' },
    { stdout: `${JSON.stringify({ runtimeLoad: validSummary.runtimeLoad })}\n` },
    { stdout: `${JSON.stringify({ ...validSummary, runtimeLoad: { ...validSummary.runtimeLoad, modesLoaded: [] } })}\n` },
    { stdout: `${JSON.stringify({ ...validSummary, runtimeLoad: { ...validSummary.runtimeLoad, cozySettingsRegistered: false } })}\n` },
    { stdout: `${JSON.stringify({ ...validSummary, functional: { ...validSummary.functional, delegation: [] } })}\n` },
    { stdout: `${JSON.stringify({ ...validSummary, functional: { ...validSummary.functional, presetLibrary: false } })}\n` },
  ]) {
    assert.throws(() => parseNativeProbeSummary(badRun))
  }

  const runStubbedNativeProbe = async (probeStdout: string) => nativeProbe('0.3.0-rc.1', async () => undefined, {
    fetchDsh: async () => 'stub-bin.js',
    loadPatches: async () => [],
    assertCozyEnabledInConfigDump: async () => ({
      profile: 'headless',
      entryId: 'dsh-cozy-preset',
      entryName: 'dsh-cozy-preset',
      disabled: false,
      entryCount: 10,
      hasCozyLayerHeader: true,
    }),
    reportHome: () => undefined,
    run: async (_name, _cmd, args) => {
      if (args.includes('--version')) return { code: 0, stdout: '0.3.0-rc.1\n', lines: ['0.3.0-rc.1'] }
      if (args.includes('--dump-config')) return { code: 0, stdout: '# == profile\n', lines: ['# == profile'] }
      return { code: 0, stdout: probeStdout, lines: probeStdout.split(/\r?\n/) }
    },
  })

  const okProbe = await runStubbedNativeProbe(`starting probe\n${JSON.stringify(validSummary)}\n`)
  assert.deepEqual(okProbe.runtimeLoad.modesLoaded, ['cozy-solo', 'cozy-lead'])
  assert.equal(okProbe.functional.delegation.length, 4)

  await assert.rejects(
    () => runStubbedNativeProbe('finished with exit 0 but emitted nothing\n'),
    /without emitting a runtimeLoad\/functional JSON summary/,
  )
  await assert.rejects(
    () => runStubbedNativeProbe('{corrupted-json\n'),
    /without a valid JSON summary/,
  )

  const identity = {
    name: manifest.name,
    version: manifest.version,
    commit: 'a'.repeat(40),
    tag: null,
    sha256: 'A'.repeat(64),
  }
  const nativeSummary = ciFormatNativeConsumeSummary(identity, okProbe)
  assert.match(nativeSummary, /modes=cozy-solo,cozy-lead/)
  assert.match(nativeSummary, /results=2, delegation=4, presetLibrary=true/)
  assert.equal(/\bverified\b/i.test(nativeSummary), false)

  assert.throws(
    () => ciFormatNativeConsumeSummary(identity, { actualCliVersion: '0.3.0-rc.1', configurationExport: okProbe.configurationExport }),
    /missing runtimeLoad evidence/,
  )
  assert.throws(
    () => assertNativeProbeEvidence({ ...validSummary, functional: { ...validSummary.functional, delegation: [] } }),
    /missing delegation results/,
  )

  const validWeb = {
    actualCliVersion: '0.3.0-rc.1',
    configurationExport: okProbe.configurationExport,
    modes: { composerOptions: ['Cozy Solo', 'Cozy Lead'] },
    cases: { presetLibrary: { ok: true }, delegation: { ok: true }, coldRestartAndControls: { ok: true }, settingsLayout: { ok: true } },
    timings: { suiteTotalMs: 1234 },
  }
  const webSummary = ciFormatWebConsumeSummary(identity, validWeb)
  assert.match(webSummary, /composerOptions=Cozy Solo,Cozy Lead/)
  assert.equal(/\bverified\b/i.test(webSummary), false)
  assert.throws(() => ciAssertWebProbeEvidence({ ...validWeb, modes: {} }), /missing composerOptions/)
  assert.throws(() => ciAssertWebProbeEvidence({ ...validWeb, cases: {} }), /missing functional cases/)
  assert.throws(() => ciAssertWebProbeEvidence({ ...validWeb, modes: { composerOptions: ['Cozy Solo'] } }), /missing composerOptions/)
  const { settingsLayout, ...incomplete } = validWeb.cases
  assert.throws(() => ciAssertWebProbeEvidence({ ...validWeb, cases: incomplete }), /missing functional case settingsLayout/)
  assert.throws(() => ciAssertWebProbeEvidence({ ...validWeb, cases: { ...incomplete, settingsLayout: {} } }), /did not pass/)

  assert.deepEqual(
    parseNativeCliArgs(['--', '--tgz', 'candidate.tgz', '--version', '0.3.0-rc.1']),
    { input: 'candidate.tgz', version: '0.3.0-rc.1' },
  )
})
