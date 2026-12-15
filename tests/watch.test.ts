import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import { hash } from 'node:crypto'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'
import { promisify } from 'node:util'
import { checkCandidate, classifyOutcome, withBoundedRetry } from '../scripts/dsh-watch-candidate.mjs'
import {
  getSourceRecords,
  parseWatchIssueState,
  reconcileWatchIssue,
  runWatchCheck,
  selectWatchTarget,
  WATCH_LABEL,
  watchSourceKey,
} from '../scripts/dsh-watch.mjs'

const root = fileURLToPath(new URL('..', import.meta.url))
const commitA = '1'.repeat(40)
const commitB = '2'.repeat(40)

function createStubSemver() {
  const parse = (v: string) => {
    const m = /^(\d+)\.(\d+)\.(\d+)(?:-([0-9A-Za-z.-]+))?(?:\+([0-9A-Za-z.-]+))?$/.exec(String(v ?? ''))
    if (!m) return null
    const prerelease = m[4] ? m[4].split('.').map((p) => (/^\d+$/.test(p) ? Number(p) : p)) : []
    const build = m[5] ? m[5].split('.') : []
    return {
      major: Number(m[1]),
      minor: Number(m[2]),
      patch: Number(m[3]),
      prerelease,
      build,
      version: `${m[1]}.${m[2]}.${m[3]}${m[4] ? `-${m[4]}` : ''}`,
    }
  }
  const cmp = (a: string, b: string) => {
    const pa = parse(a)
    const pb = parse(b)
    if (!pa || !pb) throw new Error(`Invalid semver: ${a} / ${b}`)
    for (const key of ['major', 'minor', 'patch'] as const) {
      if (pa[key] !== pb[key]) return pa[key] - pb[key]
    }
    if (pa.prerelease.length === 0 && pb.prerelease.length > 0) return 1
    if (pa.prerelease.length > 0 && pb.prerelease.length === 0) return -1
    const len = Math.max(pa.prerelease.length, pb.prerelease.length)
    for (let i = 0; i < len; i++) {
      const av = pa.prerelease[i]
      const bv = pb.prerelease[i]
      if (av === undefined) return -1
      if (bv === undefined) return 1
      if (av === bv) continue
      if (typeof av === 'number' && typeof bv === 'number') return av - bv
      if (typeof av === 'number') return -1
      if (typeof bv === 'number') return 1
      return String(av).localeCompare(String(bv))
    }
    return 0
  }
  return {
    parse,
    gt: (a: string, b: string) => cmp(a, b) > 0,
    sort: (list: string[]) => [...list].sort(cmp),
    rsort: (list: string[]) => [...list].sort((a, b) => cmp(b, a)),
    validRange: (r?: string) => Boolean(r),
    satisfies: (v: string, r?: string) => {
      if (!r || !r.startsWith('>=')) return false
      return cmp(v, r.slice(2).trim()) >= 0
    },
  }
}

function createFakeGitHub() {
  const labels = new Set<string>()
  const issues: Array<{ number: number; title: string; body: string; state: string; state_reason?: string; labels: string[]; html_url: string }> = []
  const comments: Array<{ issueNumber: number; body: string }> = []
  let createCalls = 0
  let patchCalls = 0

  const api = async (path: string, method = 'GET', body?: any) => {
    if (path === `labels/${WATCH_LABEL}` && method === 'GET') return labels.has(WATCH_LABEL) ? 200 : 404
    if (path === 'labels' && method === 'POST') {
      labels.add(body.name)
      return { name: body.name }
    }
    if (path.startsWith('issues?') && method === 'GET') {
      return issues.map((item) => ({ ...item }))
    }
    if (path === 'issues' && method === 'POST') {
      createCalls++
      const next = {
        number: issues.length + 1,
        title: body.title,
        body: body.body,
        state: 'open',
        labels: body.labels ?? [],
        html_url: `https://example.invalid/issues/${issues.length + 1}`,
      }
      issues.push(next)
      return { ...next }
    }
    const patchMatch = /^issues\/(\d+)$/.exec(path)
    if (patchMatch && method === 'GET') {
      const target = issues.find((item) => item.number === Number(patchMatch[1]))
      if (!target) throw new Error(`Missing issue ${patchMatch[1]}`)
      return { ...target }
    }
    if (patchMatch && method === 'PATCH') {
      patchCalls++
      const target = issues.find((item) => item.number === Number(patchMatch[1]))
      if (!target) throw new Error(`Missing issue ${patchMatch[1]}`)
      if (body.title !== undefined) target.title = body.title
      if (body.body !== undefined) target.body = body.body
      if (body.state !== undefined) target.state = body.state
      if (body.state_reason !== undefined) target.state_reason = body.state_reason
      return { ...target }
    }
    const commentMatch = /^issues\/(\d+)\/comments$/.exec(path)
    if (commentMatch && method === 'POST') {
      comments.push({ issueNumber: Number(commentMatch[1]), body: body.body })
      return { id: comments.length }
    }
    throw new Error(`Unexpected GitHub call: ${method} ${path}`)
  }
  return { api, issues, comments, stats: () => ({ createCalls, patchCalls, commentCount: comments.length }) }
}

test('watch status classification distinguishes host_blocked, not_run, drift, plugin_failed, and passed', () => {
  assert.equal(classifyOutcome({
    host: [{ name: 'cli', status: 'host_blocked', detail: 'bad export' }],
    published: [{ name: 'pub', status: 'not_run', detail: '' }],
    source: [{ name: 'src', status: 'not_run', detail: '' }],
    drift: [{ name: 'drift', status: 'not_run', detail: '' }],
  }), 'host_blocked')

  assert.equal(classifyOutcome({
    host: [{ name: 'cli', status: 'passed', detail: '' }],
    published: [{ name: 'pub', status: 'plugin_failed', detail: 'probe failed' }],
    source: [{ name: 'src', status: 'passed', detail: '' }],
    drift: [{ name: 'drift', status: 'passed', detail: '' }],
  }), 'plugin_failed')

  assert.equal(classifyOutcome({
    host: [{ name: 'cli', status: 'passed', detail: '' }],
    published: [{ name: 'pub', status: 'passed', detail: '' }],
    source: [{ name: 'src', status: 'passed', detail: '' }],
    drift: [{ name: 'drift', status: 'drift', detail: 'ptc changed' }],
  }), 'drift')

  assert.equal(classifyOutcome({
    host: [{ name: 'cli', status: 'passed', detail: '' }],
    published: [{ name: 'pub', status: 'passed', detail: '' }],
    source: [{ name: 'src', status: 'passed', detail: '' }],
    drift: [{ name: 'drift', status: 'passed', detail: '' }],
  }), 'passed')
})

