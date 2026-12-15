import { hash } from 'node:crypto'
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, writeFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { parseArgs } from 'node:util'
import { dshCliDir, fetchDsh, log, read, run, sanitizeDiagnosticText } from './commands.mjs'
import { compareSemver } from './dsh-versions.mjs'
import { probeArchive } from './native.mjs'

export const baselinePackage = '@deepseek-ai/dsh-agent'
export const WATCH_STATUSES = ['passed', 'not_run', 'host_blocked', 'drift', 'plugin_failed']
const DEFAULT_REGISTRY = 'https://registry.npmjs.org'
const DEFAULT_MAX_RETRIES = 2

const sha256Hex = (bytes) => hash('sha256', bytes).toUpperCase()
const cleanDetail = (error) => sanitizeDiagnosticText(error instanceof Error ? error.message : String(error ?? ''))

function isTransientNetworkError(error) {
  const status = error?.httpStatus
  if (typeof status === 'number') return status === 408 || status === 429 || status >= 500
  const msg = error instanceof Error ? error.message : String(error ?? '')
  return /timed?\s*out|ECONNRESET|ECONNREFUSED|ENOTFOUND|EAI_AGAIN|ETIMEDOUT|fetch failed|HTTP (?:408|429|5\d\d)\b/i.test(msg)
}

export async function withBoundedRetry(label, fn, { maxRetries = DEFAULT_MAX_RETRIES, baseDelayMs = 200, retryWhen = isTransientNetworkError } = {}) {
  let attempt = 0
  while (true) {
    attempt++
    try {
      return { value: await fn(attempt), attempts: attempt }
    } catch (error) {
      if (attempt > maxRetries || !retryWhen(error)) {
        if (error && typeof error === 'object') error.attempts = attempt
        throw error
      }
      log(`Retrying ${label} after transient failure (${attempt}/${maxRetries}): ${cleanDetail(error)}`)
      await new Promise((resolveWait) => setTimeout(resolveWait, baseDelayMs * attempt))
    }
  }
}

function channelStatus(checks, failureStatus = 'plugin_failed') {
  if (!checks.length) return 'not_run'
  if (checks.some((c) => c.status === 'host_blocked')) return 'host_blocked'
  if (checks.some((c) => c.status === 'plugin_failed')) return 'plugin_failed'
  if (checks.some((c) => c.status === 'drift')) return 'drift'
  if (checks.some((c) => c.status === 'not_run')) return 'not_run'
  if (checks.every((c) => c.status === 'passed')) return 'passed'
  return failureStatus
}

export function classifyOutcome({ host, published, source, drift }) {
  const hostStatus = channelStatus(host, 'host_blocked')
  if (hostStatus === 'host_blocked') return 'host_blocked'
  const checks = [...published, ...source, ...drift]
  if (checks.some((c) => c.status === 'host_blocked')) return 'host_blocked'
  if (checks.some((c) => c.status === 'plugin_failed')) return 'plugin_failed'
  if (checks.some((c) => c.status === 'drift')) return 'drift'
  if (checks.some((c) => c.status === 'not_run')) return 'not_run'
  return checks.every((c) => c.status === 'passed') ? 'passed' : 'plugin_failed'
}

async function runCheck(checks, name, failureStatus, fn) {
  log(`Check: ${name}`)
  try {
    const result = await fn()
    const detail = result && typeof result === 'object' && 'detail' in result ? String(result.detail ?? '') : ''
    checks.push({ name, status: 'passed', detail })
    return { ok: true, value: result }
  } catch (error) {
    const detail = cleanDetail(error)
    log(`Check failed [${failureStatus}]: ${name}: ${detail}`)
    checks.push({ name, status: failureStatus, detail })
    return { ok: false, error }
  }
}

async function defaultFetchJson(url, options) {
  const response = await fetch(url, { signal: AbortSignal.timeout(30_000), ...options })
  if (!response.ok) {
    const err = new Error(`HTTP ${response.status} from ${url}`)
    err.httpStatus = response.status
    throw err
  }
  return response.json()
}

