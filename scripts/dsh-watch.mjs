import { appendFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { tmpdir, version as osVersion } from 'node:os'
import { join, resolve } from 'node:path'
import { log, read, run, sanitizeDiagnosticText } from './commands.mjs'
import { baselinePackage, checkCandidate, classifyOutcome } from './dsh-watch-candidate.mjs'
import { compareSemver } from './dsh-versions.mjs'

export const WATCH_LABEL = 'dsh-version-watch'
export const DEFAULT_MAX_RETRIES = 3
export const platforms = [
  ['ubuntu-26.04', 'linux', 'x64'],
  ['windows-2025', 'win32', 'x64'],
]

const STATE_MARKER_RE = /<!--\s*cozy-dsh-watch:(\{[\s\S]*?\})\s*-->/

export const watchSourceKey = (source) => (source === 'main' ? 'main' : `tag:${source}`)
export const watchIssueTitle = (version) => `DSH ${version}`

function summary(text, echo = false, env = process.env) {
  if (env.GITHUB_STEP_SUMMARY) appendFileSync(env.GITHUB_STEP_SUMMARY, `${text}\n`)
  if (echo || !env.GITHUB_STEP_SUMMARY) console.log(text)
}

function output(name, value, env = process.env) {
  if (env.GITHUB_OUTPUT) appendFileSync(env.GITHUB_OUTPUT, `${name}=${value}\n`)
  log(`${name}=${value}`)
}

function createGithubClient(env = process.env) {
  const token = env.WATCH_TOKEN
  if (env === process.env) delete process.env.WATCH_TOKEN
  if (!env.GITHUB_API_URL || !env.GITHUB_REPOSITORY) {
    throw new Error('Missing GITHUB_API_URL or GITHUB_REPOSITORY for watch GitHub client')
  }
  const repo = `${env.GITHUB_API_URL}/repos/${env.GITHUB_REPOSITORY}`
  const headers = {
    ...(token ? { Authorization: `Bearer ${token}` } : {}),
    Accept: 'application/vnd.github+json',
    'X-GitHub-Api-Version': '2022-11-28',
  }
  return async (path, method = 'GET', body) => {
    const response = await fetch(`${repo}/${path}`, {
      method,
      headers: body === undefined ? headers : { ...headers, 'Content-Type': 'application/json; charset=utf-8' },
      body: body === undefined ? undefined : JSON.stringify(body),
      signal: AbortSignal.timeout(30_000),
    })
    if (path === `labels/${WATCH_LABEL}` && method === 'GET') {
      await response.body?.cancel()
      return response.status
    }
    if (!response.ok) throw new Error(`GitHub ${method} ${path}: HTTP ${response.status} ${await response.text()}`)
    return response.status === 204 ? undefined : response.json()
  }
}

export function parseWatchIssueState(body) {
  if (typeof body !== 'string') return undefined
  const match = STATE_MARKER_RE.exec(body)
  if (!match) return undefined
  try {
    const parsed = JSON.parse(match[1])
    return parsed && typeof parsed === 'object' ? parsed : undefined
  } catch {
    return undefined
  }
}

export function getSourceRecords(state) {
  if (!state || typeof state !== 'object') return {}
  if (state.sources && typeof state.sources === 'object') return { ...state.sources }
  if (typeof state.source === 'string' && state.source) {
    const key = state.sourceKey || watchSourceKey(state.source)
    return {
      [key]: {
        source: state.source,
        sourceKey: key,
        commit: state.commit,
        packageName: state.packageName,
        packageVersion: state.packageVersion,
        attempts: state.attempts ?? 1,
        maxRetries: state.maxRetries ?? DEFAULT_MAX_RETRIES,
        outcome: state.outcome ?? (state.passed ? 'passed' : 'plugin_failed'),
        passed: Boolean(state.passed),
        closedAt: state.closedAt ?? null,
        platforms: state.platforms ?? {},
      },
    }
  }
  return {}
}

function formatChecks(checks) {
  return checks.map(({ name, status, detail }) => {
    let text = String(detail ?? '').replace(/[\r\n]+/g, ' ')
    if (text.length > 500) text = text.slice(0, 500) + '…'
    return `- ${name} — ${status}${text ? ` (${text})` : ''}`
  })
}

function createBuiltInSemver() {
  const parse = (v) => {
    const m = /^(\d+)\.(\d+)\.(\d+)(?:-([0-9A-Za-z.-]+))?(?:\+([0-9A-Za-z.-]+))?$/.exec(String(v ?? ''))
    if (!m) return null
    return {
      major: Number(m[1]),
      minor: Number(m[2]),
      patch: Number(m[3]),
      prerelease: m[4] ? m[4].split('.').map((p) => (/^\d+$/.test(p) ? Number(p) : p)) : [],
      build: m[5] ? m[5].split('.') : [],
      version: `${m[1]}.${m[2]}.${m[3]}${m[4] ? `-${m[4]}` : ''}`,
    }
  }
  const stripBuild = (v) => String(v).split('+')[0]
  const cmp = (a, b) => compareSemver(stripBuild(a), stripBuild(b))
  return {
    parse,
    gt: (a, b) => cmp(a, b) > 0,
    sort: (list) => [...list].sort(cmp),
    rsort: (list) => [...list].sort((a, b) => cmp(b, a)),
    validRange: (r) => typeof r === 'string' && /^>=\s*[^\s]+$/.test(r),
    satisfies: (v, r) => typeof r === 'string' && /^>=\s*([^\s]+)$/.test(r) && cmp(v, r.replace(/^>=\s*/, '')) >= 0,
  }
}

async function loadSemver(workDir, env = process.env) {
  if (env.COZY_WATCH_OFFLINE_SEMVER === '1') return createBuiltInSemver()
  const req = createRequire(import.meta.url)
  try {
    return req('semver')
  } catch {
    // Fall through to isolated install inside workDir.
  }
  const dir = join(workDir, 'semver')
  if (!existsSync(join(dir, 'node_modules', 'semver'))) {
    mkdirSync(dir, { recursive: true })
    writeFileSync(join(dir, 'package.json'), '{ "private": true }\n')
    await run('install semver', 'pnpm', ['add', 'semver@7.7.4', '--ignore-scripts'], { cwd: dir })
  }
  return createRequire(join(dir, 'package.json'))('semver')
}

function issueVersionFromRecord(issue, state) {
  if (typeof state?.version === 'string' && state.version) return state.version
  const match = /^DSH\s+([^\s·]+)(?:\s+·|$)/.exec(issue?.title ?? '')
  return match ? match[1] : undefined
}

async function fetchTrackedIssues(githubApi) {
  const byVersion = new Map()
  for (let page = 1; ; page++) {
    const issues = await githubApi(`issues?state=all&labels=${WATCH_LABEL}&per_page=100&page=${page}`, 'GET')
    for (const issue of issues) {
      if (!issue || issue.pull_request) continue
      const state = parseWatchIssueState(issue.body)
      const version = issueVersionFromRecord(issue, state)
      if (!version) continue
      const existing = byVersion.get(version)
      if (!existing) {
        byVersion.set(version, { issue, state })
      } else if (existing.issue.state === 'closed' && issue.state === 'open') {
        byVersion.set(version, { issue, state })
      }
    }
    if (issues.length < 100) break
  }
  return byVersion
}

function isExactSemver(semver, value) {
  const parsed = semver.parse(value)
  const build = parsed?.build.length ? `+${parsed.build.join('.')}` : ''
  return Boolean(parsed && parsed.version + build === value)
}

export async function selectWatchTarget({
  env = process.env,
  workDir = join(resolve(env.RUNNER_TEMP || tmpdir()), 'dsh-watch'),
  semver,
  githubApi = createGithubClient(env),
  listTags = () => read('list tags', 'git', ['tag', '--list']),
  resolveCommit = (ref) => read('resolve the source commit', 'git', ['rev-parse', `${ref}^{commit}`]),
  readSourceManifest = (commit) => read('read the source package.json', 'git', ['show', `${commit}:package.json`]).then(JSON.parse),
  listPublishedDsh = () => read('list published DSH versions', 'pnpm', ['view', '@deepseek-ai/dsh', 'versions', '--json']).then(JSON.parse),
  maxRetries = Number.parseInt(env.WATCH_MAX_RETRIES || '', 10) || DEFAULT_MAX_RETRIES,
} = {}) {
  rmSync(workDir, { recursive: true, force: true, maxRetries: 3 })
  mkdirSync(workDir, { recursive: true })
  const verify = env.VERIFY_VERSION?.trim() || ''
  const forceRetest = env.FORCE_RETEST === 'true' || env.FORCE_RETEST === '1'
  const tags = verify ? [] : (await listTags()).split(/\r?\n/).filter(Boolean)
  const skip = (reason) => {
    summary(reason, true, env)
    output('version', '', env)
    return { selected: false, reason }
  }
  if (!verify && !tags.length) return skip('No version tag; skipping the check.')

  const semverLib = semver ?? await loadSemver(workDir, env)
  let ref = 'HEAD'
  let source = 'main'
  if (verify) {
    if (!isExactSemver(semverLib, verify)) throw new Error(`Invalid DSH version: ${verify}`)
  } else {
    const [tag] = semverLib.rsort(tags.filter((v) => isExactSemver(semverLib, v)))
    if (!tag) return skip('No version tag; skipping the check.')
    ref = `refs/tags/${tag}`
    source = tag
  }
  const sourceKey = watchSourceKey(source)

  const commit = await resolveCommit(ref)
  const manifest = await readSourceManifest(commit)
  const baseline = manifest.devDependencies?.[baselinePackage]
  const range = manifest.engines?.dsh
  summary(`Source ${source} (${manifest.name}@${manifest.version}) @ ${commit}, DSH baseline ${baseline}.`, true, env)

  let versions = [verify]
  if (!verify) {
    if (!isExactSemver(semverLib, baseline)) throw new Error(`Invalid DSH baseline: ${baseline}`)
    const published = await listPublishedDsh()
    versions = semverLib.sort(published.filter((version) => semverLib.gt(version, baseline)))
    if (!versions.length) return skip('No published DSH version is newer than the baseline.')
  }

  const trackedByVersion = await fetchTrackedIssues(githubApi)

  let chosen
  for (const version of versions) {
    const found = trackedByVersion.get(version)
    if (!found) {
      chosen = { version, mode: 'new', attempt: 1, retest: false, existingIssue: null, priorPlatforms: {} }
      break
    }

    const { issue, state: priorFullState } = found
    const sourceRecords = getSourceRecords(priorFullState)
    const priorSource = sourceRecords[sourceKey]
    const sameCommit = priorSource?.commit === commit
    const priorAttempts = sameCommit && Number.isInteger(priorSource?.attempts) ? priorSource.attempts : 0
    const sourcePriorPlatforms = sameCommit ? (priorSource?.platforms ?? {}) : {}

    if (verify) {
      const retest = forceRetest || !sameCommit || priorSource?.passed === true
      chosen = {
        version,
        mode: !priorSource ? 'new-source' : (priorSource.passed ? 'retest-passed' : 'retest'),
        attempt: priorAttempts + 1,
        retest,
        existingIssue: { number: issue.number, state: issue.state, url: issue.html_url },
        priorPlatforms: retest ? {} : sourcePriorPlatforms,
      }
      break
    }

    if (priorSource && sameCommit && priorSource.passed === true) {
      summary(`- DSH ${version} (${source}): already verified in #${issue.number}.`, true, env)
      continue
    }

    if (!priorSource || !sameCommit) {
      chosen = {
        version,
        mode: priorSource ? 'retry-new-commit' : 'new-source',
        attempt: 1,
        retest: true,
        existingIssue: { number: issue.number, state: issue.state, url: issue.html_url },
        priorPlatforms: {},
      }
      break
    }

    if (priorAttempts < maxRetries) {
      chosen = {
        version,
        mode: 'retry',
        attempt: priorAttempts + 1,
        retest: false,
        existingIssue: { number: issue.number, state: issue.state, url: issue.html_url },
        priorPlatforms: sourcePriorPlatforms,
      }
      break
    }

    summary(`- DSH ${version} (${source}): open issue #${issue.number} reached retry cap (${priorAttempts}/${maxRetries}) for ${commit.slice(0, 8)}.`, true, env)
  }

  if (!chosen) return skip('Every newer DSH version is already verified or at its retry cap.')

  const statePayload = {
    version: chosen.version,
    commit,
    source,
    sourceKey,
    baseline,
    range,
    packageName: manifest.name,
    packageVersion: manifest.version,
    mode: chosen.mode,
    attempt: chosen.attempt,
    maxRetries,
    retest: chosen.retest,
    existingIssue: chosen.existingIssue,
    priorPlatforms: chosen.priorPlatforms,
  }
  const encoded = JSON.stringify(statePayload)
  writeFileSync(join(workDir, 'state.json'), encoded + '\n')
  if (env.GITHUB_OUTPUT) appendFileSync(env.GITHUB_OUTPUT, `state=${encoded}\n`)
  output('version', chosen.version, env)
  return { selected: true, state: statePayload }
}

export function resolveRunnerName(env = process.env) {
  if (env.WATCH_RUNNER) return env.WATCH_RUNNER
  const found = platforms.find(([, platform, arch]) => process.platform === platform && process.arch === arch)
  if (!found) throw new Error(`Unexpected watch platform ${process.platform}/${process.arch}`)
  return found[0]
}

export async function runWatchCheck({
  state: explicitState,
  env = process.env,
  workDir = join(resolve(env.RUNNER_TEMP || tmpdir()), 'dsh-watch'),
  runner = resolveRunnerName(env),
  runCandidate = checkCandidate,
  getToolchain = async () => `${osVersion()} / ${process.arch}, Node ${process.version}, pnpm ${await read('pnpm version', 'pnpm', ['--version'])}`,
} = {}) {
  mkdirSync(workDir, { recursive: true })
  const currentState = explicitState ?? JSON.parse(env.WATCH_STATE || readFileSync(join(workDir, 'state.json'), 'utf8'))
  const { version, commit, source, range, packageName, packageVersion, retest, priorPlatforms } = currentState
  const toolchain = await getToolchain()
  summary(`Platform ${runner} (${toolchain}, source=${source}).`, true, env)

  const prior = !retest ? priorPlatforms?.[runner] : undefined
  if (prior?.passed === true && prior.commit === commit && prior.outcome === 'passed') {
    const resumedResult = {
      version,
      commit,
      source,
      packageName,
      packageVersion,
      runner,
      toolchain,
      resumed: true,
      outcome: 'passed',
      passed: true,
      channels: prior.channels,
      groups: prior.groups ?? [],
    }
    writeFileSync(join(workDir, 'result.json'), JSON.stringify(resumedResult) + '\n')
    summary(`Resumed passed verification for ${runner} (${version}, ${source} @ ${commit.slice(0, 8)}).`, true, env)
    return resumedResult
  }

  const scratch = mkdtempSync(join(workDir, 'check-'))
  const checkpointFile = join(workDir, `checkpoint-${runner}.json`)
  let outcomeResult
  try {
    outcomeResult = await runCandidate({
      scratch,
      commit,
      version,
      source,
      range,
      packageName,
      packageVersion,
      allowPublishedFallback: source === 'main',
      checkpointFile,
      retest,
    })
  } catch (error) {
    const detail = sanitizeDiagnosticText(error instanceof Error ? error.message : String(error ?? ''))
    const checks = [{ name: 'Watch candidate execution', status: 'host_blocked', detail }]
    outcomeResult = {
      version, commit, source, packageName, packageVersion, outcome: 'host_blocked', passed: false, resumedFromCheckpoint: false,
      channels: {
        host: { status: 'host_blocked', passed: false, checks },
        published: {
          status: 'not_run', passed: false, packageName, version: packageVersion,
          requestedVersion: packageVersion, usedLatestFallback: false, integrity: null, sha256: null,
          checks: [{ name: 'Original npm package', status: 'not_run', detail }],
        },
        source: { status: 'not_run', passed: false, commit, sha256: null, checks: [{ name: 'Source rebuild', status: 'not_run', detail }] },
        drift: { status: 'not_run', passed: false, checks: [{ name: 'Drift checks', status: 'not_run', detail }] },
      },
      groups: [{ title: 'Official DSH host', status: 'host_blocked', checks }],
    }
  } finally {
    rmSync(scratch, { recursive: true, force: true, maxRetries: 3 })
  }

  if (!Array.isArray(outcomeResult.groups) || !outcomeResult.groups.length) {
    throw new Error('checkCandidate returned no result groups')
  }
  const result = {
    version,
    commit,
    source,
    packageName,
    packageVersion,
    runner,
    toolchain,
    resumed: false,
    outcome: outcomeResult.outcome,
    passed: Boolean(outcomeResult.passed),
    resumedFromCheckpoint: Boolean(outcomeResult.resumedFromCheckpoint),
    channels: outcomeResult.channels,
    groups: outcomeResult.groups,
  }
  writeFileSync(join(workDir, 'result.json'), JSON.stringify(result) + '\n')
  summary(result.groups.flatMap(({ title, checks }) => [`### ${title}`, ...formatChecks(checks)]).join('\n'), false, env)
  return result
}

export function classifyAggregateOutcome(platformEntries) {
  const outcomes = platformEntries.map(([, res]) => res?.outcome ?? 'not_run')
  if (outcomes.every((o) => o === 'passed')) return 'passed'
  if (outcomes.includes('host_blocked')) return 'host_blocked'
  if (outcomes.includes('plugin_failed')) return 'plugin_failed'
  if (outcomes.includes('drift')) return 'drift'
  if (outcomes.includes('not_run')) return 'not_run'
  return classifyOutcome({ host: [], published: [], source: [], drift: [] })
}

function hasUnresolvedLatestTag(sources) {
  const tagEntries = Object.entries(sources)
    .filter(([key]) => key.startsWith('tag:'))
    .sort(([a], [b]) => {
      const va = a.slice(4)
      const vb = b.slice(4)
      try { return compareSemver(vb, va) } catch { return vb.localeCompare(va) }
    })
  if (!tagEntries.length) return false
  return tagEntries[0][1]?.passed !== true
}

export function formatWatchIssueBody({
  state: currentState,
  results,
  overallOutcome,
  overallPassed,
  rangeNote,
  runUrl,
  closedAt = null,
  priorSources = {},
}) {
  const { version, commit, source, baseline, packageName, packageVersion, attempt, maxRetries } = currentState
  const sourceKey = currentState.sourceKey || watchSourceKey(source)

  const platformRecords = Object.fromEntries(results.map(([runner, result]) => [runner, result ? {
    commit: result.commit,
    outcome: result.outcome,
    passed: Boolean(result.passed),
    resumed: Boolean(result.resumed),
    toolchain: result.toolchain,
    channels: result.channels ? {
      host: { status: result.channels.host?.status ?? 'not_run', passed: Boolean(result.channels.host?.passed) },
      published: {
        status: result.channels.published?.status ?? 'not_run',
        passed: Boolean(result.channels.published?.passed),
        packageName: result.channels.published?.packageName ?? packageName,
        version: result.channels.published?.version ?? packageVersion,
        requestedVersion: result.channels.published?.requestedVersion ?? packageVersion,
        usedLatestFallback: Boolean(result.channels.published?.usedLatestFallback),
        sha256: result.channels.published?.sha256 ?? null,
      },
      source: {
        status: result.channels.source?.status ?? 'not_run',
        passed: Boolean(result.channels.source?.passed),
        sha256: result.channels.source?.sha256 ?? null,
      },
      drift: { status: result.channels.drift?.status ?? 'not_run', passed: Boolean(result.channels.drift?.passed) },
    } : undefined,
    groups: result.groups,
  } : { commit, outcome: 'not_run', passed: false }]))

  const currentSourceRecord = {
    source,
    sourceKey,
    commit,
    packageName,
    packageVersion,
    attempts: attempt,
    maxRetries,
    outcome: overallOutcome,
    passed: overallPassed,
    closedAt,
    platforms: platformRecords,
  }
  const mergedSources = { ...priorSources, [sourceKey]: currentSourceRecord }

  const marker = {
    schema: 2,
    version,
    latestSource: sourceKey,
    latestOutcome: overallOutcome,
    sources: mergedSources,
  }

  const sourcesTable = [
    '| Source | Commit | Pkg target | Attempts | Outcome | Closed at |',
    '| --- | --- | --- | --- | --- | --- |',
    ...Object.entries(mergedSources).map(([key, rec]) => {
      const samplePub = Object.values(rec.platforms ?? {}).find((p) => p?.channels?.published)?.channels?.published
      const pkgLabel = samplePub?.version
        ? `${samplePub.packageName ?? rec.packageName}@${samplePub.version}${samplePub.usedLatestFallback ? ` (for ${rec.packageVersion})` : ''}`
        : `${rec.packageName}@${rec.packageVersion}`
      return `| ${key} | ${String(rec.commit ?? '').slice(0, 8)} | ${pkgLabel} | ${rec.attempts}/${rec.maxRetries ?? maxRetries} | ${rec.outcome} | ${rec.closedAt ?? '-'} |`
    }),
  ]

  const summaryTable = [
    '| Runner | Outcome | Official host | Original npm pkg | Source rebuild | Drift |',
    '| --- | --- | --- | --- | --- | --- |',
    ...results.map(([runner, r]) => {
      if (!r) return `| ${runner} | not_run | not_run | not_run | not_run | not_run |`
      const c = r.channels ?? {}
      const pubPkg = c.published?.version ? `${c.published.version} ` : ''
      const pub = c.published?.sha256
        ? `${c.published.status} (${pubPkg}${c.published.sha256.slice(0, 12)})`
        : `${c.published?.status ?? 'not_run'}${c.published?.version ? ` (${c.published.version})` : ''}`
      const src = c.source?.sha256 ? `${c.source.status} (${c.source.sha256.slice(0, 12)})` : (c.source?.status ?? 'not_run')
      return `| ${runner} | ${r.outcome}${r.resumed ? ' (resumed)' : ''} | ${c.host?.status ?? 'not_run'} | ${pub} | ${src} | ${c.drift?.status ?? 'not_run'} |`
    }),
  ]

  const details = results.flatMap(([runner, r]) => [
    '',
    `## ${runner}`,
    ...(r
      ? [
          `Platform ${r.toolchain}. Outcome: \`${r.outcome}\`${r.resumed ? ' (resumed from prior verified pass)' : ''}.`,
          ...r.groups.flatMap(({ title, status, checks }) => ['', `### ${title} (${status ?? 'unknown'})`, ...formatChecks(checks)]),
        ]
      : ['- Watch check — not_run (No artifact uploaded; see job log.)']),
  ])

  return [
    `DSH ${version}, latest run source ${source} @ ${commit}, source package ${packageName}@${packageVersion}, baseline ${baselinePackage} ${baseline}.`,
    `${rangeNote}. Attempt ${attempt}/${maxRetries}. Latest outcome: \`${overallOutcome}\`.`,
    '',
    '### Tracked sources',
    ...sourcesTable,
    '',
    `### Latest run (${sourceKey})`,
    ...summaryTable,
    ...details,
    ...(runUrl ? ['', `[Run log](${runUrl})`] : []),
    '',
    `<!-- cozy-dsh-watch:${JSON.stringify(marker)} -->`,
  ].join('\n')
}

export async function reconcileWatchIssue({
  state: explicitState,
  env = process.env,
  workDir = join(resolve(env.RUNNER_TEMP || tmpdir()), 'dsh-watch'),
  semver,
  githubApi = createGithubClient(env),
  now = () => new Date().toISOString(),
} = {}) {
  const currentState = explicitState ?? JSON.parse(env.WATCH_STATE || readFileSync(join(workDir, 'state.json'), 'utf8'))
  const { version, commit, source, range, existingIssue, priorPlatforms, attempt } = currentState
  const sourceKey = currentState.sourceKey || watchSourceKey(source)
  const semverLib = semver ?? await loadSemver(workDir, env)

  const results = platforms.map(([runner]) => {
    const file = join(workDir, 'results', `watch-${runner}`, 'result.json')
    const artifact = existsSync(file) ? JSON.parse(readFileSync(file, 'utf8')) : undefined
    if (artifact?.version === version && artifact.commit === commit && (artifact.source === undefined || artifact.source === source)) {
      return [runner, artifact]
    }
    const prior = !currentState.retest ? priorPlatforms?.[runner] : undefined
    if (prior?.passed === true && prior.commit === commit && prior.outcome === 'passed') {
      return [runner, { ...prior, runner, version, source, resumed: true }]
    }
    return [runner, undefined]
  })

  const labelStatus = await githubApi(`labels/${WATCH_LABEL}`, 'GET')
  if (labelStatus === 404) {
    await githubApi('labels', 'POST', { name: WATCH_LABEL, color: '1d76db', description: 'DSH version compatibility watch' })
  } else if (labelStatus !== 200) {
    throw new Error(`Unable to read GitHub label: HTTP ${labelStatus}`)
  }

  let targetIssue = existingIssue?.number
    ? await githubApi(`issues/${existingIssue.number}`, 'GET')
    : (await fetchTrackedIssues(githubApi)).get(version)?.issue
  const priorFullState = targetIssue ? parseWatchIssueState(targetIssue.body) : undefined
  const priorSources = getSourceRecords(priorFullState)

  const overallOutcome = classifyAggregateOutcome(results)
  const overallPassed = overallOutcome === 'passed' && results.every(([, r]) => r?.passed === true)
  const closedAt = overallPassed ? now() : null

  const title = watchIssueTitle(version)
  const rangeNote = range && semverLib.validRange(range) && semverLib.satisfies(version, range, { includePrerelease: true })
    ? `Within engines.dsh: ${range}`
    : `Outside the declared range (engines.dsh: ${range || 'not declared'})`
  const runUrl = env.GITHUB_SERVER_URL && env.GITHUB_REPOSITORY && env.GITHUB_RUN_ID
    ? `${env.GITHUB_SERVER_URL}/${env.GITHUB_REPOSITORY}/actions/runs/${env.GITHUB_RUN_ID}`
    : undefined

  const body = formatWatchIssueBody({
    state: currentState,
    results,
    overallOutcome,
    overallPassed,
    rangeNote,
    runUrl,
    closedAt,
    priorSources,
  })

  const nextState = parseWatchIssueState(body)
  const nextSources = getSourceRecords(nextState)
  const shouldClose = overallPassed && (source !== 'main' || !hasUnresolvedLatestTag(nextSources))

  let issue
  if (targetIssue?.number) {
    issue = await githubApi(`issues/${targetIssue.number}`, 'PATCH', {
      title,
      body,
      state: shouldClose ? 'closed' : 'open',
      ...(shouldClose ? { state_reason: 'completed' } : targetIssue.state === 'closed' ? { state_reason: 'reopened' } : {}),
    })
  } else {
    issue = await githubApi('issues', 'POST', { title, body, labels: [WATCH_LABEL] })
    if (shouldClose) {
      issue = await githubApi(`issues/${issue.number}`, 'PATCH', { state: 'closed', state_reason: 'completed' })
    }
  }

  const runnerSummary = results.map(([runner, r]) => {
    const pub = r?.channels?.published?.version
      ? ` (npm ${r.channels.published.packageName ?? currentState.packageName}@${r.channels.published.version})`
      : ''
    return `- ${runner}: ${r?.outcome ?? 'not_run'}${pub}${r?.resumed ? ' (resumed)' : ''}`
  }).join('\n')

  const commentLines = [
    `Watch attempt ${attempt} (${sourceKey}): \`${overallOutcome}\` @ ${commit.slice(0, 8)}`,
    runnerSummary,
    ...(shouldClose
      ? [`Closing record: all checks passed on original public package and rebuilt source at ${closedAt}.`]
      : overallPassed
        ? ['Note: manual `main` verification passed; keeping issue open because the latest checked release tag has an unresolved failure.']
        : []),
    ...(runUrl ? [`[Run log](${runUrl})`] : []),
  ]
  await githubApi(`issues/${issue.number}/comments`, 'POST', { body: commentLines.join('\n') })

  log(`Reconciled #${issue.number} (${issue.state}, source=${sourceKey}, outcome=${overallOutcome}): ${title}`)
  summary(`\n## ${title} ([#${issue.number}](${issue.html_url}), ${issue.state}, ${overallOutcome})\n\n${body}`, false, env)
  return { issue, overallOutcome, overallPassed, shouldClose, results }
}

if (import.meta.main) {
  const stage = { select: () => selectWatchTarget(), check: () => runWatchCheck(), issue: () => reconcileWatchIssue() }[process.argv[2]]
  if (!stage) throw new Error('Usage: node scripts/dsh-watch.mjs <select|check|issue>')
  await stage()
}