test('checkCandidate runs official host preflight first and marks downstream checks not_run on host_blocked', async () => {
  const scratch = mkdtempSync(join(tmpdir(), 'cozy-watch-host-blocked-'))
  try {
    let publishedCalled = false
    let sourceCalled = false
    const result = await checkCandidate({
      scratch,
      commit: commitA,
      version: '0.3.0-rc.3',
      readManifest: async () => ({ name: 'dsh-cozy-preset', version: '0.2.0', devDependencies: { '@deepseek-ai/dsh-agent': '0.3.0-rc.2' } }),
      ensureCli: async () => '/fake/dsh.js',
      runCommand: async (name) => {
        if (name === 'verify official DSH CLI version') return { code: 0, stdout: '0.3.0-rc.3\n', lines: ['0.3.0-rc.3'] }
        if (name === 'dump official DSH headless config') throw new Error('SyntaxError: Missing export validateOptions in cordis-plugin-loader')
        sourceCalled = true
        return { code: 0, stdout: '', lines: [] }
      },
      fetchPackument: async () => {
        publishedCalled = true
        throw new Error('should not fetch published package when host is blocked')
      },
      copyPtcPatch: async (_v, _w, target) => { writeFileSync(target, '[]\n') },
      maxTransientRetries: 0,
    })

    assert.equal(result.passed, false)
    assert.equal(result.outcome, 'host_blocked')
    assert.equal(publishedCalled, false)
    assert.equal(sourceCalled, false)
    assert.equal(result.channels.host.status, 'host_blocked')
    assert.equal(result.channels.published.status, 'not_run')
    assert.equal(result.channels.source.status, 'not_run')
    assert.equal(result.channels.drift.status, 'not_run')
  } finally {
    rmSync(scratch, { recursive: true, force: true, maxRetries: 3 })
  }
})

test('checkCandidate never lets source rebuild pass mask original npm package failure, and separates drift from plugin_failed', async () => {
  const scratch = mkdtempSync(join(tmpdir(), 'cozy-watch-channels-'))
  const archivePayload = Buffer.from('fixture-tarball-bytes')
  const archiveSri = `sha512-${hash('sha512', archivePayload, 'base64')}`

  const server = createServer((req, res) => {
    if (req.url === '/pkg/dsh-cozy-preset-0.2.0.tgz') {
      res.writeHead(200, { 'Content-Type': 'application/octet-stream' })
      res.end(archivePayload)
      return
    }
    res.writeHead(404)
    res.end()
  })
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  const port = (server.address() as { port: number }).port
  const tarballUrl = `http://127.0.0.1:${port}/pkg/dsh-cozy-preset-0.2.0.tgz`

  try {
    const baseDeps = {
      scratch,
      commit: commitA,
      version: '0.3.0-rc.3',
      readManifest: async () => ({ name: 'dsh-cozy-preset', version: '0.2.0', devDependencies: { '@deepseek-ai/dsh-agent': '0.3.0-rc.2' } }),
      ensureCli: async () => '/fake/dsh.js',
      copyPtcPatch: async (_v: string, _w: string, target: string) => { writeFileSync(target, '[]\n') },
      fetchPackument: async () => ({
        name: 'dsh-cozy-preset',
        version: '0.2.0',
        dist: { tarball: tarballUrl, integrity: archiveSri },
      }),
      maxTransientRetries: 0,
    }

    // 1) Original npm tarball probe fails, source rebuild passes -> must stay plugin_failed & passed=false
    const pubFail = await checkCandidate({
      ...baseDeps,
      runCommand: async (name, _cmd, args) => {
        if (name === 'verify official DSH CLI version') return { code: 0, stdout: '0.3.0-rc.3\n', lines: ['0.3.0-rc.3'] }
        if (name === 'dump official DSH headless config') return { code: 0, stdout: '# == entry\n', lines: ['# == entry'] }
        if (name === 'unpack the source') {
          const outDir = args[args.indexOf('-C') + 1]
          writeFileSync(join(outDir, 'package.json'), JSON.stringify({ name: 'dsh-cozy-preset', version: '0.2.0', devDependencies: { '@deepseek-ai/dsh-agent': '0.3.0-rc.2' } }))
        }
        if (name === 'pack') writeFileSync(args[args.indexOf('--out') + 1], Buffer.from('rebuilt-source-bytes'))
        if (name === 'drift tests') return { code: 0, stdout: 'ok 1 - ptc\n', lines: ['ok 1 - ptc'] }
        return { code: 0, stdout: '', lines: [] }
      },
      probe: async (tgzPath) => {
        if (tgzPath.endsWith('published.tgz')) throw new Error('Original tarball failed Cozy probe on rc.3')
        return { configurationExport: { entryCount: 108 }, runtimeLoad: { modesLoaded: ['cozy-solo', 'cozy-lead'] } }
      },
    })
    assert.equal(pubFail.passed, false)
    assert.equal(pubFail.outcome, 'plugin_failed')
    assert.equal(pubFail.channels.host.status, 'passed')
    assert.equal(pubFail.channels.published.status, 'plugin_failed')
    assert.equal(pubFail.channels.source.status, 'passed')
    assert.equal(pubFail.channels.drift.status, 'passed')

    // 2) Original npm tarball and source rebuild pass, drift fails -> outcome must be drift
    const driftFail = await checkCandidate({
      ...baseDeps,
      runCommand: async (name, _cmd, args) => {
        if (name === 'verify official DSH CLI version') return { code: 0, stdout: '0.3.0-rc.3\n', lines: ['0.3.0-rc.3'] }
        if (name === 'dump official DSH headless config') return { code: 0, stdout: '# == entry\n', lines: ['# == entry'] }
        if (name === 'unpack the source') {
          const outDir = args[args.indexOf('-C') + 1]
          writeFileSync(join(outDir, 'package.json'), JSON.stringify({ name: 'dsh-cozy-preset', version: '0.2.0', devDependencies: { '@deepseek-ai/dsh-agent': '0.3.0-rc.2' } }))
        }
        if (name === 'pack') writeFileSync(args[args.indexOf('--out') + 1], Buffer.from('rebuilt-source-bytes'))
        if (name === 'drift tests') return { code: 1, stdout: 'not ok 1 - official PTC differs\n', lines: ['not ok 1 - official PTC differs'] }
        return { code: 0, stdout: '', lines: [] }
      },
      probe: async () => ({ configurationExport: { entryCount: 108 }, runtimeLoad: { modesLoaded: ['cozy-solo', 'cozy-lead'] } }),
    })
    assert.equal(driftFail.passed, false)
    assert.equal(driftFail.outcome, 'drift')
    assert.equal(driftFail.channels.published.status, 'passed')
    assert.equal(driftFail.channels.source.status, 'passed')
    assert.equal(driftFail.channels.drift.status, 'drift')

    // 3) Integrity mismatch on original npm tarball fails closed without even probing it
    let integrityProbeCalled = false
    const badSri = await checkCandidate({
      ...baseDeps,
      fetchPackument: async () => ({
        name: 'dsh-cozy-preset',
        version: '0.2.0',
        dist: { tarball: tarballUrl, integrity: 'sha512-AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA==' },
      }),
      runCommand: async (name, _cmd, args) => {
        if (name === 'verify official DSH CLI version') return { code: 0, stdout: '0.3.0-rc.3\n', lines: ['0.3.0-rc.3'] }
        if (name === 'dump official DSH headless config') return { code: 0, stdout: '# == entry\n', lines: ['# == entry'] }
        if (name === 'unpack the source') {
          const outDir = args[args.indexOf('-C') + 1]
          writeFileSync(join(outDir, 'package.json'), JSON.stringify({ name: 'dsh-cozy-preset', version: '0.2.0', devDependencies: { '@deepseek-ai/dsh-agent': '0.3.0-rc.2' } }))
        }
        if (name === 'pack') writeFileSync(args[args.indexOf('--out') + 1], Buffer.from('rebuilt-source-bytes'))
        if (name === 'drift tests') return { code: 0, stdout: 'ok 1 - ptc\n', lines: ['ok 1 - ptc'] }
        return { code: 0, stdout: '', lines: [] }
      },
      probe: async (tgzPath) => {
        if (tgzPath.endsWith('published.tgz')) integrityProbeCalled = true
        return { configurationExport: { entryCount: 108 }, runtimeLoad: { modesLoaded: ['cozy-solo', 'cozy-lead'] } }
      },
    })
    assert.equal(integrityProbeCalled, false)
    assert.equal(badSri.channels.published.status, 'plugin_failed')
    assert.equal(badSri.channels.source.status, 'passed')
    assert.equal(badSri.passed, false)
  } finally {
    server.close()
    rmSync(scratch, { recursive: true, force: true, maxRetries: 3 })
  }
})

