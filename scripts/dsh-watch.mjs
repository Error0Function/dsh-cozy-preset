import { appendFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { tmpdir, version as osVersion } from 'node:os'
import { join, resolve } from 'node:path'
import { log, read, run } from './commands.mjs'
import { baselinePackage, checkCandidate } from './dsh-watch-candidate.mjs'

const token = process.env.WATCH_TOKEN
delete process.env.WATCH_TOKEN

const env = process.env
const headers = {
  Authorization: `Bearer ${token}`,
  Accept: 'application/vnd.github+json',
  'X-GitHub-Api-Version': '2022-11-28',
}
const repo = `${env.GITHUB_API_URL}/repos/${env.GITHUB_REPOSITORY}`
const runUrl = `${env.GITHUB_SERVER_URL}/${env.GITHUB_REPOSITORY}/actions/runs/${env.GITHUB_RUN_ID}`
const label = 'dsh-version-watch'
// RUNNER_TEMP is emptied for every job, so the steps of one run share this directory and nothing else does.
const work = join(resolve(env.RUNNER_TEMP || tmpdir()), 'dsh-watch')
const stateFile = join(work, 'state.json')

function summary(text, echo = false) {
  if (env.GITHUB_STEP_SUMMARY) appendFileSync(env.GITHUB_STEP_SUMMARY, `${text}\n`)
  if (echo || !env.GITHUB_STEP_SUMMARY) console.log(text)
}

function output(name, value) {
  if (env.GITHUB_OUTPUT) appendFileSync(env.GITHUB_OUTPUT, `${name}=${value}\n`)
  log(`${name}=${value}`)
}

async function github(path, method = 'GET', body) {
  const response = await fetch(`${repo}/${path}`, {
    method,
    headers: body === undefined ? headers : { ...headers, 'Content-Type': 'application/json; charset=utf-8' },
    body: body === undefined ? undefined : JSON.stringify(body),
    signal: AbortSignal.timeout(30_000),
  })
  if (path === `labels/${label}`) {
    await response.body?.cancel()
    return response.status
  }
  if (!response.ok) throw new Error(`GitHub ${method} ${path}: HTTP ${response.status} ${await response.text()}`)
  return response.json()
}

// semver is installed apart from the source tag and the candidate, so neither can change it.
async function loadSemver() {
  const dir = join(work, 'semver')
  if (!existsSync(join(dir, 'node_modules', 'semver'))) {
    mkdirSync(dir, { recursive: true })
    writeFileSync(join(dir, 'package.json'), '{ "private": true }\n')
    await run('install semver', 'pnpm', ['add', 'semver@7.7.4', '--ignore-scripts'], { cwd: dir })
  }
  return createRequire(join(dir, 'package.json'))('semver')
}

function formatChecks(checks) {
  return checks.map(({ name, status, detail }) => {
    detail = String(detail ?? '').replace(/[\r\n]+/g, ' ')
    if (detail.length > 500) detail = detail.slice(0, 500) + '…'
    return `- ${name} — ${status}${detail ? ` (${detail})` : ''}`
  })
}

async function trackedTitles() {
  const titles = new Map()
  for (let page = 1; ; page++) {
    const issues = await github(`issues?state=all&labels=${label}&per_page=100&page=${page}`)
    for (const issue of issues) if (issue && !issue.pull_request) titles.set(issue.title, issue)
    if (issues.length < 100) break
  }
  return titles
}

// Writes version= (empty when there is nothing to check) to GITHUB_OUTPUT and the chosen source to state.json.
async function select() {
  rmSync(work, { recursive: true, force: true, maxRetries: 3 })
  mkdirSync(work, { recursive: true })
  const verify = env.VERIFY_VERSION
  const tags = verify ? [] : (await read('list tags', 'git', ['tag', '--list'])).split(/\r?\n/).filter(Boolean)
  const skip = (reason) => { summary(reason, true); output('version', '') }
  if (!verify && !tags.length) return skip('No version tag; skipping the check.')

  const semver = await loadSemver()
  const exactVersion = (value) => {
    const parsed = semver.parse(value)
    const build = parsed?.build.length ? `+${parsed.build.join('.')}` : ''
    return Boolean(parsed && parsed.version + build === value)
  }
  let ref = 'HEAD'
  let source = 'main'
  let titleSuffix = 'main · verification'
  if (verify) {
    if (!exactVersion(verify)) throw new Error(`Invalid DSH version: ${verify}`)
  } else {
    const [tag] = semver.rsort(tags.filter(exactVersion))
    if (!tag) return skip('No version tag; skipping the check.')
    ref = `refs/tags/${tag}`
    source = titleSuffix = tag
  }

  const commit = await read('resolve the source commit', 'git', ['rev-parse', `${ref}^{commit}`])
  const manifest = JSON.parse(await read('read the source package.json', 'git', ['show', `${commit}:package.json`]))
  const baseline = manifest.devDependencies?.[baselinePackage]
  const range = manifest.engines?.dsh
  summary(`Source ${source} @ ${commit}, DSH baseline ${baseline}.`, true)
  let versions = [verify]
  if (!verify) {
    if (!exactVersion(baseline)) throw new Error(`Invalid DSH baseline: ${baseline}`)
    const published = JSON.parse(await read('list published DSH versions', 'pnpm', ['view', '@deepseek-ai/dsh', 'versions', '--json']))
    versions = semver.sort(published.filter((version) => semver.gt(version, baseline)))
    if (!versions.length) return skip('No published DSH version is newer than the baseline.')
  }

  const tracked = await trackedTitles()
  const untracked = versions.filter((version) => !tracked.has(`DSH ${version} · ${titleSuffix}`))
  for (const version of versions.filter((version) => !untracked.includes(version))) {
    const issue = tracked.get(`DSH ${version} · ${titleSuffix}`)
    summary(`- DSH ${version}: already tracked in [#${issue.number}](${issue.html_url}).`, true)
  }
  if (!untracked.length) return skip('Every newer DSH version is already tracked.')
  const [version] = untracked
  if (untracked.length > 1) summary(`Checking DSH ${version}; later runs check ${untracked.slice(1).join(', ')}.`, true)
  const state = JSON.stringify({ version, commit, source, titleSuffix, baseline, range })
  writeFileSync(stateFile, state + '\n')
  if (env.GITHUB_OUTPUT) appendFileSync(env.GITHUB_OUTPUT, `state=${state}\n`)
  output('version', version)
}

const platforms = [
  ['ubuntu-26.04', 'linux', 'x64'],
  ['windows-2025', 'win32', 'x64'],
]

function state() {
  return JSON.parse(env.WATCH_STATE || readFileSync(stateFile, 'utf8'))
}

async function check() {
  mkdirSync(work, { recursive: true })
  const { version, commit, range } = state()
  const semver = await loadSemver()
  const [, platform, arch] = platforms.find(([, platform, arch]) => process.platform === platform && process.arch === arch) ?? []
  if (!platform) throw new Error(`Unexpected watch platform ${process.platform}/${process.arch}`)
  const toolchain = `${osVersion()} / ${arch}, Node ${process.version}, pnpm ${await read('pnpm version', 'pnpm', ['--version'])}`
  summary(`Platform ${toolchain}.`, true)
  const scratch = mkdtempSync(join(work, 'check-'))
  try {
    const { groups, passed } = await checkCandidate({ scratch, commit, version, range, semver })
    if (!Array.isArray(groups) || !groups.length) throw new Error('checkCandidate returned no result groups')
    writeFileSync(join(work, 'result.json'), JSON.stringify({ version, commit, toolchain, groups, passed }) + '\n')
    summary(groups.flatMap(({ title, checks }) => [`### ${title}`, ...formatChecks(checks)]).join('\n'))
  } finally {
    rmSync(scratch, { recursive: true, force: true, maxRetries: 3 })
  }
}

async function issue() {
  const { version, commit, source, titleSuffix, baseline, range } = state()
  const semver = await loadSemver()
  const results = platforms.map(([runner]) => {
    const file = join(work, 'results', `watch-${runner}`, 'result.json')
    const result = existsSync(file) ? JSON.parse(readFileSync(file, 'utf8')) : undefined
    return [runner, result?.version === version && result.commit === commit ? result : undefined]
  })
  const title = `DSH ${version} · ${titleSuffix}`
  const rangeNote = range && semver.validRange(range) && semver.satisfies(version, range, { includePrerelease: true })
    ? `Within engines.dsh: ${range}`
    : `Outside the declared range (engines.dsh: ${range || 'not declared'})`
  const body = [
    `DSH ${version}, source ${source} @ ${commit}, baseline ${baselinePackage} ${baseline}.`,
    rangeNote,
    ...results.flatMap(([runner, result]) => ['', `## ${runner}`, ...(result ? [`Platform ${result.toolchain}.`, ...result.groups.flatMap(({ title, checks }) => ['', `### ${title}`, ...formatChecks(checks)])] : ['- Native check — No result. See the job log.'])]),
    '', `[Run log](${runUrl})`,
  ].join('\n')
  const labelStatus = await github(`labels/${label}`)
  if (labelStatus === 404) {
    await github('labels', 'POST', { name: label, color: '1d76db', description: 'DSH version compatibility watch' })
  } else if (labelStatus !== 200) {
    throw new Error(`Unable to read GitHub label: HTTP ${labelStatus}`)
  }
  let issue = await github('issues', 'POST', { title, body, labels: [label] })
  if (results.every(([, result]) => result?.passed === true)) issue = await github(`issues/${issue.number}`, 'PATCH', { state: 'closed', state_reason: 'completed' })
  log(`Filed #${issue.number} (${issue.state}): ${title}`)
  summary(`\n## ${title} ([#${issue.number}](${issue.html_url}), ${issue.state})\n\n${body}`)
}

const stage = { select, check, issue }[process.argv[2]]
if (!stage) throw new Error('Usage: node scripts/dsh-watch.mjs <select|check|issue>')
await stage()
