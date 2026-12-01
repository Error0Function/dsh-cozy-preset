import { hash } from 'node:crypto'
import { appendFileSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir, version as osVersion } from 'node:os'
import { join, relative, resolve } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { parseArgs } from 'node:util'
import { fetchDsh, log, read, run } from './commands.mjs'

// Workflow steps call one task here, so they run the same under the default shell of every runner.
const root = fileURLToPath(new URL('..', import.meta.url))
const manifest = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8'))
const archive = join(root, 'dist', manifest.name.replace(/^@/, '').replace('/', '-') + '.tgz')
const digestFile = join(root, 'dist', 'SHA256')
const identityFile = join(root, 'dist', 'candidate.json')
const probeFile = join(root, 'tests', 'native', 'probe.mjs')
const probePatch = join(root, 'tests', 'native', 'patch.mjs')

const hostedPlatforms = [
  { runner: 'ubuntu-26.04', platform: 'linux', arch: 'x64' },
  { runner: 'ubuntu-26.04-arm', platform: 'linux', arch: 'arm64' },
  { runner: 'windows-2025', platform: 'win32', arch: 'x64' },
  { runner: 'windows-11-arm', platform: 'win32', arch: 'arm64' },
  { runner: 'macos-26-intel', platform: 'darwin', arch: 'x64' },
  { runner: 'macos-26', platform: 'darwin', arch: 'arm64' },
]
const digest = (file) => hash('sha256', readFileSync(file)).toUpperCase()

// The DSH packages in devDependencies share one exact version: the development target.
function dshVersion() {
  const versions = new Set(Object.entries(manifest.devDependencies ?? {})
    .filter(([name]) => name === '@deepseek-ai/dsh' || name.startsWith('@deepseek-ai/dsh-'))
    .map(([, version]) => version))
  const [version] = versions
  if (versions.size !== 1 || !/^\d+\.\d+\.\d+(-[0-9A-Za-z.-]+)?$/.test(version)) {
    throw new Error('The @deepseek-ai/dsh* devDependencies must share one exact version; otherwise pass --version')
  }
  return version
}

function scratchDir(prefix) {
  return mkdtempSync(join(resolve(process.env.RUNNER_TEMP || tmpdir()), prefix))
}

// Installs the archive with the DSH CLI in a throwaway home and runs the project's native probe.
async function probe(input, version) {
  const target = realpathSync(input)
  await nativeProbe(version, (cli, options) => cli('install the archive', ['plugin', '--profile', 'headless', 'add', target, '--ignore-scripts'], options))
}

async function nativeProbe(version, install) {
  if (!existsSync(probeFile)) throw new Error('Missing the native probe tests/native/probe.mjs')
  const scratch = scratchDir('dsh-native-')
  try {
    const env = { ...process.env, DSH_HOME: join(scratch, 'home'), DSH_TELEMETRY_DISABLED: '1' }
    const patch = join(scratch, 'probe.patch.yml')
    const row = { id: 'native-probe', name: pathToFileURL(realpathSync(probeFile)).href }
    const options = { cwd: scratch, env }

    try {
      const bin = await fetchDsh(version)
      const extra = existsSync(probePatch) ? await (await import(pathToFileURL(probePatch).href)).patches(bin) : []
      // JSON is valid YAML, so the patch needs no YAML serializer.
      writeFileSync(patch, JSON.stringify([{ id: 'headless-runner', disabled: true }, ...extra, { insert: [row] }], null, 2) + '\n')
      const cli = (name, args, overrides) => run(name, process.execPath, [bin, ...args], { ...options, ...overrides })
      await cli('check the DSH CLI', ['--version'])
      await install(cli, options)
      await cli('run the native probe', ['--profile', 'headless', '--patch', patch, 'probe'])
    } catch (error) {
      reportHome(env.DSH_HOME)
      throw error
    }
  } finally {
    try { rmSync(scratch, { recursive: true, force: true, maxRetries: 3 }) } catch (error) { console.warn(`Cleanup skipped: ${error.message}`) }
  }
}

// Lists the throwaway DSH home and prints the end of its log files, so a failed probe leaves evidence.
function reportHome(home) {
  if (!existsSync(home)) return log(`DSH home ${home} was not created`)
  const files = []
  const walk = (dir, depth) => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const path = join(dir, entry.name)
      if (entry.isDirectory()) { if (depth < 6 && entry.name !== 'node_modules') walk(path, depth + 1) }
      else files.push({ path, size: statSync(path).size, time: statSync(path).mtimeMs })
    }
  }
  walk(home, 0)
  console.log('::group::DSH home after the failure')
  for (const file of files.slice(0, 200)) console.log(`${relative(home, file.path)} (${file.size} bytes)`)
  const logs = files.filter((file) => /\.(log|jsonl)$/i.test(file.path)).sort((a, b) => b.time - a.time).slice(0, 5)
  for (const file of logs) {
    console.log(`--- last 40 lines of ${relative(home, file.path)}`)
    console.log(readFileSync(file.path, 'utf8').split(/\r?\n/).slice(-40).join('\n'))
  }
  console.log('::endgroup::')
}