test('withBoundedRetry retries transient failures within bounds and checkCandidate supports checkpoint resume vs retest', async () => {
  let hits = 0
  const retried = await withBoundedRetry('transient test', async () => {
    hits++
    if (hits < 3) {
      const err = new Error('HTTP 503 Service Unavailable') as Error & { httpStatus?: number }
      err.httpStatus = 503
      throw err
    }
    return 'ok'
  }, { maxRetries: 2, baseDelayMs: 1 })
  assert.deepEqual(retried, { value: 'ok', attempts: 3 })

  await assert.rejects(() => withBoundedRetry('non-transient', async () => {
    const err = new Error('HTTP 404 Not Found') as Error & { httpStatus?: number }
    err.httpStatus = 404
    throw err
  }, { maxRetries: 2, baseDelayMs: 1 }), /HTTP 404/)

  const scratch = mkdtempSync(join(tmpdir(), 'cozy-watch-checkpoint-'))
  const checkpointFile = join(scratch, 'checkpoint.json')
  const archivePayload = Buffer.from('checkpoint-tarball')
  const archiveSri = `sha512-${hash('sha512', archivePayload, 'base64')}`
  let publishedProbeCount = 0
  let failSource = true
  try {
    const runWithCheckpoint = (retest: boolean) => checkCandidate({
      scratch,
      commit: commitA,
      version: '0.3.0-rc.3',
      checkpointFile,
      retest,
      readManifest: async () => ({ name: 'dsh-cozy-preset', version: '0.2.0', devDependencies: { '@deepseek-ai/dsh-agent': '0.3.0-rc.2' } }),
      ensureCli: async () => '/fake/dsh.js',
      copyPtcPatch: async (_v, _w, target) => { writeFileSync(target, '[]\n') },
      fetchPackument: async () => ({ name: 'dsh-cozy-preset', version: '0.2.0', dist: { tarball: 'https://example.invalid/p.tgz', integrity: archiveSri } }),
      downloadBytes: async () => archivePayload,
      runCommand: async (name, _cmd, args) => {
        if (name === 'verify official DSH CLI version') return { code: 0, stdout: '0.3.0-rc.3\n', lines: ['0.3.0-rc.3'] }
        if (name === 'dump official DSH headless config') return { code: 0, stdout: '# == entry\n', lines: ['# == entry'] }
        if (name === 'export the source' && failSource) throw new Error('transient workspace interruption')
        if (name === 'unpack the source') {
          const outDir = args[args.indexOf('-C') + 1]
          writeFileSync(join(outDir, 'package.json'), JSON.stringify({ name: 'dsh-cozy-preset', version: '0.2.0', devDependencies: { '@deepseek-ai/dsh-agent': '0.3.0-rc.2' } }))
        }
        if (name === 'pack') writeFileSync(args[args.indexOf('--out') + 1], Buffer.from('rebuilt'))
        if (name === 'drift tests') return { code: 0, stdout: 'ok 1 - ptc\n', lines: ['ok 1 - ptc'] }
        return { code: 0, stdout: '', lines: [] }
      },
      probe: async (tgzPath) => {
        if (tgzPath.endsWith('published.tgz')) publishedProbeCount++
        return { configurationExport: { entryCount: 108 }, runtimeLoad: { modesLoaded: ['cozy-solo', 'cozy-lead'] } }
      },
      maxTransientRetries: 0,
    })

    const first = await runWithCheckpoint(false)
    assert.equal(first.passed, false)
    assert.equal(first.channels.published.status, 'passed')
    assert.equal(first.channels.source.status, 'plugin_failed')
    assert.equal(publishedProbeCount, 1)

    failSource = false
    const resumed = await runWithCheckpoint(false)
    assert.equal(resumed.passed, true)
    assert.equal(resumed.resumedFromCheckpoint, true)
    assert.equal(publishedProbeCount, 1) // checkpoint skipped re-probing already-verified original tarball

    const forced = await runWithCheckpoint(true)
    assert.equal(forced.passed, true)
    assert.equal(forced.resumedFromCheckpoint, false)
    assert.equal(publishedProbeCount, 2)
  } finally {
    rmSync(scratch, { recursive: true, force: true, maxRetries: 3 })
  }
})

