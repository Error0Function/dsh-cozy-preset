import { hash } from 'node:crypto'
import { appendFileSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { version as osVersion } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { parseArgs } from 'node:util'
import { dshVersionFromManifest, fetchDsh, log, read, run, scratchDir } from './commands.mjs'
import {
  compareSemver,
  fetchPublishedDshVersions,
  isOlderRelease,
  parseSemver,
  readDshEndpoints,
  releaseVersion,
  resolveDshVersionRange,
  runVersionsCli,
  validateVersionInventory,
} from './dsh-versions.mjs'
import { assertNativeProbeEvidence, nativeProbe, probeArchive } from './native.mjs'
import { runTestSuite } from './test.mjs'

// Workflow steps call one task here, so they run the same under the default shell of every runner.
const root = fileURLToPath(new URL('..', import.meta.url))
const manifest = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8'))
const archive = join(root, 'dist', manifest.name.replace(/^@/, '').replace('/', '-') + '.tgz')
const digestFile = join(root, 'dist', 'SHA256')
const identityFile = join(root, 'dist', 'candidate.json')

export const hostedPlatforms = [
  { runner: 'ubuntu-26.04', platform: 'linux', arch: 'x64' },
  { runner: 'ubuntu-26.04-arm', platform: 'linux', arch: 'arm64' },
  { runner: 'windows-2025', platform: 'win32', arch: 'x64' },
  { runner: 'windows-11-arm', platform: 'win32', arch: 'arm64' },
  { runner: 'macos-26-intel', platform: 'darwin', arch: 'x64' },
  { runner: 'macos-26', platform: 'darwin', arch: 'arm64' },
]
export const intermediatePlatforms = [
  { runner: 'ubuntu-26.04', platform: 'linux', arch: 'x64' },
  { runner: 'windows-2025', platform: 'win32', arch: 'x64' },
]
export const webPlatform = { runner: 'ubuntu-26.04', platform: 'linux', arch: 'x64' }
export const minimumNodeVersion = '24.22.3'
export const MAX_MATRIX_JOBS = 256
export const MAX_OUTPUT_BYTES = 900_000

const digest = (file) => hash('sha256', readFileSync(file)).toUpperCase()
const dshVersion = () => dshVersionFromManifest(manifest)

const shaPattern = /^[0-9a-f]{40}$/
export { isOlderRelease, releaseVersion }

const git = (name, args, options) => read(name, 'git', args, { cwd: root, ...options })
const head = () => git('resolve checkout commit', ['rev-parse', 'HEAD'])
const registry = 'https://registry.npmjs.org'
const ghRepo = (env = process.env) => env.GITHUB_REPOSITORY
const isTagPush = (env = process.env) => env.GITHUB_EVENT_NAME === 'push' && env.GITHUB_REF_TYPE === 'tag'
const expectedCommit = (env = process.env) => env.GITHUB_SHA
const dshTarget = (env = process.env) => env.CI_DSH_VERSION || dshVersion()
const json = (file) => JSON.parse(readFileSync(file, 'utf8'))
const output = (key, value) => process.env.GITHUB_OUTPUT ? appendFileSync(process.env.GITHUB_OUTPUT, `${key}=${value}\n`) : console.log(`${key}=${value}`)
const optional = async (get) => {
  try { return await get() } catch (error) { return `unavailable (${error.message})` }
}
const summaryText = (text) => {
  if (process.env.GITHUB_STEP_SUMMARY) appendFileSync(process.env.GITHUB_STEP_SUMMARY, text + '\n')
  console.log(text)
}

/**
 * Plan the CI native and Web matrices for an ordered deduplicated DSH version interval `[B, T]`.
 * Endpoints (`B`, `T`) cover all 6 hosted platforms; intermediate versions cover Linux/Windows x64.
 * Fails loudly when the generated matrix exceeds GitHub Actions capacity instead of truncating.
 */
export function planDshMatrix({ min, target, versions, maxMatrixJobs = MAX_MATRIX_JOBS }) {
  parseSemver(min)
  parseSemver(target)
  if (compareSemver(min, target) > 0) {
    throw new Error(`Invalid DSH matrix interval: minimum ${min} exceeds target ${target}`)
  }
  if (!Array.isArray(versions) || versions.length === 0) {
    throw new Error('DSH matrix plan requires a non-empty version list')
  }
  for (let i = 0; i < versions.length; i++) {
    parseSemver(versions[i])
    if (i > 0) {
      const cmp = compareSemver(versions[i - 1], versions[i])
      if (cmp === 0) throw new Error(`Duplicate version in DSH matrix plan: ${versions[i]}`)
      if (cmp > 0) throw new Error(`Unsorted versions in DSH matrix plan: ${versions[i - 1]} before ${versions[i]}`)
    }
  }
  if (versions[0] !== min || versions.at(-1) !== target) {
    throw new Error(`DSH matrix versions [${versions.join(', ')}] must start with ${min} and end with ${target}`)
  }

  const native = []
  const seenNative = new Set()
  for (let i = 0; i < versions.length; i++) {
    const version = versions[i]
    const targets = i === 0 || i === versions.length - 1 ? hostedPlatforms : intermediatePlatforms
    for (const entry of targets) {
      const key = `${version}\0${entry.runner}`
      if (seenNative.has(key)) continue
      seenNative.add(key)
      native.push({ version, runner: entry.runner, platform: entry.platform, arch: entry.arch })
    }
  }
  const web = versions.map((version) => ({
    version,
    runner: webPlatform.runner,
    platform: webPlatform.platform,
    arch: webPlatform.arch,
  }))

  if (native.length > maxMatrixJobs) {
    throw new Error(`Native probe matrix requires ${native.length} jobs across ${versions.length} DSH versions, exceeding platform capacity (${maxMatrixJobs}); refusing to silently truncate`)
  }
  if (web.length > maxMatrixJobs) {
    throw new Error(`Web E2E matrix requires ${web.length} jobs across ${versions.length} DSH versions, exceeding platform capacity (${maxMatrixJobs}); refusing to silently truncate`)
  }

  return {
    min,
    target,
    versions: [...versions],
    native,
    web,
    baseline: {
      version: min,
      runner: 'ubuntu-26.04',
      platform: 'linux',
      arch: 'x64',
      nodeVersion: minimumNodeVersion,
    },
  }
}

/** Expand the exact expected GitHub Actions jobs (name, taskType, runner, dshVersion) for a matrix plan. */
export function expectedCiJobs(plan, { baseline = true } = {}) {
  return [
    { name: 'Candidate archive', taskType: 'candidate', runner: 'ubuntu-26.04', dshVersion: plan.target, required: true },
    ...['ubuntu-26.04', 'windows-2025'].flatMap((runner) => [
      { name: `Full tests (${runner})`, taskType: 'tests', runner, dshVersion: plan.target, required: true },
      { name: `Git source (${runner})`, taskType: 'source', runner, dshVersion: plan.target, required: true },
    ]),
    ...plan.native.map((entry) => ({
      name: `Archive probe (${entry.runner}, DSH ${entry.version})`,
      taskType: 'consume',
      runner: entry.runner,
      dshVersion: entry.version,
      required: true,
    })),
    ...plan.web.map((entry) => ({
      name: `Web E2E (${entry.runner}, DSH ${entry.version})`,
      taskType: 'web',
      runner: entry.runner,
      dshVersion: entry.version,
      required: true,
    })),
    {
      name: `Minimum DSH archive probe (ubuntu-26.04, DSH ${plan.min}, Node ${plan.baseline.nodeVersion})`,
      taskType: 'baseline',
      runner: 'ubuntu-26.04',
      dshVersion: plan.min,
      nodeVersion: plan.baseline.nodeVersion,
      required: baseline,
    },
    { name: 'Required checks', taskType: 'summary', runner: 'ubuntu-26.04', dshVersion: plan.target, required: true, isSummary: true },
  ]
}

export function assertIdentity({ tag, version, commit, refCommit, artifact }) {
  releaseVersion(tag)
  if (tag !== version || tag !== artifact.tag || tag !== artifact.version) throw new Error(`Tag ${tag} must match package and candidate versions`)
  if (!shaPattern.test(commit) || commit !== refCommit || commit !== artifact.commit) throw new Error(`Tag ${tag}, the CI run and artifact must identify the same full commit`)
}

export async function readPackedManifest(archivePath = archive) {
  return JSON.parse(await read('read the packed package.json', 'tar', ['-xOf', archivePath, 'package/package.json']))
}

export function assertManifestsMatch(expectedManifest, packed) {
  if (packed?.name !== expectedManifest?.name || packed?.version !== expectedManifest?.version) {
    throw new Error('The packed package.json does not match the expected package name and version')
  }
  const expectedEndpoints = readDshEndpoints(expectedManifest)
  const packedEndpoints = readDshEndpoints(packed)
  if (
    expectedEndpoints.min !== packedEndpoints.min
    || expectedEndpoints.target !== packedEndpoints.target
    || expectedEndpoints.range !== packedEndpoints.range
  ) {
    throw new Error(
      `Packed DSH endpoints [${packedEndpoints.min}, ${packedEndpoints.target}] do not match manifest [${expectedEndpoints.min}, ${expectedEndpoints.target}]`,
    )
  }
  return packedEndpoints
}

export async function verifyCandidate({
  manifestFile = manifest,
  commit = expectedCommit(),
  archivePath = archive,
  digestPath = digestFile,
  identityPath = identityFile,
} = {}) {
  const identity = json(identityPath)
  if (identity.name !== manifestFile.name || (manifestFile.version && identity.version !== manifestFile.version) || typeof identity.version !== 'string' || !shaPattern.test(identity.commit) || (commit && identity.commit !== commit)) {
    throw new Error('The candidate does not identify the expected package and source commit')
  }
  if (digest(archivePath) !== identity.sha256 || identity.sha256 !== readFileSync(digestPath, 'utf8').trim()) {
    throw new Error('The candidate archive does not match its recorded SHA-256')
  }
  const packed = await readPackedManifest(archivePath)
  if (packed.name !== identity.name || packed.version !== identity.version) throw new Error('The packed package.json does not match the candidate')
  return identity
}

/**
 * Re-verify the candidate's DSH version inventory and matrix plan from its packed `package/package.json`
 * against the authoritative official registry (never trusting a self-asserted candidate list alone).
 */
export async function verifyCandidateInventory({
  identity,
  packed,
  expectedManifest,
  env = process.env,
  fetchPublished,
} = {}) {
  const endpoints = expectedManifest ? assertManifestsMatch(expectedManifest, packed) : readDshEndpoints(packed)
  const recorded = identity?.dsh
  if (
    !recorded
    || typeof recorded !== 'object'
    || recorded.min !== endpoints.min
    || recorded.target !== endpoints.target
    || !Array.isArray(recorded.versions)
  ) {
    throw new Error('Candidate metadata is missing valid DSH endpoints or version inventory')
  }
  const validated = await validateVersionInventory({
    manifest: packed,
    versions: recorded.versions,
    fetchPublished: fetchPublished ?? (() => fetchPublishedDshVersions({ env })),
  })
  const plan = planDshMatrix({
    min: endpoints.min,
    target: endpoints.target,
    versions: validated.versions,
  })
  if (
    identity.matrix
    && (identity.matrix.nativeCount !== plan.native.length || identity.matrix.webCount !== plan.web.length)
  ) {
    throw new Error(
      `Candidate matrix counts (${identity.matrix.nativeCount}/${identity.matrix.webCount}) do not match validated plan (${plan.native.length}/${plan.web.length})`,
    )
  }
  return { endpoints, versions: validated.versions, plan }
}

async function gitSource() {
  const token = process.env.SOURCE_TOKEN
  delete process.env.SOURCE_TOKEN
  const commit = await head()
  if (expectedCommit() && commit !== expectedCommit()) throw new Error('Source checkout is not the CI commit')
  const tree = await git('check for a prebuilt lib', ['ls-tree', '--name-only', commit, 'lib'])
  if (tree) throw new Error('Git source already contains lib')
  const ref = isTagPush() ? `refs/tags/${process.env.GITHUB_REF_NAME}` : process.env.GITHUB_REF === 'refs/heads/main' && process.env.GITHUB_EVENT_NAME === 'push' ? 'refs/heads/main' : undefined
  const remote = ref && process.env.GITHUB_SERVER_URL && ghRepo() ? `${process.env.GITHUB_SERVER_URL}/${ghRepo()}.git` : undefined
  const scratch = scratchDir('dsh-source-')
  try {
    let url, revision
    if (remote) {
      const args = ['ls-remote', '--exit-code', remote, ref, `${ref}^{}`]
      const anonymous = await run('resolve the public Git source', 'git', args, { cwd: root, capture: true, echo: false, allowFailure: true, env: { ...process.env, GIT_TERMINAL_PROMPT: '0', GIT_CONFIG_GLOBAL: process.env.GITHUB_ACTIONS ? (process.platform === 'win32' ? 'NUL' : '/dev/null') : (process.env.GIT_CONFIG_GLOBAL ?? '') } })
      let refs = anonymous.stdout.trim()
      if (anonymous.code !== 0 && token && new URL(remote).origin === 'https://github.com') {
        const auth = `AUTHORIZATION: basic ${Buffer.from(`x-access-token:${token}`).toString('base64')}`
        const baseConfigCount = Number.parseInt(process.env.GIT_CONFIG_COUNT || '0', 10) || 0
        refs = await git('resolve the authenticated Git source', args, {
          env: {
            ...process.env,
            GIT_TERMINAL_PROMPT: '0',
            GIT_CONFIG_COUNT: String(baseConfigCount + 1),
            [`GIT_CONFIG_KEY_${baseConfigCount}`]: 'http.https://github.com/.extraheader',
            [`GIT_CONFIG_VALUE_${baseConfigCount}`]: auth,
          },
        })
      } else if (anonymous.code !== 0) throw new Error(`Cannot resolve ${ref} at the Git source`)
      const rows = new Map(refs.split(/\r?\n/).map((line) => line.split('\t').reverse()))
      const resolved = rows.get(`${ref}^{}`) ?? rows.get(ref)
      if (resolved !== commit) {
        if (isTagPush()) throw new Error(`Git tag ${ref} resolves to ${resolved}, not ${commit}`)
        log(`main moved to ${resolved}; probe the exact CI commit from a Git fixture instead`)
      } else if (anonymous.code === 0) {
        url = `git+${remote}`
        revision = isTagPush() ? `#${process.env.GITHUB_REF_NAME}` : ''
      }
    }
    if (!url) {
      const mirror = join(scratch, 'source.git')
      await git('initialize the Git source fixture', ['init', '--bare', mirror])
      await git('populate the fixture from the exact CI commit', ['-C', mirror, 'fetch', '--no-tags', root, `${commit}:refs/heads/main`])
      await git('set the fixture default branch', ['-C', mirror, 'symbolic-ref', 'HEAD', 'refs/heads/main'])
      if (isTagPush()) await git('record the tag in the Git fixture', ['-C', mirror, 'update-ref', ref, commit])
      url = `git+${pathToFileURL(mirror).href}`
      revision = isTagPush() ? `#${process.env.GITHUB_REF_NAME}` : ''
      log(`Git source fixture for ${ref ?? 'the checkout'}: ${commit}`)
    } else log(`Public Git source ${ref}: ${commit}`)
    // pnpm fetches a public GitHub repository as a codeload tarball and keys its build approval and lockfile entry by that URL.
    const sources = [`${url}#${commit}`]
    if (url === `git+${remote}` && new URL(remote).origin === 'https://github.com') sources.push(`https://codeload.github.com/${ghRepo()}/tar.gz/${commit}`)
    await nativeProbe(dshTarget(), async (cli, { env }) => {
      const profile = join(env.DSH_HOME, 'profiles', 'headless')
      const args = ['plugin', '--profile', 'headless', 'add', url + revision]
      const first = await cli('install Git source without script approval', args, { capture: true, allowFailure: true })
      if (first.code !== 0) {
        const blocked = first.lines.join('\n').match(/ERR_PNPM_GIT_DEP_PREPARE_NOT_ALLOWED[\s\S]*?^\s*allowBuilds:\s*\r?\n([\s\S]*?):\s+true\b/m)?.[1]?.replace(/\s+/g, '').replace(/^['"]|['"]$/g, '')
        if (!sources.some((source) => blocked === `${manifest.name}@${source}`)) throw new Error('Git installation failed without the exact source build approval for this package and commit')
        // Keep the DSH linker and peer settings; otherwise pnpm can install a second Host in the profile.
        const workspace = join(profile, 'pnpm-workspace.yaml')
        const settings = readFileSync(workspace, 'utf8').replace(/^allowBuilds:.*(?:\r?\n[ \t].*)*\r?\n?/m, '')
        writeFileSync(workspace, `${settings.trimEnd()}\n\nallowBuilds:\n  ${JSON.stringify(blocked)}: true\n`)
        await cli('install Git source with its exact build approval', args)
      }
      const lock = readFileSync(join(profile, 'pnpm-lock.yaml'), 'utf8')
      if (!sources.some((source) => lock.includes(source))) throw new Error('The Git source lockfile did not resolve the expected commit')
    })
  } finally {
    rmSync(scratch, { recursive: true, force: true, maxRetries: 3 })
  }
}

async function request(url, { token, accept, allowMissing = false, body } = {}) {
  const response = await fetch(url, {
    method: body === undefined ? 'GET' : 'POST',
    headers: {
      ...(token ? { Authorization: `Bearer ${token}`, 'X-GitHub-Api-Version': '2022-11-28' } : {}),
      ...(accept ? { Accept: accept } : {}),
      ...(body === undefined ? {} : { 'Content-Type': 'application/json' }),
    },
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(60_000),
  })
  if (!response.ok && !(allowMissing && response.status === 404)) throw new Error(`${new URL(url).pathname}: HTTP ${response.status}`)
  return response.status === 404 ? undefined : response
}
const githubRequest = (path, options = {}, env = process.env) =>
  request(`${env.GITHUB_API_URL}/repos/${ghRepo(env)}/${path}`, { token: env.GH_TOKEN, accept: 'application/vnd.github+json', ...options })
const createGithubClient = (env = process.env) => async (path, options = {}) => {
  const res = await githubRequest(path, options, env)
  if (!res) return undefined
  const text = await res.text()
  return text ? JSON.parse(text) : undefined
}

async function tagCommit(tag, getJson = createGithubClient()) {
  let { object } = await getJson(`git/ref/tags/${encodeURIComponent(tag)}`)
  while (object.type === 'tag') ({ object } = await getJson(`git/tags/${object.sha}`))
  if (object.type !== 'commit') throw new Error(`Tag ${tag} does not point to a commit`)
  return object.sha
}

/** Collect all GitHub Actions jobs for a workflow run across paginated pages (`per_page=100`). */
export async function fetchAllRunJobs(fetchPage) {
  const all = []
  const seenIds = new Set()
  let totalCount
  for (let page = 1; ; page++) {
    const payload = await fetchPage(page)
    const pageJobs = payload?.jobs
    if (!Array.isArray(pageJobs)) {
      throw new Error(`Invalid GitHub Actions jobs response on page ${page}`)
    }
    if (typeof payload.total_count === 'number') {
      totalCount = payload.total_count
    }
    let added = 0
    for (const job of pageJobs) {
      if (job?.id !== undefined) {
        if (seenIds.has(job.id)) continue
        seenIds.add(job.id)
      }
      all.push(job)
      added++
    }
    if (pageJobs.length === 0 || added === 0) break
    if (totalCount !== undefined && all.length >= totalCount) break
    if (totalCount === undefined && pageJobs.length < 100) break
    if (page >= 100) throw new Error('Exceeded maximum GitHub Actions job pagination limit (100 pages)')
  }
  if (totalCount !== undefined && all.length !== totalCount) {
    throw new Error(`Expected ${totalCount} GitHub Actions jobs across pages, collected ${all.length}`)
  }
  return all
}

export function assertCandidateRun(runInfo, jobs, {
  repository,
  commit,
  tag = null,
  minDsh,
  targetDsh,
  versions,
  baseline = true,
  allowPendingRun = false,
  allowPendingSummary = false,
}) {
  if (!runInfo || typeof runInfo !== 'object') {
    throw new Error('Missing GitHub Actions run metadata')
  }
  const expectedPath = '.github/workflows/ci.yml'
  const validPath = tag
    ? (runInfo.path === expectedPath || runInfo.path === `${expectedPath}@refs/tags/${tag}`)
    : (runInfo.path === expectedPath || /^\.github\/workflows\/ci\.yml@.+$/.test(runInfo.path ?? ''))
  const validOrigin = tag
    ? runInfo.event === 'push' && runInfo.head_repository?.full_name === repository && (!runInfo.head_branch || runInfo.head_branch === tag)
    : runInfo.event === 'pull_request'
      ? runInfo.repository?.full_name === repository
      : runInfo.head_repository?.full_name === repository
  const validRunState = allowPendingRun
    ? (runInfo.status !== 'completed' || runInfo.conclusion === 'success')
    : (runInfo.status === 'completed' && runInfo.conclusion === 'success')

  if (!validPath || !validOrigin || !validRunState || runInfo.head_sha !== commit) {
    throw new Error('Expected a valid CI run from this repository and commit')
  }

  const plan = planDshMatrix({ min: minDsh, target: targetDsh, versions })
  const expected = expectedCiJobs(plan, { baseline })

  if (!Array.isArray(jobs)) throw new Error('Missing GitHub Actions jobs array')
  const jobsByName = new Map()
  for (const job of jobs) {
    if (!job || typeof job.name !== 'string' || !job.name) {
      throw new Error('Encountered GitHub Actions job without a valid name')
    }
    const bucket = jobsByName.get(job.name) ?? []
    bucket.push(job)
    jobsByName.set(job.name, bucket)
  }

  let matchedCount = 0
  const observations = []
  for (const spec of expected) {
    const matches = jobsByName.get(spec.name) ?? []
    if (matches.length === 0) {
      throw new Error(`Missing required CI job ${spec.name} (type=${spec.taskType}, runner=${spec.runner}, dsh=${spec.dshVersion})`)
    }
    if (matches.length > 1) {
      throw new Error(`Duplicate CI job ${spec.name} (${matches.length} entries; expected 1)`)
    }
    const job = matches[0]
    matchedCount++
    if ((spec.required || job.conclusion !== 'skipped') && (!Array.isArray(job.labels) || !job.labels.includes(spec.runner))) {
      throw new Error(`CI job ${spec.name} ran on wrong runner [${(job.labels ?? []).join(', ')}]; expected ${spec.runner}`)
    }
    if (spec.isSummary && allowPendingSummary) {
      const pendingOk = job.status !== 'completed' && (job.conclusion === null || job.conclusion === undefined)
      const finishedOk = (job.status === undefined || job.status === 'completed') && job.conclusion === 'success'
      if (!pendingOk && !finishedOk) {
        throw new Error(`CI summary job ${spec.name} has invalid state status=${job.status} conclusion=${job.conclusion}`)
      }
    } else if (!spec.required) {
      if ((job.status !== undefined && job.status !== 'completed') || (job.conclusion !== 'success' && job.conclusion !== 'skipped')) {
        throw new Error(`CI optional job ${spec.name} did not succeed or skip (status=${job.status}, conclusion=${job.conclusion})`)
      }
    } else {
      if ((job.status !== undefined && job.status !== 'completed') || job.conclusion !== 'success') {
        throw new Error(`CI job ${spec.name} did not succeed on ${spec.runner} (DSH ${spec.dshVersion}, status=${job.status}, conclusion=${job.conclusion})`)
      }
    }
    observations.push({ ...spec, status: job.status ?? 'completed', conclusion: job.conclusion ?? null })
  }

  if (matchedCount !== jobs.length) {
    const expectedNames = new Set(expected.map((spec) => spec.name))
    const unexpected = jobs.filter((job) => !expectedNames.has(job.name))
    throw new Error(`Unexpected or mismatched CI job(s): ${unexpected.map((j) => `${j.name} [${j.conclusion ?? j.status}]`).join(', ')}`)
  }

  return { plan, expected, observations }
}

async function checkRun(runId, commit, tag, {
  minDsh,
  targetDsh,
  versions,
  baseline = true,
  allowPendingRun = false,
  allowPendingSummary = false,
  repository = ghRepo(),
  githubApi = createGithubClient(),
} = {}) {
  if (!/^\d+$/.test(runId ?? '')) throw new Error('Expected a numeric CI run ID')
  const path = `actions/runs/${runId}`
  const runInfo = await githubApi(path)
  const jobs = await fetchAllRunJobs((page) => githubApi(`${path}/jobs?filter=latest&per_page=100&page=${page}`))
  const checked = assertCandidateRun(runInfo, jobs, {
    repository,
    commit,
    tag,
    minDsh,
    targetDsh,
    versions,
    baseline,
    allowPendingRun,
    allowPendingSummary,
  })
  log(`CI run ${runId} verified ${checked.expected.length} expected job(s) across [${versions.join(', ')}] @ ${commit}`)
  return checked
}

async function verifyCandidateWithInventory({
  manifestFile = manifest,
  commit = expectedCommit(),
  expectedManifest = manifestFile,
  archivePath = archive,
  digestPath = digestFile,
  identityPath = identityFile,
  env = process.env,
  fetchPublished,
} = {}) {
  const identity = await verifyCandidate({ manifestFile, commit, archivePath, digestPath, identityPath })
  const packed = await readPackedManifest(archivePath)
  const inventory = await verifyCandidateInventory({ identity, packed, expectedManifest, env, fetchPublished })
  return { identity, packed, inventory }
}

export async function dispatchRelease({
  env = process.env,
  githubApi = createGithubClient(env),
  fetchPublished,
  archivePath = archive,
  digestPath = digestFile,
  identityPath = identityFile,
  repoManifestName = manifest.name,
} = {}) {
  const event = json(env.GITHUB_EVENT_PATH).workflow_run
  const identity = await verifyCandidate({
    manifestFile: { name: repoManifestName },
    commit: event.head_sha,
    archivePath,
    digestPath,
    identityPath,
  })
  const source = await githubApi(`contents/package.json?ref=${identity.commit}`)
  const taggedManifest = JSON.parse(Buffer.from(source.content, 'base64').toString('utf8'))
  if (taggedManifest.name !== repoManifestName) throw new Error('The tagged package must match this repository')
  releaseVersion(identity.tag)
  assertIdentity({
    tag: identity.tag,
    version: taggedManifest.version,
    commit: event.head_sha,
    refCommit: await tagCommit(identity.tag, githubApi),
    artifact: identity,
  })
  const packed = await readPackedManifest(archivePath)
  const inventory = await verifyCandidateInventory({
    identity,
    packed,
    expectedManifest: taggedManifest,
    env,
    fetchPublished,
  })
  await checkRun(String(event.id), event.head_sha, identity.tag, {
    minDsh: inventory.endpoints.min,
    targetDsh: inventory.endpoints.target,
    versions: inventory.versions,
    baseline: env.BASELINE_REQUIRED !== 'false',
    repository: ghRepo(env),
    githubApi,
  })
  await githubApi('actions/workflows/release.yml/dispatches', {
    body: { ref: identity.tag, inputs: { candidate_run: String(event.id) } },
  })
  summaryText(`Queued release at tag ${identity.tag} for CI run ${event.id} (DSH [${inventory.versions.join(', ')}]), SHA-256 ${identity.sha256}.`)
  return { identity, inventory }
}

export async function releaseCheck(runId, {
  env = process.env,
  manifestFile = manifest,
  archivePath = archive,
  digestPath = digestFile,
  identityPath = identityFile,
  githubApi = createGithubClient(env),
  fetchPublished,
  headCommit,
} = {}) {
  const { GITHUB_REF_TYPE, GITHUB_REF_NAME: tag } = env
  if (GITHUB_REF_TYPE !== 'tag') throw new Error('The release must run on the tag ref')
  const repo = manifestFile.repository?.url?.replace(/^git\+/, '').replace(/\.git$/, '')
  if (repo?.toLowerCase() !== `https://github.com/${ghRepo(env)}`.toLowerCase()) {
    throw new Error('The package repository does not match the workflow repository')
  }
  const { identity, inventory } = await verifyCandidateWithInventory({
    manifestFile,
    commit: expectedCommit(env),
    expectedManifest: manifestFile,
    archivePath,
    digestPath,
    identityPath,
    env,
    fetchPublished,
  })
  const commit = headCommit ?? await head()
  assertIdentity({
    tag,
    version: manifestFile.version,
    commit: expectedCommit(env),
    refCommit: await tagCommit(tag, githubApi),
    artifact: identity,
  })
  if (commit !== expectedCommit(env)) throw new Error('The release checkout is not the tagged commit')
  await checkRun(runId, commit, tag, {
    minDsh: inventory.endpoints.min,
    targetDsh: inventory.endpoints.target,
    versions: inventory.versions,
    baseline: env.BASELINE_REQUIRED !== 'false',
    repository: ghRepo(env),
    githubApi,
  })
  summaryText(`Release ${tag}, commit ${commit}, CI run ${runId} (DSH [${inventory.versions.join(', ')}]), SHA-256 ${identity.sha256}.`)
  return { identity, inventory }
}

export async function reportRunChecks({
  env = process.env,
  manifestFile = manifest,
  archivePath = archive,
  digestPath = digestFile,
  identityPath = identityFile,
  fetchPublished,
  githubApi,
  writeSummary = summaryText,
} = {}) {
  const { CANDIDATE, TESTS, SOURCE, CONSUMPTION, WEB, BASELINE, BASELINE_REQUIRED } = env
  const baselineRequired = BASELINE_REQUIRED !== 'false'
  const needsResults = {
    Candidate: CANDIDATE,
    Tests: TESTS,
    Source: SOURCE,
    Consumption: CONSUMPTION,
    Web: WEB,
    Baseline: BASELINE,
  }
  const lines = Object.entries(needsResults).map(([job, result]) => `- ${job}: ${result ?? 'missing'}`)
  const hasBadNeeds = Object.entries(needsResults).some(([key, result]) =>
    result !== 'success' && !(key === 'Baseline' && !baselineRequired && result === 'skipped'))

  let summaryWritten = false
  const flushSummary = () => {
    if (!summaryWritten) {
      summaryWritten = true
      writeSummary(lines.join('\n'))
    }
  }

  if (CANDIDATE !== 'success') {
    flushSummary()
    throw new Error('Candidate archive job did not succeed; required checks blocked')
  }

  const runId = env.GITHUB_RUN_ID
  const repository = ghRepo(env)
  if (!githubApi && (!env.GH_TOKEN || !env.GITHUB_API_URL || !runId || !repository)) {
    flushSummary()
    throw new Error('Missing GitHub Actions context (GH_TOKEN, GITHUB_API_URL, GITHUB_RUN_ID, GITHUB_REPOSITORY) for required checks gate')
  }
  const apiClient = githubApi ?? createGithubClient(env)

  try {
    const { identity, inventory } = await verifyCandidateWithInventory({
      manifestFile,
      commit: expectedCommit(env),
      expectedManifest: manifestFile,
      archivePath,
      digestPath,
      identityPath,
      env,
      fetchPublished,
    })
    const checked = await checkRun(runId, env.EXPECTED_RUN_HEAD_SHA || identity.commit, isTagPush(env) ? env.GITHUB_REF_NAME : null, {
      minDsh: inventory.endpoints.min,
      targetDsh: inventory.endpoints.target,
      versions: inventory.versions,
      baseline: baselineRequired,
      allowPendingRun: true,
      allowPendingSummary: true,
      repository,
      githubApi: apiClient,
    })

    lines.push(
      `- Candidate identity: ${identity.name}@${identity.version} (${identity.commit}) SHA-256 ${identity.sha256}`,
      `- DSH interval: [${inventory.endpoints.min}, ${inventory.endpoints.target}] (${inventory.versions.join(', ')})`,
      `- Verified jobs (${checked.observations.length}):`,
      ...checked.observations.map((item) => `  - ${item.name} [${item.taskType}, ${item.runner}, DSH ${item.dshVersion}]: ${item.status}/${item.conclusion ?? 'in_progress'}`),
    )
    flushSummary()

    if (hasBadNeeds) {
      throw new Error('A required upstream job result did not succeed')
    }
    return { identity, inventory, checked }
  } catch (error) {
    flushSummary()
    throw error
  }
}

// Compare both existing channels before doing anything irreversible; fail closed on network errors.
export async function publishVerified({ bytes, checksum, npm, github, report = summaryText }) {
  const compare = (label, expected, actual) => {
    if (!expected.equals(actual)) throw new Error(`${label} differs from the CI candidate; refusing to overwrite it`)
  }
  const checkNpm = async () => {
    const actual = await npm.download()
    if (actual) compare('npm tarball', bytes, actual)
    return Boolean(actual)
  }
  const checkGitHub = async () => {
    const found = await github.get()
    if (!found) return {}
    const actualArchive = await github.download(found, 'archive')
    const actualChecksum = await github.download(found, 'checksum')
    if (actualArchive) compare('GitHub tarball', bytes, actualArchive)
    if (actualChecksum) compare('GitHub SHA256 asset', checksum, actualChecksum)
    return { found, hasArchive: Boolean(actualArchive), hasChecksum: Boolean(actualChecksum) }
  }
  const npmExists = await checkNpm()
  const { found, hasArchive, hasChecksum } = await checkGitHub()
  if (!npmExists) await npm.upload()
  report(`- npm upload: ${npmExists ? 'skipped (same bytes)' : 'published with trusted publishing'}`)
  if (!await checkNpm()) throw new Error('The exact npm version is not downloadable after publication')
  report('- npm download: identical to the candidate')
  if (!found) await github.create()
  if (!hasArchive || !hasChecksum) await github.upload({ archive: !hasArchive, checksum: !hasChecksum })
  report(`- GitHub Release upload: ${hasArchive && hasChecksum ? 'skipped (same bytes)' : 'uploaded missing assets'}`)
  const after = await checkGitHub()
  if (!after.hasArchive || !after.hasChecksum) throw new Error('The GitHub Release is missing a required asset after publication')
  report('- GitHub Release download: tarball and SHA256 identical to the candidate')
  report('- DSH business probes: passed on the original archive in candidate CI; both downloads match that archive')
}

async function publish() {
  await releaseCheck(process.env.CANDIDATE_RUN)
  const tag = process.env.GITHUB_REF_NAME
  const prerelease = Boolean(releaseVersion(tag)[4])
  const npmTag = prerelease ? process.env.NPM_PRERELEASE_TAG : 'latest'
  if (!npmTag || (prerelease && npmTag === 'latest')) throw new Error('Set NPM_PRERELEASE_TAG to the project prerelease dist-tag before publishing a prerelease')
  const packument = `${registry}/${encodeURIComponent(manifest.name)}`
  const releasePath = `releases/tags/${encodeURIComponent(tag)}`
  const bytesAt = async (response) => response && Buffer.from(await response.arrayBuffer())
  const files = { archive, checksum: digestFile }
  await publishVerified({
    bytes: readFileSync(archive), checksum: readFileSync(digestFile),
    npm: {
      async download() {
        const dist = await (await request(`${packument}/${encodeURIComponent(tag)}`, { allowMissing: true }))?.json()
        if (!dist) return undefined
        const url = dist.dist?.tarball
        if (dist.name !== manifest.name || dist.version !== tag || !url || new URL(url).origin !== registry) throw new Error('Unexpected npm tarball metadata')
        return bytesAt(await request(url))
      },
      async upload() {
        const { ['dist-tags']: tags } = await (await request(packument)).json()
        const previous = tags?.[npmTag]
        if (previous) {
          if (isOlderRelease(tag, previous)) throw new Error(`Publishing ${tag} would move the ${npmTag} dist-tag backward from ${previous}`)
        }
        await run('publish the original tarball to npm', 'pnpm', ['publish', archive, '--access', 'public', '--no-git-checks', '--tag', npmTag, '--registry', registry], { cwd: root })
      },
    },
    github: {
      async get() {
        const release = await createGithubClient()(releasePath, { allowMissing: true })
        if (release && (release.tag_name !== tag || release.draft || release.prerelease !== prerelease)) throw new Error('Existing GitHub Release has a different tag or publication state')
        return release
      },
      async download(release, key) {
        const match = release.assets.filter(({ name }) => name === files[key].split(/[\\/]/).at(-1))
        if (match.length > 1 || (match.length && match[0].state !== 'uploaded')) throw new Error(`Existing GitHub ${key} asset is not uniquely downloadable`)
        return match.length ? bytesAt(await githubRequest(`releases/assets/${match[0].id}`, { accept: 'application/octet-stream' })) : undefined
      },
      create: () => run('create the GitHub Release', 'gh', ['release', 'create', tag, '--verify-tag', '--generate-notes', ...(prerelease ? ['--prerelease'] : [])], { cwd: root }),
      async upload(missing) {
        const assets = Object.entries(missing).filter(([, wanted]) => wanted).map(([key]) => files[key])
        if (assets.length) await run('attach the original assets without overwriting', 'gh', ['release', 'upload', tag, ...assets], { cwd: root })
      },
    },
  })
}

function assertExpectedRunnerEnv() {
  const { EXPECTED_PLATFORM, EXPECTED_ARCH, EXPECTED_NODE_VERSION } = process.env
  if (EXPECTED_PLATFORM && (process.platform !== EXPECTED_PLATFORM || process.arch !== EXPECTED_ARCH)) {
    throw new Error(`Expected ${EXPECTED_PLATFORM}/${EXPECTED_ARCH}, got ${process.platform}/${process.arch}`)
  }
  if (EXPECTED_NODE_VERSION && process.versions.node !== EXPECTED_NODE_VERSION) {
    throw new Error(`Expected Node ${EXPECTED_NODE_VERSION}, got ${process.versions.node}`)
  }
}

function assertTargetInsideCandidate(identity, packed, targetVersion) {
  const endpoints = readDshEndpoints(packed)
  if (compareSemver(endpoints.min, targetVersion) > 0 || compareSemver(targetVersion, endpoints.target) > 0) {
    throw new Error(`Target DSH ${targetVersion} lies outside candidate [${endpoints.min}, ${endpoints.target}]`)
  }
  if (!Array.isArray(identity?.dsh?.versions)) {
    throw new Error('Candidate metadata is missing DSH version inventory')
  }
  if (!identity.dsh.versions.includes(targetVersion)) {
    throw new Error(`Target DSH ${targetVersion} is missing from candidate inventory [${identity.dsh.versions.join(', ')}]`)
  }
}

export function assertWebProbeEvidence(web) {
  if (!web || typeof web !== 'object') {
    throw new Error('Web E2E probe exited without returning structured evidence')
  }
  if (!web.actualCliVersion || typeof web.actualCliVersion !== 'string') {
    throw new Error('Web E2E probe evidence is missing actualCliVersion')
  }
  if (!web.configurationExport || typeof web.configurationExport.entryName !== 'string') {
    throw new Error('Web E2E probe evidence is missing configurationExport')
  }
  const composerOptions = web.modes?.composerOptions
  if (!Array.isArray(composerOptions) || !['Cozy Solo', 'Cozy Lead'].every(name => composerOptions.includes(name))) {
    throw new Error('Web E2E probe evidence is missing composerOptions')
  }
  const cases = web.cases
  if (!cases || typeof cases !== 'object' || Array.isArray(cases) || Object.keys(cases).length === 0) {
    throw new Error('Web E2E probe evidence is missing functional cases')
  }
  for (const name of ['presetLibrary', 'delegation', 'coldRestartAndControls', 'settingsLayout']) {
    if (!Object.hasOwn(cases, name)) throw new Error(`Web E2E probe evidence is missing functional case ${name}`)
  }
  for (const [caseName, value] of Object.entries(cases)) {
    if (!value || typeof value !== 'object' || Array.isArray(value) || !Object.keys(value).length || value.ok === false) {
      throw new Error(`Web E2E functional case ${caseName} did not pass`)
    }
  }
  return { composerOptions, cases }
}

export function formatNativeConsumeSummary(identity, probe) {
  const { runtimeLoad, functional } = assertNativeProbeEvidence(probe)
  if (!probe?.actualCliVersion || !probe?.configurationExport?.entryName) {
    throw new Error('Native consume probe is missing CLI version or configurationExport evidence')
  }
  return [
    `- Native archive probe: ${identity.name}@${identity.version} (SHA-256 ${identity.sha256})`,
    `- Target: DSH ${probe.actualCliVersion}, ${process.platform}/${process.arch}, Node ${process.versions.node}`,
    `- Configuration export: entry=${probe.configurationExport.entryName}, enabled=${!probe.configurationExport.disabled}, entries=${probe.configurationExport.entryCount}`,
    `- Runtime load: modes=${runtimeLoad.modesLoaded.join(',')}, settings=${runtimeLoad.cozySettingsRegistered}, library=${runtimeLoad.presetLibraryRegistered}`,
    `- Functional probe: results=${functional.results.length}, delegation=${functional.delegation.length}, presetLibrary=${functional.presetLibrary}`,
  ].join('\n')
}

export function formatWebConsumeSummary(identity, web) {
  const { composerOptions, cases } = assertWebProbeEvidence(web)
  return [
    `- Web E2E probe: ${identity.name}@${identity.version} (SHA-256 ${identity.sha256})`,
    `- Target: DSH ${web.actualCliVersion}, ${process.platform}/${process.arch}, Node ${process.versions.node}`,
    `- Configuration export: entry=${web.configurationExport.entryName}, enabled=${!web.configurationExport.disabled}, entries=${web.configurationExport.entryCount}`,
    `- Runtime load: composerOptions=${composerOptions.join(',')}`,
    `- Functional Web E2E: cases=${Object.keys(cases).join(', ')}, totalMs=${web.timings?.suiteTotalMs ?? 'unknown'}`,
  ].join('\n')
}

async function prepareConsumeTarget() {
  const identity = await verifyCandidate()
  const packed = await readPackedManifest(archive)
  assertManifestsMatch(manifest, packed)
  assertExpectedRunnerEnv()
  const targetVersion = dshTarget()
  assertTargetInsideCandidate(identity, packed, targetVersion)
  return { identity, packed, targetVersion }
}

const stripDashSentinel = (args) => (args[0] === '--' ? args.slice(1) : args)

const tasks = {
  install: () => run('install dependencies', 'pnpm', ['install', '--frozen-lockfile', '--config.virtual-store-dir-max-length=48'], { cwd: root }),
  async test() {
    await runTestSuite({ cwd: root, includeNative: false, includeWeb: false, enforceProcessBudget: true })
  },
  async versions(args) {
    if (args.some((arg) => arg === '--published' || arg.startsWith('--published='))) {
      throw new Error('Production ci.mjs versions does not accept --published')
    }
    await runVersionsCli(args, { cwd: root })
  },
  async platforms() {
    const resolved = await resolveDshVersionRange({ manifest, cwd: root })
    const plan = planDshMatrix({ min: resolved.min, target: resolved.target, versions: resolved.versions })
    const versionsJson = JSON.stringify(plan.versions)
    const nativeJson = JSON.stringify(plan.native)
    const webJson = JSON.stringify(plan.web)
    const totalBytes = Buffer.byteLength(versionsJson) + Buffer.byteLength(nativeJson) + Buffer.byteLength(webJson)
    if (totalBytes > MAX_OUTPUT_BYTES) {
      throw new Error(`Matrix outputs require ${totalBytes} bytes, exceeding workflow output budget (${MAX_OUTPUT_BYTES}); refusing to truncate`)
    }
    output('min_dsh', plan.min)
    output('target_dsh', plan.target)
    output('versions', versionsJson)
    output('native_matrix', nativeJson)
    output('web_matrix', webJson)
    log(`Planned DSH [${plan.min}, ${plan.target}] (${resolved.source}): ${plan.versions.length} version(s), ${plan.native.length} native job(s), ${plan.web.length} web job(s)`)
  },
  async pack() {
    const commit = await head()
    if (expectedCommit() && commit !== expectedCommit()) throw new Error('The packing checkout is not at the CI commit')
    const tag = isTagPush() ? process.env.GITHUB_REF_NAME : null
    if (tag !== null) {
      releaseVersion(tag)
      if (tag !== manifest.version) throw new Error(`Tag ${tag} must match package version ${manifest.version}`)
    }
    mkdirSync(join(root, 'dist'), { recursive: true })
    await run('pack one archive', 'pnpm', ['pack', '--out', archive], { cwd: root })
    const sha256 = digest(archive)
    writeFileSync(digestFile, sha256 + '\n')

    const packed = await readPackedManifest(archive)
    assertManifestsMatch(manifest, packed)
    const resolved = await resolveDshVersionRange({ manifest: packed, cwd: root })
    if (process.env.EXPECTED_VERSIONS) {
      const planned = JSON.parse(process.env.EXPECTED_VERSIONS)
      if (JSON.stringify(planned) !== JSON.stringify(resolved.versions)) {
        throw new Error(`Packed DSH inventory [${resolved.versions.join(', ')}] changed from planned [${planned.join(', ')}]`)
      }
    }
    const plan = planDshMatrix({ min: resolved.min, target: resolved.target, versions: resolved.versions })
    writeFileSync(identityFile, JSON.stringify({
      name: manifest.name,
      version: manifest.version,
      commit,
      tag,
      sha256,
      dsh: {
        min: resolved.min,
        target: resolved.target,
        range: resolved.range,
        source: resolved.source,
        versions: resolved.versions,
      },
      matrix: {
        nativeCount: plan.native.length,
        webCount: plan.web.length,
      },
    }, null, 2) + '\n')
    console.log(sha256)
  },
  async verify() {
    await verifyCandidateWithInventory()
    log('The archive, candidate identity, and DSH inventory match')
  },
  async fetch(args) {
    const { values } = parseArgs({ args: stripDashSentinel(args), options: { version: { type: 'string' } } })
    await fetchDsh(values.version ?? dshTarget())
  },
  async consume() {
    const { identity, targetVersion } = await prepareConsumeTarget()
    const probe = await probeArchive(archive, targetVersion)
    summaryText(formatNativeConsumeSummary(identity, probe))
  },
  async 'consume-web'() {
    const { identity, targetVersion } = await prepareConsumeTarget()
    const { runWebSuite } = await import('./web.mjs')
    const web = await runWebSuite({ tgz: archive, version: targetVersion })
    summaryText(formatWebConsumeSummary(identity, web))
  },
  async probe(args) {
    const { values, positionals } = parseArgs({ args: stripDashSentinel(args), allowPositionals: true, options: { version: { type: 'string' } } })
    await probeArchive(positionals[0] ?? archive, values.version ?? dshTarget())
  },
  source: gitSource,
  async summary() {
    const lines = [
      `Platform ${process.platform}/${process.arch}, ${osVersion()}`,
      `Node ${process.version}, pnpm ${await optional(() => read('pnpm version', 'pnpm', ['--version']))}`,
      `DSH ${await optional(dshTarget)}, commit ${expectedCommit() ?? await optional(head)}`,
    ]
    if (process.env.ImageOS) lines.push(`Image ${process.env.ImageOS} ${process.env.ImageVersion ?? ''}`.trim())
    if (process.platform === 'win32') {
      const script = "'{0} {1}' -f $PSVersionTable.PSVersion, $PSVersionTable.PSEdition"
      lines.push(`PowerShell ${await optional(() => read('PowerShell version', 'pwsh', ['-NoLogo', '-NoProfile', '-Command', script]))}`)
    }
    if (existsSync(archive)) lines.push(`SHA-256 ${digest(archive)}`)
    if (existsSync(identityFile)) {
      const identity = json(identityFile)
      if (identity?.dsh?.versions) {
        lines.push(`Candidate ${identity.name}@${identity.version}, DSH [${identity.dsh.min}, ${identity.dsh.target}] -> [${identity.dsh.versions.join(', ')}]`)
      }
      if (identity?.matrix) {
        lines.push(`Matrix plan: ${identity.matrix.nativeCount} native, ${identity.matrix.webCount} web`)
      }
    }
    summaryText(lines.map((line) => `- ${line}`).join('\n'))
  },
  async report() {
    await reportRunChecks()
  },
  'release-dispatch': () => dispatchRelease(),
  'release-check': ([runId]) => releaseCheck(runId ?? process.env.CANDIDATE_RUN),
  publish,
}

if (import.meta.main) {
  const [name, ...args] = process.argv.slice(2)
  const task = Object.hasOwn(tasks, name) && tasks[name]
  if (!task) throw new Error(`Usage: node scripts/ci.mjs <${Object.keys(tasks).join('|')}>`)
  await task(args)
}