const shaPattern = /^[0-9a-f]{40}$/
const versionPattern = /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-([0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*))?$/
export function releaseVersion(value) {
  const match = versionPattern.exec(value)
  if (!match || match[4]?.split('.').some((part) => /^0\d+$/.test(part))) throw new Error(`Expected a release SemVer without v or build metadata: ${value}`)
  return match
}

export function isOlderRelease(next, existing) {
  const a = releaseVersion(next), b = releaseVersion(existing)
  const changed = [1, 2, 3].find((i) => a[i] !== b[i])
  if (changed) return BigInt(a[changed]) < BigInt(b[changed])
  if (!a[4] || !b[4]) return Boolean(a[4])
  const left = a[4].split('.'), right = b[4].split('.')
  for (let i = 0; i < Math.min(left.length, right.length); i++) {
    if (left[i] === right[i]) continue
    const numeric = /^\d+$/
    const n = numeric.test(left[i]), m = numeric.test(right[i])
    return n && m ? BigInt(left[i]) < BigInt(right[i]) : n !== m ? n : left[i] < right[i]
  }
  return left.length < right.length
}


const git = (name, args, options) => read(name, 'git', args, { cwd: root, ...options })
const head = () => git('resolve checkout commit', ['rev-parse', 'HEAD'])
const registry = 'https://registry.npmjs.org'
const ghRepo = () => process.env.GITHUB_REPOSITORY
const isTagPush = () => process.env.GITHUB_EVENT_NAME === 'push' && process.env.GITHUB_REF_TYPE === 'tag'
const expectedCommit = () => process.env.GITHUB_SHA
const dshTarget = () => process.env.CI_DSH_VERSION || dshVersion()
const json = (file) => JSON.parse(readFileSync(file, 'utf8'))
const output = (key, value) => process.env.GITHUB_OUTPUT ? appendFileSync(process.env.GITHUB_OUTPUT, `${key}=${value}\n`) : console.log(value)
const optional = async (get) => {
  try { return await get() } catch (error) { return `unavailable (${error.message})` }
}
const summaryText = (text) => {
  if (process.env.GITHUB_STEP_SUMMARY) appendFileSync(process.env.GITHUB_STEP_SUMMARY, text + '\n')
  console.log(text)
}

export function assertIdentity({ tag, version, commit, refCommit, artifact }) {
  releaseVersion(tag)
  if (tag !== version || tag !== artifact.tag || tag !== artifact.version) throw new Error(`Tag ${tag} must match package and candidate versions`)
  if (!shaPattern.test(commit) || commit !== refCommit || commit !== artifact.commit) throw new Error(`Tag ${tag}, the CI run and artifact must identify the same full commit`)
}