test('watch lifecycle reuses one GitHub Issue per DSH version across retry, resume, close, and manual re-test', async () => {
  const workDir = mkdtempSync(join(tmpdir(), 'cozy-watch-lifecycle-'))
  const semver = createStubSemver()
  const gh = createFakeGitHub()
  const manifest = { name: 'dsh-cozy-preset', version: '0.2.0', engines: { dsh: '>=0.3.0-rc.1' }, devDependencies: { '@deepseek-ai/dsh-agent': '0.3.0-rc.2' } }
  let activeCommit = commitA

  const writeArtifact = (runner: string, result: Record<string, unknown>) => {
    const dir = join(workDir, 'results', `watch-${runner}`)
    mkdirSync(dir, { recursive: true })
    writeFileSync(join(dir, 'result.json'), JSON.stringify(result) + '\n')
  }

  const fakeCandidateResult = (outcome: string) => ({
    version: '0.3.0-rc.3',
    commit: activeCommit,
    packageName: 'dsh-cozy-preset',
    packageVersion: '0.2.0',
    outcome,
    passed: outcome === 'passed',
    resumedFromCheckpoint: false,
    channels: {
      host: { status: outcome === 'host_blocked' ? 'host_blocked' : 'passed', passed: outcome !== 'host_blocked', checks: [] },
      published: { status: outcome === 'plugin_failed' ? 'plugin_failed' : 'passed', passed: outcome !== 'plugin_failed' && outcome !== 'host_blocked', version: '0.2.0', integrity: null, sha256: 'A'.repeat(64), checks: [] },
      source: { status: outcome === 'host_blocked' ? 'not_run' : 'passed', passed: outcome !== 'host_blocked', commit: activeCommit, sha256: 'B'.repeat(64), checks: [] },
      drift: { status: outcome === 'drift' ? 'drift' : 'passed', passed: outcome !== 'drift' && outcome !== 'host_blocked', checks: [] },
    },
    groups: [{ title: 'Summary', status: outcome, checks: [{ name: 'Mock check', status: outcome, detail: '' }] }],
  })

  try {
    // 1. Initial select -> new issue #1 where Linux passes and Windows fails
    const sel1 = await selectWatchTarget({
      env: { GITHUB_REPOSITORY: 'Error0Function/dsh-cozy-preset', GITHUB_API_URL: 'https://api.example.invalid' },
      workDir,
      semver,
      githubApi: gh.api,
      listTags: async () => '0.2.0\n',
      resolveCommit: async () => activeCommit,
      readSourceManifest: async () => manifest,
      listPublishedDsh: async () => ['0.3.0-rc.2', '0.3.0-rc.3'],
      maxRetries: 2,
    })
    assert.equal(sel1.selected, true)
    assert.equal(sel1.state?.version, '0.3.0-rc.3')
    assert.equal(sel1.state?.attempt, 1)

    writeArtifact('ubuntu-26.04', await runWatchCheck({
      state: sel1.state, workDir, runner: 'ubuntu-26.04', getToolchain: async () => 'linux/x64',
      runCandidate: async () => fakeCandidateResult('passed') as any,
    }))
    writeArtifact('windows-2025', await runWatchCheck({
      state: sel1.state, workDir, runner: 'windows-2025', getToolchain: async () => 'win32/x64',
      runCandidate: async () => fakeCandidateResult('plugin_failed') as any,
    }))

    const rec1 = await reconcileWatchIssue({
      state: sel1.state,
      env: { GITHUB_SERVER_URL: 'https://github.com', GITHUB_REPOSITORY: 'Error0Function/dsh-cozy-preset', GITHUB_RUN_ID: '101' },
      workDir, semver, githubApi: gh.api,
    })
    assert.equal(rec1.overallPassed, false)
    assert.equal(rec1.overallOutcome, 'plugin_failed')
    assert.equal(gh.issues.length, 1)
    assert.equal(gh.issues[0].state, 'open')
    const state1 = parseWatchIssueState(gh.issues[0].body)
    assert.equal(getSourceRecords(state1)[watchSourceKey('0.2.0')]?.attempts, 1)

    // 2. Retry select -> resumes already-passed Linux runner, retries Windows -> passes & closes same Issue #1
    const sel2 = await selectWatchTarget({
      env: {}, workDir, semver, githubApi: gh.api,
      listTags: async () => '0.2.0\n', resolveCommit: async () => activeCommit,
      readSourceManifest: async () => manifest, listPublishedDsh: async () => ['0.3.0-rc.2', '0.3.0-rc.3'],
      maxRetries: 2,
    })
    assert.equal(sel2.selected, true)
    assert.equal(sel2.state?.mode, 'retry')
    assert.equal(sel2.state?.attempt, 2)
    assert.equal(sel2.state?.existingIssue?.number, 1)

    let linuxCandidateCalls = 0
    writeArtifact('ubuntu-26.04', await runWatchCheck({
      state: sel2.state, workDir, runner: 'ubuntu-26.04', getToolchain: async () => 'linux/x64',
      runCandidate: async () => { linuxCandidateCalls++; return fakeCandidateResult('passed') as any },
    }))
    assert.equal(linuxCandidateCalls, 0) // resumed prior passed pass!
    writeArtifact('windows-2025', await runWatchCheck({
      state: sel2.state, workDir, runner: 'windows-2025', getToolchain: async () => 'win32/x64',
      runCandidate: async () => fakeCandidateResult('passed') as any,
    }))

    const rec2 = await reconcileWatchIssue({
      state: sel2.state, env: { GITHUB_SERVER_URL: 'https://github.com', GITHUB_REPOSITORY: 'Error0Function/dsh-cozy-preset', GITHUB_RUN_ID: '102' },
      workDir, semver, githubApi: gh.api, now: () => '2026-12-15T00:00:00.000Z',
    })
    assert.equal(rec2.overallPassed, true)
    assert.equal(rec2.overallOutcome, 'passed')
    assert.equal(gh.issues.length, 1)
    assert.equal(gh.stats().createCalls, 1)
    assert.equal(gh.issues[0].state, 'closed')
    assert.match(gh.comments.at(-1)?.body ?? '', /Closing record: all checks passed/)

    // 3. Scheduled select skips already-verified closed issue on same commit
    const sel3 = await selectWatchTarget({
      env: {}, workDir, semver, githubApi: gh.api,
      listTags: async () => '0.2.0\n', resolveCommit: async () => activeCommit,
      readSourceManifest: async () => manifest, listPublishedDsh: async () => ['0.3.0-rc.2', '0.3.0-rc.3'],
      maxRetries: 2,
    })
    assert.equal(sel3.selected, false)

    // 4. Manual VERIFY_VERSION re-test detects drift on closed issue -> updates and re-opens the SAME Issue #1
    const sel4 = await selectWatchTarget({
      env: { VERIFY_VERSION: '0.3.0-rc.3' }, workDir, semver, githubApi: gh.api,
      listTags: async () => '0.2.0\n', resolveCommit: async () => activeCommit,
      readSourceManifest: async () => manifest, listPublishedDsh: async () => ['0.3.0-rc.2', '0.3.0-rc.3'],
      maxRetries: 2,
    })
    assert.equal(sel4.selected, true)
    assert.equal(sel4.state?.retest, true)
    assert.equal(sel4.state?.existingIssue?.number, 1)
    writeArtifact('ubuntu-26.04', await runWatchCheck({
      state: sel4.state, workDir, runner: 'ubuntu-26.04', getToolchain: async () => 'linux/x64',
      runCandidate: async () => fakeCandidateResult('drift') as any,
    }))
    writeArtifact('windows-2025', await runWatchCheck({
      state: sel4.state, workDir, runner: 'windows-2025', getToolchain: async () => 'win32/x64',
      runCandidate: async () => fakeCandidateResult('passed') as any,
    }))
    const rec4 = await reconcileWatchIssue({
      state: sel4.state, env: { GITHUB_SERVER_URL: 'https://github.com', GITHUB_REPOSITORY: 'Error0Function/dsh-cozy-preset', GITHUB_RUN_ID: '103' },
      workDir, semver, githubApi: gh.api,
    })
    assert.equal(rec4.overallOutcome, 'drift')
    assert.equal(gh.issues.length, 1)
    assert.equal(gh.issues[0].state, 'open')
    assert.equal(gh.issues[0].state_reason, 'reopened')

    // 5. Scheduled tag 0.2.0 on commitA stays verified/skipped independently of main's failure; new commitB starts fresh on same Issue #1
    const sel5 = await selectWatchTarget({
      env: {}, workDir, semver, githubApi: gh.api,
      listTags: async () => '0.2.0\n', resolveCommit: async () => activeCommit,
      readSourceManifest: async () => manifest, listPublishedDsh: async () => ['0.3.0-rc.2', '0.3.0-rc.3'],
      maxRetries: 2,
    })
    assert.equal(sel5.selected, false)

    activeCommit = commitB
    const sel6 = await selectWatchTarget({
      env: {}, workDir, semver, githubApi: gh.api,
      listTags: async () => '0.2.0\n', resolveCommit: async () => activeCommit,
      readSourceManifest: async () => manifest, listPublishedDsh: async () => ['0.3.0-rc.2', '0.3.0-rc.3'],
      maxRetries: 1,
    })
    assert.equal(sel6.selected, true)
    assert.equal(sel6.state?.attempt, 1)
    assert.equal(sel6.state?.existingIssue?.number, 1)
    writeArtifact('ubuntu-26.04', await runWatchCheck({
      state: sel6.state, workDir, runner: 'ubuntu-26.04', getToolchain: async () => 'linux/x64',
      runCandidate: async () => fakeCandidateResult('plugin_failed') as any,
    }))
    writeArtifact('windows-2025', await runWatchCheck({
      state: sel6.state, workDir, runner: 'windows-2025', getToolchain: async () => 'win32/x64',
      runCandidate: async () => fakeCandidateResult('passed') as any,
    }))
    await reconcileWatchIssue({
      state: sel6.state, env: { GITHUB_SERVER_URL: 'https://github.com', GITHUB_REPOSITORY: 'Error0Function/dsh-cozy-preset', GITHUB_RUN_ID: '104' },
      workDir, semver, githubApi: gh.api,
    })
    const sel6Capped = await selectWatchTarget({
      env: {}, workDir, semver, githubApi: gh.api,
      listTags: async () => '0.2.0\n', resolveCommit: async () => activeCommit,
      readSourceManifest: async () => manifest, listPublishedDsh: async () => ['0.3.0-rc.2', '0.3.0-rc.3'],
      maxRetries: 1,
    })
    assert.equal(sel6Capped.selected, false)
  } finally {
    rmSync(workDir, { recursive: true, force: true, maxRetries: 3 })
  }
})