async function defaultDownloadBytes(url) {
  const response = await fetch(url, { signal: AbortSignal.timeout(120_000) })
  if (!response.ok) {
    const err = new Error(`Download ${url}: HTTP ${response.status}`)
    err.httpStatus = response.status
    throw err
  }
  return Buffer.from(await response.arrayBuffer())
}

function assertSriIntegrity(bytes, integrity, shasum) {
  if (integrity) {
    const parts = String(integrity).trim().split(/\s+/)
    let matched = false
    for (const token of parts) {
      const m = /^(sha512|sha384|sha256)-([A-Za-z0-9+/=]+)$/.exec(token)
      if (!m) continue
      if (hash(m[1], bytes, 'base64') === m[2]) {
        matched = true
        break
      }
    }
    if (!matched) throw new Error(`Tarball integrity check failed (expected ${integrity})`)
    return
  }
  if (shasum) {
    if (hash('sha1', bytes) !== shasum) throw new Error(`Tarball SHA-1 shasum mismatch (expected ${shasum})`)
    return
  }
  throw new Error('Published package metadata is missing dist.integrity and dist.shasum')
}

function defaultFetchPackument(packageName, version, registry = DEFAULT_REGISTRY) {
  return defaultFetchJson(`${registry}/${encodeURIComponent(packageName)}/${encodeURIComponent(version)}`)
}

function defaultFetchPackageIndex(packageName, registry = DEFAULT_REGISTRY) {
  return defaultFetchJson(`${registry}/${encodeURIComponent(packageName)}`)
}

function pickLatestPublishedFromIndex(index, packageName) {
  const versions = index?.versions
  if (!versions || typeof versions !== 'object') return undefined
  const latestTag = index?.['dist-tags']?.latest
  if (typeof latestTag === 'string' && versions[latestTag]) return versions[latestTag]
  const sorted = Object.keys(versions).sort((a, b) => {
    try { return compareSemver(b, a) } catch { return b.localeCompare(a) }
  })
  const chosen = sorted[0]
  return chosen ? versions[chosen] : undefined
}

function isNotFoundError(error) {
  if (error?.httpStatus === 404) return true
  const msg = error instanceof Error ? error.message : String(error ?? '')
  return /\bHTTP 404\b/i.test(msg)
}

async function resolvePublishedMetadata({ packageName, packageVersion, allowPublishedFallback, fetchPackument, fetchPackageIndex, maxTransientRetries }) {
  try {
    const { value: meta, attempts } = await withBoundedRetry(
      `read npm metadata for ${packageName}@${packageVersion}`,
      () => fetchPackument(packageName, packageVersion),
      { maxRetries: maxTransientRetries },
    )
    return { meta, attempts, usedLatestFallback: false }
  } catch (error) {
    if (!allowPublishedFallback || !isNotFoundError(error)) throw error
    const { value: index, attempts: indexAttempts } = await withBoundedRetry(
      `read npm package index for ${packageName}`,
      () => fetchPackageIndex(packageName),
      { maxRetries: maxTransientRetries },
    )
    const latestMeta = pickLatestPublishedFromIndex(index, packageName)
    if (!latestMeta) {
      throw new Error(`No published npm version available for ${packageName} (${packageVersion} unreleased)`)
    }
    return {
      meta: latestMeta,
      attempts: (error?.attempts ?? 1) + indexAttempts,
      usedLatestFallback: true,
    }
  }
}