async function verifyCandidate({ manifestFile = manifest, commit = expectedCommit() } = {}) {
  const identity = json(identityFile)
  if (identity.name !== manifestFile.name || (manifestFile.version && identity.version !== manifestFile.version) || typeof identity.version !== 'string' || !shaPattern.test(identity.commit) || (commit && identity.commit !== commit)) {
    throw new Error('The candidate does not identify the expected package and source commit')
  }
  if (digest(archive) !== identity.sha256 || identity.sha256 !== readFileSync(digestFile, 'utf8').trim()) {
    throw new Error('The candidate archive does not match its recorded SHA-256')
  }
  const packed = JSON.parse(await read('read the packed package.json', 'tar', ['-xOf', archive, 'package/package.json']))
  if (packed.name !== identity.name || packed.version !== identity.version) throw new Error('The packed package.json does not match the candidate')
  return identity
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
        refs = await git('resolve the authenticated Git source', args, { env: { ...process.env, GIT_TERMINAL_PROMPT: '0', GIT_CONFIG_COUNT: '2', GIT_CONFIG_KEY_1: 'http.https://github.com/.extraheader', GIT_CONFIG_VALUE_1: auth } })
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


const api = (path, options) => request(`${process.env.GITHUB_API_URL}/repos/${ghRepo()}/${path}`, options)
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
const github = (path, options = {}) => api(path, { token: process.env.GH_TOKEN, accept: 'application/vnd.github+json', ...options })
const githubJson = async (path, options) => (await github(path, options))?.json()

async function tagCommit(tag) {
  let { object } = await githubJson(`git/ref/tags/${encodeURIComponent(tag)}`)
  while (object.type === 'tag') ({ object } = await githubJson(`git/tags/${object.sha}`))
  if (object.type !== 'commit') throw new Error(`Tag ${tag} does not point to a commit`)
  return object.sha
}

export function assertCandidateRun(runInfo, jobs, { repository, commit, tag, baseline }) {
  if (!/^\.github\/workflows\/ci\.yml(?:@refs\/tags\/[^/]+)?$/.test(runInfo.path) || runInfo.event !== 'push' || runInfo.status !== 'completed' || runInfo.conclusion !== 'success' || runInfo.head_sha !== commit || runInfo.head_repository?.full_name !== repository || (runInfo.head_branch && runInfo.head_branch !== tag)) {
    throw new Error('Expected a completed, successful CI run from this repository and tag commit')
  }
  const required = [
    ['Candidate archive', 'ubuntu-26.04'], ['Required checks', 'ubuntu-26.04'],
    ...hostedPlatforms.map(({ runner }) => [`Archive probe (${runner})`, runner]),
    ...['ubuntu-26.04', 'windows-2025'].flatMap((runner) => [[`Full tests (${runner})`, runner], [`Git source (${runner})`, runner]]),
    ...(baseline ? [['Minimum DSH archive probe (ubuntu-26.04)', 'ubuntu-26.04']] : []),
  ]
  for (const [name, runner] of required) {
    const matches = jobs.filter((job) => job.name === name)
    if (matches.length !== 1 || matches[0].conclusion !== 'success' || !matches[0].labels.includes(runner)) throw new Error(`CI did not pass ${name} on ${runner}`)
  }
  if (jobs.some((job) => job.conclusion !== 'success' && (baseline || job.name !== 'Minimum DSH archive probe (ubuntu-26.04)' || job.conclusion !== 'skipped'))) throw new Error('A job in the candidate CI run did not succeed')
}

async function checkRun(runId, commit, tag) {
  if (!/^\d+$/.test(runId ?? '')) throw new Error('Expected a numeric CI run ID')
  const path = `actions/runs/${runId}`
  const runInfo = await githubJson(path)
  const { jobs } = await githubJson(`${path}/jobs?filter=latest&per_page=100`)
  assertCandidateRun(runInfo, jobs, { repository: ghRepo(), commit, tag, baseline: process.env.BASELINE_REQUIRED === 'true' })
  log(`CI run ${runId} passed for ${tag} @ ${commit}`)
}

async function dispatchRelease() {
  const event = json(process.env.GITHUB_EVENT_PATH).workflow_run
  const identity = await verifyCandidate({ manifestFile: { name: manifest.name }, commit: event.head_sha })
  const source = await githubJson(`contents/package.json?ref=${identity.commit}`)
  const taggedManifest = JSON.parse(Buffer.from(source.content, 'base64').toString('utf8'))
  if (taggedManifest.name !== manifest.name) throw new Error('The tagged package must match this repository')
  releaseVersion(identity.tag)
  assertIdentity({ tag: identity.tag, version: taggedManifest.version, commit: event.head_sha, refCommit: await tagCommit(identity.tag), artifact: identity })
  await checkRun(String(event.id), event.head_sha, identity.tag)
  await github('actions/workflows/release.yml/dispatches', { body: { ref: identity.tag, inputs: { candidate_run: String(event.id) } } })
  summaryText(`Queued release at tag ${identity.tag} for CI run ${event.id}, SHA-256 ${identity.sha256}.`)
}

async function releaseCheck(runId) {
  const { GITHUB_REF_TYPE, GITHUB_REF_NAME: tag } = process.env
  if (GITHUB_REF_TYPE !== 'tag') throw new Error('The release must run on the tag ref')
  const repo = manifest.repository?.url?.replace(/^git\+/, '').replace(/\.git$/, '')
  if (repo?.toLowerCase() !== `https://github.com/${ghRepo()}`.toLowerCase()) throw new Error('The package repository does not match the workflow repository')
  const identity = await verifyCandidate()
  const commit = await head()
  assertIdentity({ tag, version: manifest.version, commit: expectedCommit(), refCommit: await tagCommit(tag), artifact: identity })
  if (commit !== expectedCommit()) throw new Error('The release checkout is not the tagged commit')
  await checkRun(runId, commit, tag)
  summaryText(`Release ${tag}, commit ${commit}, CI run ${runId}, SHA-256 ${identity.sha256}.`)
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
          if (isOlderRelease(tag, previous)) throw new Error(`Publishing ${tag} would move the ${npmTag} dist-tag backward from ${previous}`)        }
        await run('publish the original tarball to npm', 'pnpm', ['publish', archive, '--access', 'public', '--no-git-checks', '--tag', npmTag, '--registry', registry], { cwd: root })
      },
    },
    github: {
      async get() {
        const release = await githubJson(releasePath, { allowMissing: true })
        if (release && (release.tag_name !== tag || release.draft || release.prerelease !== prerelease)) throw new Error('Existing GitHub Release has a different tag or publication state')
        return release
      },
      async download(release, key) {
        const match = release.assets.filter(({ name }) => name === files[key].split(/[\\/]/).at(-1))
        if (match.length > 1 || (match.length && match[0].state !== 'uploaded')) throw new Error(`Existing GitHub ${key} asset is not uniquely downloadable`)
        return match.length ? bytesAt(await github(`releases/assets/${match[0].id}`, { accept: 'application/octet-stream' })) : undefined
      },
      create: () => run('create the GitHub Release', 'gh', ['release', 'create', tag, '--verify-tag', '--generate-notes', ...(prerelease ? ['--prerelease'] : [])], { cwd: root }),
      async upload(missing) {
        const assets = Object.entries(missing).filter(([, wanted]) => wanted).map(([key]) => files[key])
        if (assets.length) await run('attach the original assets without overwriting', 'gh', ['release', 'upload', tag, ...assets], { cwd: root })
      },
    },
  })
}