const execFileAsync = promisify(execFile)

test('dsh-watch CLI executes select and issue lifecycle over local HTTP fake GitHub server without real GitHub writes', async () => {
  const scratch = mkdtempSync(join(tmpdir(), 'cozy-watch-cli-'))
  const runnerTemp = join(scratch, 'runner-temp')
  const gh = createFakeGitHub()
  const server = createServer(async (req, res) => {
    const url = new URL(req.url || '/', 'http://127.0.0.1')
    const chunks: Buffer[] = []
    for await (const chunk of req) chunks.push(Buffer.from(chunk))
    const rawBody = Buffer.concat(chunks).toString('utf8')
    const parsedBody = rawBody ? JSON.parse(rawBody) : undefined
    const prefix = '/repos/local/cozy-fixture/'
    const relPath = url.pathname.startsWith(prefix) ? `${url.pathname.slice(prefix.length)}${url.search}` : url.pathname
    try {
      const result = await gh.api(relPath, req.method || 'GET', parsedBody)
      if (typeof result === 'number') {
        res.writeHead(result)
        res.end()
        return
      }
      res.writeHead(200, { 'Content-Type': 'application/json' })
      res.end(JSON.stringify(result))
    } catch (error) {
      res.writeHead(500, { 'Content-Type': 'text/plain' })
      res.end(String(error))
    }
  })
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  const port = (server.address() as { port: number }).port
  const outputPath = join(scratch, 'github-output.txt')
  const summaryPath = join(scratch, 'github-summary.md')
  const cliEnv = {
    ...process.env,
    RUNNER_TEMP: runnerTemp,
    GITHUB_API_URL: `http://127.0.0.1:${port}`,
    GITHUB_SERVER_URL: 'https://example.invalid',
    GITHUB_REPOSITORY: 'local/cozy-fixture',
    GITHUB_RUN_ID: '42',
    GITHUB_OUTPUT: outputPath,
    GITHUB_STEP_SUMMARY: summaryPath,
    WATCH_TOKEN: 'fixture-only-token',
    VERIFY_VERSION: '0.3.0-rc.2',
    COZY_WATCH_OFFLINE_SEMVER: '1',
  }

  try {
    writeFileSync(outputPath, '')
    await execFileAsync(process.execPath, ['scripts/dsh-watch.mjs', 'select'], { cwd: root, env: cliEnv })
    const selectOut = readFileSync(outputPath, 'utf8')
    const stateMatch = /^state=(.+)$/m.exec(selectOut)
    assert.ok(stateMatch, 'select must emit WATCH_STATE output')
    const state = JSON.parse(stateMatch[1])
    assert.equal(state.version, '0.3.0-rc.2')

    const watchWork = join(runnerTemp, 'dsh-watch')
    const writePlatformArtifact = (runner: 'ubuntu-26.04' | 'windows-2025', outcome: 'passed' | 'plugin_failed') => {
      const dir = join(watchWork, 'results', `watch-${runner}`)
      mkdirSync(dir, { recursive: true })
      writeFileSync(join(dir, 'result.json'), JSON.stringify({
        version: state.version,
        commit: state.commit,
        runner,
        toolchain: `${runner}/fixture`,
        outcome,
        passed: outcome === 'passed',
        channels: {
          host: { status: 'passed', passed: true, checks: [] },
          published: { status: outcome, passed: outcome === 'passed', sha256: 'C'.repeat(64), checks: [] },
          source: { status: 'passed', passed: true, sha256: 'D'.repeat(64), checks: [] },
          drift: { status: 'passed', passed: true, checks: [] },
        },
        groups: [{ title: 'Fixture', status: outcome, checks: [{ name: 'Fixture probe', status: outcome, detail: 'fixture' }] }],
      }))
    }
    writePlatformArtifact('ubuntu-26.04', 'passed')
    writePlatformArtifact('windows-2025', 'plugin_failed')
    await execFileAsync(process.execPath, ['scripts/dsh-watch.mjs', 'issue'], {
      cwd: root,
      env: { ...cliEnv, WATCH_STATE: JSON.stringify(state) },
    })
    assert.equal(gh.issues.length, 1)
    assert.equal(gh.issues[0].state, 'open')

    // Re-run via select -> check/download-artifact -> issue with both passing -> updates and closes the SAME Issue #1
    writeFileSync(outputPath, '')
    await execFileAsync(process.execPath, ['scripts/dsh-watch.mjs', 'select'], { cwd: root, env: cliEnv })
    const state2 = JSON.parse((/^state=(.+)$/m.exec(readFileSync(outputPath, 'utf8')) ?? [])[1])
    assert.equal(state2.existingIssue?.number, 1)
    writePlatformArtifact('ubuntu-26.04', 'passed')
    writePlatformArtifact('windows-2025', 'passed')

    await execFileAsync(process.execPath, ['scripts/dsh-watch.mjs', 'issue'], {
      cwd: root,
      env: { ...cliEnv, WATCH_STATE: JSON.stringify(state2) },
    })
    assert.equal(gh.issues.length, 1)
    assert.equal(gh.stats().createCalls, 1)
    assert.equal(gh.issues[0].state, 'closed')
    assert.match(gh.comments.at(-1)?.body ?? '', /Closing record/)
  } finally {
    server.close()
    rmSync(scratch, { recursive: true, force: true, maxRetries: 3 })
  }
})