async function defaultCopyPtcPatch(version, workDir, target, { runCommand, downloadBytes, fetchPackument = defaultFetchPackument, maxTransientRetries }) {
  const cli = join(dshCliDir(version), 'node_modules', '@deepseek-ai', 'dsh')
  if (existsSync(cli)) {
    const installed = join(dirname(realpathSync(cli)), 'dsh-web-app')
    const patch = join(installed, 'presets', 'ptc.patch.yml')
    const manifest = join(installed, 'package.json')
    if (existsSync(patch) && existsSync(manifest) && JSON.parse(readFileSync(manifest, 'utf8')).version === version) {
      copyFileSync(patch, target)
      return log(`Read the PTC patch from the installed DSH CLI: ${patch}`)
    }
  }
  log('The installed DSH CLI has no matching PTC patch; downloading @deepseek-ai/dsh-web-app')
  const { value: meta } = await withBoundedRetry(
    `fetch @deepseek-ai/dsh-web-app@${version} metadata`,
    () => fetchPackument('@deepseek-ai/dsh-web-app', version),
    { maxRetries: maxTransientRetries },
  )
  const url = meta?.dist?.tarball
  if (typeof url !== 'string' || !/^https?:\/\//.test(url)) throw new Error(`Unexpected tarball address: ${url}`)
  const { value: bytes } = await withBoundedRetry(
    `download @deepseek-ai/dsh-web-app@${version}`,
    () => downloadBytes(url),
    { maxRetries: maxTransientRetries },
  )
  assertSriIntegrity(bytes, meta?.dist?.integrity, meta?.dist?.shasum)
  const tgz = join(workDir, 'dsh-web-app.tgz')
  writeFileSync(tgz, bytes)
  await runCommand('extract the PTC patch', 'tar', ['-xf', tgz, '-C', workDir, 'package/presets/ptc.patch.yml'], { cwd: workDir })
  copyFileSync(join(workDir, 'package', 'presets', 'ptc.patch.yml'), target)
}

export async function verifyOfficialHost({
  version,
  workDir,
  ptcPatch,
  env,
  cliBin,
  ensureCli = fetchDsh,
  runCommand = run,
  fetchPackument = defaultFetchPackument,
  downloadBytes = defaultDownloadBytes,
  copyPtcPatch = defaultCopyPtcPatch,
  maxTransientRetries = DEFAULT_MAX_RETRIES,
}) {
  const checks = []
  let resolvedCli = cliBin
  const cliOk = await runCheck(checks, 'Official DSH CLI version', 'host_blocked', async () => {
    if (!resolvedCli) {
      const { value } = await withBoundedRetry(`fetch DSH CLI ${version}`, () => ensureCli(version), { maxRetries: maxTransientRetries })
      resolvedCli = value
    }
    const out = await runCommand('verify official DSH CLI version', process.execPath, [resolvedCli, '--version'], {
      cwd: workDir, env, capture: true, echo: false,
    })
    const actual = out.stdout.trim()
    if (actual !== version) throw new Error(`Expected DSH CLI ${version}, got ${actual || '(empty)'}`)
    return { detail: `cli=${actual}` }
  })

  if (!cliOk.ok) {
    checks.push(
      { name: 'Official DSH host config dump', status: 'not_run', detail: 'DSH CLI unavailable' },
      { name: 'Official PTC declaration', status: 'not_run', detail: 'DSH CLI unavailable' },
    )
    return { checks, cliBin: resolvedCli, ptcReady: false, status: 'host_blocked' }
  }

  const hostHome = join(workDir, 'host-preflight-home')
  mkdirSync(hostHome, { recursive: true })
  await runCheck(checks, 'Official DSH host config dump', 'host_blocked', async () => {
    const out = await runCommand('dump official DSH headless config', process.execPath, [resolvedCli, '--profile', 'headless', '--dump-config'], {
      cwd: workDir,
      env: { ...env, DSH_HOME: hostHome, DSH_TELEMETRY_DISABLED: '1' },
      capture: true,
      echo: false,
    })
    if (!out.stdout.trim()) throw new Error('Official DSH --dump-config returned empty output')
    return { detail: 'headless host booted' }
  })

  const ptcOk = await runCheck(checks, 'Official PTC declaration', 'host_blocked', async () => {
    await copyPtcPatch(version, workDir, ptcPatch, { runCommand, downloadBytes, fetchPackument, maxTransientRetries })
    if (!existsSync(ptcPatch)) throw new Error('Official ptc.patch.yml was not extracted')
    return { detail: `ptc=${version}` }
  })

  const status = channelStatus(checks, 'host_blocked')
  return { checks, cliBin: resolvedCli, ptcReady: ptcOk.ok && status === 'passed', status }
}

export async function verifyPublishedPackage({
  packageName,
  packageVersion,
  targetDshVersion,
  workDir,
  allowPublishedFallback = false,
  fetchPackument = defaultFetchPackument,
  fetchPackageIndex = defaultFetchPackageIndex,
  downloadBytes = defaultDownloadBytes,
  probe = probeArchive,
  maxTransientRetries = DEFAULT_MAX_RETRIES,
}) {
  const checks = []
  let resolvedName = packageName
  let resolvedVersion = packageVersion
  let usedLatestFallback = false
  let sha256 = null
  let integrity = null
  let tarballUrl = null
  let attempts = 0

  const archivePath = join(workDir, 'published.tgz')
  const fetched = await runCheck(checks, `Download & verify original npm package (${packageName}@${packageVersion})`, 'plugin_failed', async () => {
    const resolved = await resolvePublishedMetadata({
      packageName, packageVersion, allowPublishedFallback, fetchPackument, fetchPackageIndex, maxTransientRetries,
    })
    attempts += resolved.attempts
    usedLatestFallback = resolved.usedLatestFallback
    const meta = resolved.meta
    if (!meta || meta.name !== packageName || typeof meta.version !== 'string' || !meta.version) {
      throw new Error(`Unexpected npm metadata for ${packageName}@${packageVersion}`)
    }
    if (!usedLatestFallback && meta.version !== packageVersion) {
      throw new Error(`Unexpected npm version ${meta.version} (expected ${packageVersion})`)
    }
    resolvedName = meta.name
    resolvedVersion = meta.version
    tarballUrl = meta.dist?.tarball
    integrity = meta.dist?.integrity ?? null
    if (typeof tarballUrl !== 'string' || !/^https?:\/\//.test(tarballUrl)) {
      throw new Error(`Invalid npm tarball URL for ${resolvedName}@${resolvedVersion}: ${tarballUrl}`)
    }
    const { value: bytes, attempts: dlAttempts } = await withBoundedRetry(
      `download ${resolvedName}@${resolvedVersion} tarball`,
      () => downloadBytes(tarballUrl),
      { maxRetries: maxTransientRetries },
    )
    attempts += dlAttempts - 1
    assertSriIntegrity(bytes, meta.dist?.integrity, meta.dist?.shasum)
    sha256 = sha256Hex(bytes)
    writeFileSync(archivePath, bytes)
    const identityNote = usedLatestFallback
      ? `latest published ${resolvedName}@${resolvedVersion} (${packageVersion} unreleased), `
      : `${resolvedName}@${resolvedVersion}, `
    return { detail: `${identityNote}SHA-256 ${sha256}` }
  })

  if (!fetched.ok) {
    checks.push({
      name: `Official DSH native probe on original package (${targetDshVersion})`,
      status: 'not_run',
      detail: 'Original published tarball unavailable or failed integrity verification',
    })
    return {
      checks,
      status: 'plugin_failed',
      passed: false,
      packageName: resolvedName,
      version: resolvedVersion,
      requestedVersion: packageVersion,
      usedLatestFallback,
      integrity,
      sha256,
      tarballUrl,
      attempts,
    }
  }

  await runCheck(
    checks,
    `Official DSH native probe on original package (${resolvedName}@${resolvedVersion} on ${targetDshVersion})`,
    'plugin_failed',
    async () => {
      const res = await probe(archivePath, targetDshVersion)
      return {
        detail: `${resolvedName}@${resolvedVersion}, entries=${res?.configurationExport?.entryCount ?? '?'}, modes=${(res?.runtimeLoad?.modesLoaded ?? []).join(',')}`,
      }
    },
  )

  const status = channelStatus(checks, 'plugin_failed')
  return {
    checks,
    status,
    passed: status === 'passed',
    packageName: resolvedName,
    version: resolvedVersion,
    requestedVersion: packageVersion,
    usedLatestFallback,
    integrity,
    sha256,
    tarballUrl,
    attempts,
  }
}

function readCheckpoint(file, commit, version, packageVersion, watchSource) {
  if (!file || !existsSync(file)) return undefined
  try {
    const data = JSON.parse(readFileSync(file, 'utf8'))
    if (data?.commit === commit && data?.version === version && data?.packageVersion === packageVersion && data?.watchSource === watchSource) return data
  } catch {
    // Ignore unreadable or stale checkpoints and start cleanly.
  }
  return undefined
}

function writeCheckpoint(file, data) {
  if (!file) return
  mkdirSync(dirname(file), { recursive: true })
  writeFileSync(file, JSON.stringify(data, null, 2) + '\n')
}

function defaultReadManifest(commit, sourceCwd = process.cwd()) {
  return read('read source package.json', 'git', ['show', `${commit}:package.json`], { cwd: sourceCwd }).then(JSON.parse)
}

export async function checkCandidate({
  scratch,
  commit,
  version,
  source = 'main',
  packageName: explicitPkgName,
  packageVersion: explicitPkgVersion,
  allowPublishedFallback = source === 'main',
  checkpointFile,
  retest = false,
  maxTransientRetries = DEFAULT_MAX_RETRIES,
  sourceCwd = process.cwd(),
  cliBin,
  readManifest = defaultReadManifest,
  ensureCli = fetchDsh,
  fetchPackument = defaultFetchPackument,
  fetchPackageIndex = defaultFetchPackageIndex,
  downloadBytes = defaultDownloadBytes,
  copyPtcPatch = defaultCopyPtcPatch,
  runCommand = run,
  probe = probeArchive,
}) {
  const candidate = mkdtempSync(join(scratch, 'version-'))
  const sourcePath = join(candidate, 'src')
  mkdirSync(sourcePath)
  const ptcPatch = join(candidate, 'ptc.patch.yml')
  const env = {
    ...process.env,
    DSH_HOME: join(candidate, 'home'),
    DSH_TELEMETRY_DISABLED: '1',
    COZY_WATCH_PTC_PATCH: ptcPatch,
  }
  const sourceArchive = join(candidate, 'dsh-cozy-preset.tgz')
  const manifest = await readManifest(commit, sourceCwd)
  const packageName = explicitPkgName ?? manifest.name
  const packageVersion = explicitPkgVersion ?? manifest.version
  const checkpoint = retest ? undefined : readCheckpoint(checkpointFile, commit, version, packageVersion, source)
  let resumedFromCheckpoint = false

  // 1. Official DSH host preflight FIRST.
  let hostResult
  if (checkpoint?.host?.status === 'passed') {
    await copyPtcPatch(version, candidate, ptcPatch, { runCommand, downloadBytes, fetchPackument, maxTransientRetries }).catch(() => undefined)
    if (existsSync(ptcPatch)) {
      hostResult = { ...checkpoint.host, ptcReady: true, cliBin: checkpoint.cliBin }
      resumedFromCheckpoint = true
    }
  }
  if (!hostResult) {
    hostResult = await verifyOfficialHost({
      version,
      workDir: candidate,
      ptcPatch,
      env,
      cliBin,
      ensureCli,
      runCommand,
      fetchPackument,
      downloadBytes,
      copyPtcPatch,
      maxTransientRetries,
    })
    writeCheckpoint(checkpointFile, { ...checkpoint, commit, version, packageVersion, watchSource: source, host: hostResult, cliBin: hostResult.cliBin })
  }

  if (hostResult.status !== 'passed') {
    const reason = hostResult.checks.find((c) => c.status === 'host_blocked')?.detail || 'Official DSH host failed preflight'
    const publishedChecks = [{ name: `Verify original public npm package (${packageName}@${packageVersion})`, status: 'not_run', detail: `Host blocked: ${reason}` }]
    const sourceChecks = [{ name: 'Source rebuild and native probe', status: 'not_run', detail: `Host blocked: ${reason}` }]
    const driftChecks = [{ name: 'Upstream drift tests', status: 'not_run', detail: `Host blocked: ${reason}` }]
    const outcome = classifyOutcome({ host: hostResult.checks, published: publishedChecks, source: sourceChecks, drift: driftChecks })
    return {
      version, commit, source, packageName, packageVersion, outcome, passed: false, resumedFromCheckpoint,
      channels: {
        host: { status: hostResult.status, passed: false, checks: hostResult.checks },
        published: {
          status: 'not_run', passed: false, packageName, version: packageVersion,
          requestedVersion: packageVersion, usedLatestFallback: false, integrity: null, sha256: null, checks: publishedChecks,
        },
        source: { status: 'not_run', passed: false, commit, sha256: null, checks: sourceChecks },
        drift: { status: 'not_run', passed: false, checks: driftChecks },
      },
      groups: [
        { title: 'Official DSH host', status: hostResult.status, checks: hostResult.checks },
        { title: 'Original public npm package', status: 'not_run', checks: publishedChecks },
        { title: 'Source rebuild', status: 'not_run', checks: sourceChecks },
        { title: 'Drift checks', status: 'not_run', checks: driftChecks },
      ],
    }
  }

  // 2. Independently verify the original public npm package (never masked by source rebuild pass).
  let publishedResult
  if (checkpoint?.published?.status === 'passed') {
    publishedResult = checkpoint.published
    resumedFromCheckpoint = true
  } else {
    publishedResult = await verifyPublishedPackage({
      packageName, packageVersion, targetDshVersion: version, workDir: candidate,
      allowPublishedFallback, fetchPackument, fetchPackageIndex, downloadBytes, probe, maxTransientRetries,
    })
    writeCheckpoint(checkpointFile, {
      ...readCheckpoint(checkpointFile, commit, version, packageVersion, source),
      commit, version, packageVersion, watchSource: source, host: hostResult, cliBin: hostResult.cliBin, published: publishedResult,
    })
  }

  // 3. Independently verify source rebuild (always runs when host is healthy so both signals are known).
  let sourceResult = checkpoint?.source?.status === 'passed' ? checkpoint.source : undefined
  let driftChecks = checkpoint?.drift?.status === 'passed' ? checkpoint.drift.checks : undefined
  if (sourceResult && driftChecks) {
    resumedFromCheckpoint = true
  } else {
    const sourceChecks = []
    let sourceSha256 = null
    const options = { cwd: sourcePath, env }
    const prepared = await runCheck(sourceChecks, 'Prepare source and install dependencies', 'plugin_failed', async () => {
      const sourceTar = join(candidate, 'source.tar')
      await runCommand('export the source', 'git', ['archive', '--format=tar', `--output=${sourceTar}`, commit], { cwd: sourceCwd, env })
      await runCommand('unpack the source', 'tar', ['-xf', sourceTar, '-C', sourcePath], { env })
      const manifestPath = join(sourcePath, 'package.json')
      const pkg = JSON.parse(readFileSync(manifestPath, 'utf8'))
      for (const key of Object.keys(pkg.devDependencies ?? {})) {
        if (key.startsWith('@deepseek-ai/dsh-')) pkg.devDependencies[key] = version
      }
      writeFileSync(manifestPath, JSON.stringify(pkg, null, 2) + '\n')
      await runCommand(
        'install dependencies',
        'pnpm',
        ['install', '--no-frozen-lockfile', '--config.virtual-store-dir-max-length=48', '--config.minimum-release-age=0'],
        options,
      )
    })

    if (prepared.ok) {
      await runCheck(sourceChecks, 'Type check and build', 'plugin_failed', () => runCommand('type check and build', 'pnpm', ['typecheck'], { ...options, capture: true }))
      await runCheck(sourceChecks, 'Behavior tests', 'plugin_failed', () => runCommand('behavior tests', 'pnpm', ['test:behavior'], { ...options, capture: true }))
      const packed = await runCheck(sourceChecks, 'Pack source candidate', 'plugin_failed', () => runCommand('pack', 'pnpm', ['pack', '--out', sourceArchive], options))
      if (packed.ok) {
        await runCheck(sourceChecks, `Official DSH native probe on rebuilt source (${version})`, 'plugin_failed', async () => {
          sourceSha256 = sha256Hex(readFileSync(sourceArchive))
          const res = await probe(sourceArchive, version)
          return { detail: `SHA-256 ${sourceSha256}, entries=${res?.configurationExport?.entryCount ?? '?'}` }
        })
      } else {
        sourceChecks.push({ name: `Official DSH native probe on rebuilt source (${version})`, status: 'not_run', detail: 'Packing failed' })
      }

      driftChecks = []
      const { lines, code } = await runCommand('drift tests', 'pnpm', ['test:drift'], { ...options, capture: true, echo: false, allowFailure: true })
      let testFailures = 0
      for (const line of lines) {
        const match = /^(ok|not ok) [0-9]+ - (.+)$/i.exec(line)
        if (!match) continue
        const passed = match[1].toLowerCase() === 'ok'
        driftChecks.push({ name: match[2], status: passed ? 'passed' : 'drift', detail: passed ? '' : `Contract drift in ${match[2]}` })
        if (!passed) testFailures++
      }
      if (driftChecks.length === 0 || (code !== 0 && testFailures === 0)) {
        driftChecks.push({ name: 'Run drift tests', status: 'drift', detail: `Drift tests failed (exit code ${code})` })
      }
    } else {
      sourceChecks.push({ name: 'Remaining source checks', status: 'not_run', detail: 'Source preparation or dependency install failed' })
      driftChecks = [{ name: 'Upstream drift tests', status: 'not_run', detail: 'Dependency install failed' }]
    }

    const sourceStatus = channelStatus(sourceChecks, 'plugin_failed')
    sourceResult = { status: sourceStatus, passed: sourceStatus === 'passed', commit, sha256: sourceSha256, checks: sourceChecks }
    const driftStatus = channelStatus(driftChecks, 'drift')
    writeCheckpoint(checkpointFile, {
      commit, version, packageVersion, watchSource: source, host: hostResult, cliBin: hostResult.cliBin,
      published: publishedResult, source: sourceResult, drift: { status: driftStatus, passed: driftStatus === 'passed', checks: driftChecks },
    })
  }

  const driftStatus = channelStatus(driftChecks, 'drift')
  const outcome = classifyOutcome({
    host: hostResult.checks,
    published: publishedResult.checks,
    source: sourceResult.checks,
    drift: driftChecks,
  })
  const groups = [
    { title: 'Official DSH host', status: hostResult.status, checks: hostResult.checks },
    { title: 'Original public npm package', status: publishedResult.status, checks: publishedResult.checks },
    { title: 'Source rebuild', status: sourceResult.status, checks: sourceResult.checks },
    { title: 'Drift checks', status: driftStatus, checks: driftChecks },
  ]
  return {
    version,
    commit,
    source,
    packageName,
    packageVersion,
    outcome,
    passed: outcome === 'passed',
    resumedFromCheckpoint,
    channels: {
      host: { status: hostResult.status, passed: hostResult.status === 'passed', checks: hostResult.checks },
      published: publishedResult,
      source: sourceResult,
      drift: { status: driftStatus, passed: driftStatus === 'passed', checks: driftChecks },
    },
    groups,
  }
}

if (import.meta.main) {
  const names = ['scratch', 'commit', 'version']
  const { values } = parseArgs({
    options: {
      ...Object.fromEntries(names.map((name) => [name, { type: 'string' }])),
      source: { type: 'string', default: 'main' },
      checkpoint: { type: 'string' },
      retest: { type: 'boolean', default: false },
    },
  })
  if (names.some((name) => !values[name])) {
    throw new Error('Usage: node scripts/dsh-watch-candidate.mjs --scratch <dir> --commit <sha> --version <DSH version> [--source <main|tag>] [--checkpoint <file>] [--retest]')
  }
  values.scratch = resolve(values.scratch)
  console.log(JSON.stringify(await checkCandidate({
    scratch: values.scratch,
    commit: values.commit,
    version: values.version,
    source: values.source,
    checkpointFile: values.checkpoint ? resolve(values.checkpoint) : undefined,
    retest: values.retest,
  })))
}