const tasks = {
  install: () => run('install dependencies', 'pnpm', ['install', '--frozen-lockfile', '--config.virtual-store-dir-max-length=48'], { cwd: root }),
  async test() {
    const env = { ...process.env, DSH_HOME: scratchDir('dsh-tests-'), DSH_TELEMETRY_DISABLED: '1' }
    try {
      await run('type check', 'pnpm', ['run', '--if-present', 'typecheck'], { cwd: root, env })
      await run('tests', 'pnpm', ['test'], { cwd: root, env })
    } finally {
      rmSync(env.DSH_HOME, { recursive: true, force: true, maxRetries: 3 })
    }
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
    writeFileSync(identityFile, JSON.stringify({ name: manifest.name, version: manifest.version, commit, tag, sha256 }, null, 2) + '\n')
    console.log(sha256)
  },
  async verify() { await verifyCandidate(); log('The archive and candidate identity match') },
  platforms() {
    output('runners', JSON.stringify(hostedPlatforms))
  },
  async fetch(args) {
    const { values } = parseArgs({ args, options: { version: { type: 'string' } } })
    await fetchDsh(values.version ?? dshTarget())
  },
  async consume() {
    await verifyCandidate()
    const { EXPECTED_PLATFORM, EXPECTED_ARCH } = process.env
    if (EXPECTED_PLATFORM && (process.platform !== EXPECTED_PLATFORM || process.arch !== EXPECTED_ARCH)) throw new Error(`Expected ${EXPECTED_PLATFORM}/${EXPECTED_ARCH}, got ${process.platform}/${process.arch}`)
    await probe(archive, dshTarget())
  },
  async probe(args) {
    const { values, positionals } = parseArgs({ args, allowPositionals: true, options: { version: { type: 'string' } } })
    await probe(positionals[0] ?? archive, values.version ?? dshTarget())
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
    summaryText(lines.map((line) => `- ${line}`).join('\n'))
  },
  report() {
    const { CANDIDATE, TESTS, SOURCE, CONSUMPTION, BASELINE, BASELINE_REQUIRED } = process.env
    const results = { Candidate: CANDIDATE, Tests: TESTS, Source: SOURCE, Consumption: CONSUMPTION, Baseline: BASELINE }
    summaryText(Object.entries(results).map(([job, result]) => `- ${job}: ${result}`).join('\n'))
    if (Object.entries(results).some(([key, result]) => result !== 'success' && !(key === 'Baseline' && BASELINE_REQUIRED !== 'true' && result === 'skipped'))) throw new Error('A required job did not succeed')
  },
  'release-dispatch': dispatchRelease,
  'release-check': ([runId]) => releaseCheck(runId ?? process.env.CANDIDATE_RUN),
  publish,
}

if (import.meta.main) {
  const [name, ...args] = process.argv.slice(2)
  const task = Object.hasOwn(tasks, name) && tasks[name]
  if (!task) throw new Error(`Usage: node scripts/ci.mjs <${Object.keys(tasks).join('|')}>`)
  await task(args)
}