test('dsh-watch workflow defines bounded retry, force_retest, platform runner tag, and always artifact upload', () => {
  const workflow = readFileSync(join(root, '.github', 'workflows', 'dsh-watch.yml'), 'utf8')
  assert.match(workflow, /force_retest:/)
  assert.match(workflow, /FORCE_RETEST:\s*\$\{\{\s*inputs\.force_retest\s*\}\}/)
  assert.match(workflow, /WATCH_RUNNER:\s*\$\{\{\s*matrix\.runner\s*\}\}/)
  assert.match(workflow, /if:\s*always\(\)/)
  assert.equal(existsSync(join(root, 'scripts', 'dsh-watch.mjs')), true)
  assert.equal(existsSync(join(root, 'scripts', 'dsh-watch-candidate.mjs')), true)
})

test('manual main falls back to latest published npm version with real identity when unreleased, while tagged checks require exact version', async () => {
  const scratch = mkdtempSync(join(tmpdir(), 'cozy-watch-fallback-'))
  const latestPayload = Buffer.from('published-0.1.0-tarball')
  const latestSri = `sha512-${hash('sha512', latestPayload, 'base64')}`

  const server = createServer((req, res) => {
    const port = (server.address() as { port: number }).port
    if (req.url === '/dsh-cozy-preset/0.2.0') {
      res.writeHead(404)
      res.end('Not Found')
      return
    }
    if (req.url === '/dsh-cozy-preset') {
      res.writeHead(200, { 'Content-Type': 'application/json' })
      res.end(JSON.stringify({
        name: 'dsh-cozy-preset',
        'dist-tags': { latest: '0.1.0' },
        versions: {
          '0.1.0': {
            name: 'dsh-cozy-preset',
            version: '0.1.0',
            dist: { tarball: `http://127.0.0.1:${port}/pkg/dsh-cozy-preset-0.1.0.tgz`, integrity: latestSri },
          },
        },
      }))
      return
    }
    if (req.url === '/pkg/dsh-cozy-preset-0.1.0.tgz') {
      res.writeHead(200, { 'Content-Type': 'application/octet-stream' })
      res.end(latestPayload)
      return
    }
    res.writeHead(404)
    res.end()
  })
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  const port = (server.address() as { port: number }).port

  const fetchJson = async (url: string) => {
    const resp = await fetch(url)
    if (!resp.ok) {
      const err = new Error(`HTTP ${resp.status} from ${url}`) as Error & { httpStatus?: number }
      err.httpStatus = resp.status
      throw err
    }
    return resp.json()
  }

  try {
    const commonDeps = {
      scratch,
      commit: commitA,
      version: '0.3.0-rc.3',
      readManifest: async () => ({ name: 'dsh-cozy-preset', version: '0.2.0', devDependencies: { '@deepseek-ai/dsh-agent': '0.3.0-rc.2' } }),
      ensureCli: async () => '/fake/dsh.js',
      copyPtcPatch: async (_v: string, _w: string, target: string) => { writeFileSync(target, '[]\n') },
      fetchPackument: (pkg: string, ver: string) => fetchJson(`http://127.0.0.1:${port}/${pkg}/${ver}`),
      fetchPackageIndex: (pkg: string) => fetchJson(`http://127.0.0.1:${port}/${pkg}`),
      runCommand: async (name: string, _cmd: string, args: string[]) => {
        if (name === 'verify official DSH CLI version') return { code: 0, stdout: '0.3.0-rc.3\n', lines: ['0.3.0-rc.3'] }
        if (name === 'dump official DSH headless config') return { code: 0, stdout: '# == entry\n', lines: ['# == entry'] }
        if (name === 'unpack the source') {
          const outDir = args[args.indexOf('-C') + 1]
          writeFileSync(join(outDir, 'package.json'), JSON.stringify({ name: 'dsh-cozy-preset', version: '0.2.0', devDependencies: { '@deepseek-ai/dsh-agent': '0.3.0-rc.2' } }))
        }
        if (name === 'pack') writeFileSync(args[args.indexOf('--out') + 1], Buffer.from('rebuilt-source-bytes'))
        if (name === 'drift tests') return { code: 0, stdout: 'ok 1 - ptc\n', lines: ['ok 1 - ptc'] }
        return { code: 0, stdout: '', lines: [] }
      },
      probe: async () => ({ configurationExport: { entryCount: 108 }, runtimeLoad: { modesLoaded: ['cozy-solo', 'cozy-lead'] } }),
      maxTransientRetries: 0,
    }

    // Manual main fallback: 0.2.0 unreleased -> uses latest published 0.1.0 and preserves its real identity
    const mainRes = await checkCandidate({ ...commonDeps, source: 'main' })
    assert.equal(mainRes.passed, true)
    assert.equal(mainRes.channels.published.status, 'passed')
    assert.equal(mainRes.channels.published.packageName, 'dsh-cozy-preset')
    assert.equal(mainRes.channels.published.version, '0.1.0')
    assert.equal(mainRes.channels.published.requestedVersion, '0.2.0')
    assert.equal(mainRes.channels.published.usedLatestFallback, true)

    // Scheduled tag 0.2.0: must NOT fall back to 0.1.0 when 0.2.0 itself is missing
    const tagRes = await checkCandidate({ ...commonDeps, source: '0.2.0' })
    assert.equal(tagRes.passed, false)
    assert.equal(tagRes.outcome, 'plugin_failed')
    assert.equal(tagRes.channels.published.status, 'plugin_failed')
    assert.equal(tagRes.channels.published.usedLatestFallback, false)
  } finally {
    server.close()
    rmSync(scratch, { recursive: true, force: true, maxRetries: 3 })
  }
})

test('cross-entry watch reuses one single Issue across manual main, scheduled tag, retry cap, and tag switches with isolated source/commit records', async () => {
  const scratch = mkdtempSync(join(tmpdir(), 'cozy-watch-cross-entry-'))
  const runnerTemp = join(scratch, 'runner-temp')
  const gh = createFakeGitHub()
  const server = createServer(async (req, res) => {
    const url = new URL(req.url || '/', 'http://127.0.0.1')
    const chunks: Buffer[] = []
    for await (const chunk of req) chunks.push(Buffer.from(chunk))
    const rawBody = Buffer.concat(chunks).toString('utf8')
    const parsedBody = rawBody ? JSON.parse(rawBody) : undefined
    const prefix = '/repos/local/cozy-fixture/'
    const relPath = url.pathname.startsWith(prefix) ? `${url.pathname.slice(prefix.length)}${url.search}` : url.pathname
    try {
      const result = await gh.api(relPath, req.method || 'GET', parsedBody)
      if (typeof result === 'number') {
        res.writeHead(result)
        res.end()
        return
      }
      res.writeHead(200, { 'Content-Type': 'application/json' })
      res.end(JSON.stringify(result))
    } catch (error) {
      res.writeHead(500, { 'Content-Type': 'text/plain' })
      res.end(String(error))
    }
  })
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  const port = (server.address() as { port: number }).port
  const semver = createStubSemver()
  const outputPath = join(scratch, 'github-output.txt')
  const summaryPath = join(scratch, 'github-summary.md')
  const baseEnv = {
    ...process.env,
    RUNNER_TEMP: runnerTemp,
    GITHUB_API_URL: `http://127.0.0.1:${port}`,
    GITHUB_SERVER_URL: 'https://example.invalid',
    GITHUB_REPOSITORY: 'local/cozy-fixture',
    GITHUB_RUN_ID: '88',
    GITHUB_OUTPUT: outputPath,
    GITHUB_STEP_SUMMARY: summaryPath,
    WATCH_TOKEN: 'fixture-only-token',
    COZY_WATCH_OFFLINE_SEMVER: '1',
  }

  let currentTags = '0.1.0\n'
  const commitByRef: Record<string, string> = {
    HEAD: commitA,
    'refs/tags/0.1.0': commitA, // intentionally same commit SHA as HEAD to prove source isolation even on identical commit
    'refs/tags/0.2.0': commitB,
  }
  const manifestByCommit: Record<string, Record<string, unknown>> = {
    [commitA]: { name: 'dsh-cozy-preset', version: '0.1.0', engines: { dsh: '>=0.3.0-rc.1' }, devDependencies: { '@deepseek-ai/dsh-agent': '0.3.0-rc.2' } },
    [commitB]: { name: 'dsh-cozy-preset', version: '0.2.0', engines: { dsh: '>=0.3.0-rc.1' }, devDependencies: { '@deepseek-ai/dsh-agent': '0.3.0-rc.2' } },
  }
  const writePlatformResult = (state: any, runner: string, outcome: string, publishedVersion: string) => {
    const dir = join(runnerTemp, 'dsh-watch', 'results', `watch-${runner}`)
    mkdirSync(dir, { recursive: true })
    writeFileSync(join(dir, 'result.json'), JSON.stringify({
      version: state.version,
      commit: state.commit,
      source: state.source,
      runner,
      toolchain: `${runner}/fixture`,
      outcome,
      passed: outcome === 'passed',
      channels: {
        host: { status: 'passed', passed: true, checks: [] },
        published: {
          status: outcome === 'plugin_failed' ? 'plugin_failed' : 'passed',
          passed: outcome !== 'plugin_failed',
          packageName: 'dsh-cozy-preset',
          version: publishedVersion,
          requestedVersion: state.packageVersion,
          usedLatestFallback: state.source === 'main' && publishedVersion !== state.packageVersion,
          sha256: 'E'.repeat(64),
          checks: [],
        },
        source: { status: 'passed', passed: true, sha256: 'F'.repeat(64), checks: [] },
        drift: { status: 'passed', passed: true, checks: [] },
      },
      groups: [{ title: 'Cross-entry', status: outcome, checks: [{ name: 'Probe', status: outcome, detail: '' }] }],
    }))
  }

  try {
    // 1) Manual VERIFY_VERSION on main passes & closes Issue #1
    const selMain = await selectWatchTarget({
      env: { ...baseEnv, VERIFY_VERSION: '0.3.0-rc.3' },
      workDir: join(runnerTemp, 'dsh-watch'),
      semver,
      listTags: async () => currentTags,
      resolveCommit: async (ref: string) => commitByRef[ref],
      readSourceManifest: async (commit: string) => manifestByCommit[commit],
      listPublishedDsh: async () => ['0.3.0-rc.2', '0.3.0-rc.3'],
      maxRetries: 2,
    })
    assert.equal(selMain.selected, true)
    assert.equal(selMain.state?.sourceKey, 'main')
    writePlatformResult(selMain.state, 'ubuntu-26.04', 'passed', '0.1.0')
    writePlatformResult(selMain.state, 'windows-2025', 'passed', '0.1.0')
    const recMain = await reconcileWatchIssue({
      state: selMain.state, env: baseEnv, workDir: join(runnerTemp, 'dsh-watch'), semver,
    })
    assert.equal(recMain.shouldClose, true)
    assert.equal(gh.issues.length, 1)
    assert.equal(gh.issues[0].state, 'closed')

    // 2) Scheduled tag 0.1.0 (even with identical commit SHA!) MUST NOT be skipped due to main's pass
    const selTag010 = await selectWatchTarget({
      env: { ...baseEnv },
      workDir: join(runnerTemp, 'dsh-watch'),
      semver,
      listTags: async () => currentTags,
      resolveCommit: async (ref: string) => commitByRef[ref],
      readSourceManifest: async (commit: string) => manifestByCommit[commit],
      listPublishedDsh: async () => ['0.3.0-rc.2', '0.3.0-rc.3'],
      maxRetries: 1,
    })
    assert.equal(selTag010.selected, true)
    assert.equal(selTag010.state?.sourceKey, 'tag:0.1.0')
    assert.equal(selTag010.state?.existingIssue?.number, 1)
    assert.equal(selTag010.state?.attempt, 1)
    writePlatformResult(selTag010.state, 'ubuntu-26.04', 'passed', '0.1.0')
    writePlatformResult(selTag010.state, 'windows-2025', 'plugin_failed', '0.1.0')
    const recTag010 = await reconcileWatchIssue({
      state: selTag010.state, env: baseEnv, workDir: join(runnerTemp, 'dsh-watch'), semver,
    })
    assert.equal(recTag010.shouldClose, false)
    assert.equal(gh.issues.length, 1)
    assert.equal(gh.stats().createCalls, 1)
    assert.equal(gh.issues[0].state, 'open')
    const afterTag010 = getSourceRecords(parseWatchIssueState(gh.issues[0].body))
    assert.equal(afterTag010.main.passed, true)
    assert.equal(afterTag010['tag:0.1.0'].passed, false)

    // 3) Tag 0.1.0 reached retry cap (1/1); manual main pass on new commitB keeps Issue #1 open while tag:0.1.0 is unresolved
    const selTag010Capped = await selectWatchTarget({
      env: { ...baseEnv },
      workDir: join(runnerTemp, 'dsh-watch'),
      semver,
      listTags: async () => currentTags,
      resolveCommit: async (ref: string) => commitByRef[ref],
      readSourceManifest: async (commit: string) => manifestByCommit[commit],
      listPublishedDsh: async () => ['0.3.0-rc.2', '0.3.0-rc.3'],
      maxRetries: 1,
    })
    assert.equal(selTag010Capped.selected, false)

    commitByRef.HEAD = commitB
    const selMainFix = await selectWatchTarget({
      env: { ...baseEnv, VERIFY_VERSION: '0.3.0-rc.3' },
      workDir: join(runnerTemp, 'dsh-watch'),
      semver,
      listTags: async () => currentTags,
      resolveCommit: async (ref: string) => commitByRef[ref],
      readSourceManifest: async (commit: string) => manifestByCommit[commit],
      listPublishedDsh: async () => ['0.3.0-rc.2', '0.3.0-rc.3'],
      maxRetries: 1,
    })
    assert.equal(selMainFix.selected, true)
    assert.equal(selMainFix.state?.attempt, 1)
    assert.equal(selMainFix.state?.existingIssue?.number, 1)
    writePlatformResult(selMainFix.state, 'ubuntu-26.04', 'passed', '0.1.0')
    writePlatformResult(selMainFix.state, 'windows-2025', 'passed', '0.1.0')
    const recMainFix = await reconcileWatchIssue({
      state: selMainFix.state, env: baseEnv, workDir: join(runnerTemp, 'dsh-watch'), semver,
    })
    assert.equal(recMainFix.shouldClose, false)
    assert.equal(gh.issues.length, 1)
    assert.equal(gh.issues[0].state, 'open')

    // 4) Switching to new tag 0.2.0 starts fresh at attempt 1 on SAME Issue #1 (never masked by 0.1.0 retry cap or main) and closes it on pass
    currentTags = '0.1.0\n0.2.0\n'
    const selTag020 = await selectWatchTarget({
      env: { ...baseEnv },
      workDir: join(runnerTemp, 'dsh-watch'),
      semver,
      listTags: async () => currentTags,
      resolveCommit: async (ref: string) => commitByRef[ref],
      readSourceManifest: async (commit: string) => manifestByCommit[commit],
      listPublishedDsh: async () => ['0.3.0-rc.2', '0.3.0-rc.3'],
      maxRetries: 1,
    })
    assert.equal(selTag020.selected, true)
    assert.equal(selTag020.state?.sourceKey, 'tag:0.2.0')
    assert.equal(selTag020.state?.attempt, 1)
    assert.equal(selTag020.state?.existingIssue?.number, 1)
    writePlatformResult(selTag020.state, 'ubuntu-26.04', 'passed', '0.2.0')
    writePlatformResult(selTag020.state, 'windows-2025', 'passed', '0.2.0')
    const recTag020 = await reconcileWatchIssue({
      state: selTag020.state, env: baseEnv, workDir: join(runnerTemp, 'dsh-watch'), semver,
    })
    assert.equal(recTag020.shouldClose, true)
    assert.equal(gh.issues.length, 1)
    assert.equal(gh.stats().createCalls, 1)
    assert.equal(gh.issues[0].state, 'closed')
    const finalSources = getSourceRecords(parseWatchIssueState(gh.issues[0].body))
    assert.equal(finalSources.main.passed, true)
    assert.equal(finalSources['tag:0.1.0'].passed, false)
    assert.equal(finalSources['tag:0.2.0'].passed, true)
  } finally {
    server.close()
    rmSync(scratch, { recursive: true, force: true, maxRetries: 3 })
  }
})
