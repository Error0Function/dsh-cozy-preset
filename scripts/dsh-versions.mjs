import { readFileSync } from 'node:fs'
import { dirname, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { parseArgs } from 'node:util'
import { read } from './commands.mjs'

const root = dirname(dirname(fileURLToPath(import.meta.url)))
const versionPattern = /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-([0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*))?$/
const minRangePattern = /^>=\s*([^\s]+)$/

/** Validate a release SemVer string without a leading `v` or build metadata. */
export function releaseVersion(value) {
  if (typeof value !== 'string') throw new Error(`Expected a release SemVer string, got ${typeof value}`)
  const match = versionPattern.exec(value)
  if (!match || match[4]?.split('.').some((part) => /^0\d+$/.test(part))) {
    throw new Error(`Expected a release SemVer without v or build metadata: ${value}`)
  }
  return match
}

/** Parse a release SemVer string into comparable numeric and prerelease fields. */
export function parseSemver(value) {
  const match = releaseVersion(value)
  return {
    raw: value,
    major: BigInt(match[1]),
    minor: BigInt(match[2]),
    patch: BigInt(match[3]),
    prerelease: match[4] ? match[4].split('.') : [],
  }
}

/** Compare two release SemVer strings according to SemVer 2.0.0 precedence. */
export function compareSemver(left, right) {
  const a = typeof left === 'string' ? parseSemver(left) : left
  const b = typeof right === 'string' ? parseSemver(right) : right
  for (const field of ['major', 'minor', 'patch']) {
    if (a[field] !== b[field]) return a[field] < b[field] ? -1 : 1
  }
  if (a.prerelease.length === 0 && b.prerelease.length === 0) return 0
  if (a.prerelease.length === 0) return 1
  if (b.prerelease.length === 0) return -1
  const limit = Math.min(a.prerelease.length, b.prerelease.length)
  const numeric = /^\d+$/
  for (let i = 0; i < limit; i++) {
    const x = a.prerelease[i]
    const y = b.prerelease[i]
    if (x === y) continue
    const xNum = numeric.test(x)
    const yNum = numeric.test(y)
    if (xNum && yNum) return BigInt(x) < BigInt(y) ? -1 : 1
    if (xNum !== yNum) return xNum ? -1 : 1
    return x < y ? -1 : 1
  }
  if (a.prerelease.length === b.prerelease.length) return 0
  return a.prerelease.length < b.prerelease.length ? -1 : 1
}

/** Return true when `next` precedes `existing` in SemVer order. */
export function isOlderRelease(next, existing) {
  return compareSemver(next, existing) < 0
}

/** Sort and deduplicate release SemVer strings in ascending SemVer order. */
export function sortUniqueSemver(versions, label = 'version list') {
  if (!Array.isArray(versions)) throw new Error(`Expected an array for ${label}`)
  const unique = new Map()
  for (const item of versions) {
    const parsed = parseSemver(item)
    if (!unique.has(parsed.raw)) unique.set(parsed.raw, parsed)
  }
  return [...unique.values()].sort(compareSemver).map((item) => item.raw)
}

/** Read the single exact `@deepseek-ai/dsh*` version declared in `devDependencies`. */
export function readTargetDshVersion(manifest) {
  const versions = new Set(
    Object.entries(manifest?.devDependencies ?? {})
      .filter(([name]) => name === '@deepseek-ai/dsh' || name.startsWith('@deepseek-ai/dsh-'))
      .map(([, version]) => version),
  )
  if (versions.size === 0) {
    throw new Error('Missing @deepseek-ai/dsh* in devDependencies')
  }
  const [version] = versions
  if (versions.size !== 1) {
    throw new Error(`The @deepseek-ai/dsh* devDependencies must share one exact version (found ${[...versions].join(', ')})`)
  }
  releaseVersion(version)
  return version
}

/** Parse `engines.dsh` strictly in the project's `>=<exact-semver>` format. */
export function readMinimumDshVersion(manifest) {
  const raw = manifest?.engines?.dsh
  if (typeof raw !== 'string' || !raw.trim()) {
    throw new Error('Missing engines.dsh in package.json')
  }
  const range = raw.trim()
  const match = minRangePattern.exec(range)
  if (!match) {
    throw new Error(`Unsupported engines.dsh range (expected >=<version>): ${range}`)
  }
  const min = parseSemver(match[1]).raw
  return { min, range }
}

/** Extract and validate endpoints `[B, T]` from a plugin `package.json` manifest. */
export function readDshEndpoints(manifest) {
  const target = readTargetDshVersion(manifest)
  const { min, range } = readMinimumDshVersion(manifest)
  if (compareSemver(min, target) > 0) {
    throw new Error(`Invalid DSH version interval: minimum ${min} exceeds target ${target}`)
  }
  return { min, target, range }
}

/** Fetch official published versions of `@deepseek-ai/dsh` directly from the npm registry HTTP API. */
export async function fetchPublishedDshVersionsFromRegistry({
  packageName = '@deepseek-ai/dsh',
  registry = 'https://registry.npmjs.org',
  fetchImpl = fetch,
} = {}) {
  const base = registry.replace(/\/+$/, '')
  const url = `${base}/${encodeURIComponent(packageName)}`
  const response = await fetchImpl(url, {
    headers: { Accept: 'application/vnd.npm.install-v1+json, application/json' },
    signal: AbortSignal.timeout(60_000),
  })
  if (!response.ok) {
    throw new Error(`Registry query for ${packageName} failed: HTTP ${response.status}`)
  }
  let payload
  try {
    payload = await response.json()
  } catch (error) {
    throw new Error(`Invalid JSON from npm registry for ${packageName}: ${error.message}`)
  }
  const versions = payload?.versions && typeof payload.versions === 'object'
    ? Object.keys(payload.versions)
    : []
  if (versions.length === 0) {
    throw new Error(`Published version list for ${packageName} from registry is empty or invalid`)
  }
  return versions
}

/**
 * Fetch official published versions of `@deepseek-ai/dsh` via `pnpm view`, falling back to
 * the official npm registry HTTP API when `pnpm` is absent from PATH.
 */
export async function fetchPublishedDshVersions({
  packageName = '@deepseek-ai/dsh',
  cwd = root,
  env = process.env,
  registry = 'https://registry.npmjs.org',
  fetchImpl,
} = {}) {
  const queryEnv = Object.fromEntries(
    Object.entries(env).filter(([key]) => !/^(?:npm|pnpm)_config_.*registry$/i.test(key)),
  )
  queryEnv.npm_config_update_notifier = 'false'
  queryEnv.npm_config_loglevel = 'error'
  queryEnv.npm_config_registry = registry
  queryEnv.PNPM_CONFIG_REGISTRY = registry
  queryEnv.NO_UPDATE_NOTIFIER = '1'
  let raw
  try {
    raw = await read(
      `list published ${packageName} versions`,
      'pnpm',
      ['view', packageName, 'versions', '--json', '--registry', registry, '--ignore-workspace'],
      {
        cwd,
        env: queryEnv,
        quiet: true,
      },
    )
  } catch (error) {
    if (error?.code === 'ENOENT' || /\bpnpm was not found\b/i.test(error?.message ?? '')) {
      return fetchPublishedDshVersionsFromRegistry({ packageName, registry, fetchImpl })
    }
    throw error
  }
  let parsed
  try {
    parsed = JSON.parse(raw)
  } catch (error) {
    throw new Error(`Invalid JSON from pnpm view ${packageName} versions: ${error.message}`)
  }
  const list = typeof parsed === 'string' ? [parsed] : parsed
  if (!Array.isArray(list) || list.length === 0) {
    throw new Error(`Published version list for ${packageName} is empty or invalid`)
  }
  return list
}

function resolveEndpoints(options = {}) {
  const { manifest, manifestPath, min, target, cwd = root } = options
  const loadedManifest = manifest ?? (min !== undefined && target !== undefined
    ? undefined
    : JSON.parse(readFileSync(resolve(cwd, manifestPath ?? 'package.json'), 'utf8')))

  let resolvedMin = min
  let resolvedTarget = target
  let range
  if (loadedManifest !== undefined) {
    if (resolvedMin === undefined && resolvedTarget === undefined) {
      return readDshEndpoints(loadedManifest)
    }
    if (resolvedMin === undefined) {
      const lower = readMinimumDshVersion(loadedManifest)
      resolvedMin = lower.min
      range = lower.range
    }
    if (resolvedTarget === undefined) {
      resolvedTarget = readTargetDshVersion(loadedManifest)
    }
  }
  if (typeof resolvedMin !== 'string' || !resolvedMin) {
    throw new Error('Missing lower endpoint B')
  }
  if (typeof resolvedTarget !== 'string' || !resolvedTarget) {
    throw new Error('Missing target endpoint T')
  }
  parseSemver(resolvedMin)
  parseSemver(resolvedTarget)
  if (compareSemver(resolvedMin, resolvedTarget) > 0) {
    throw new Error(`Invalid DSH version interval: minimum ${resolvedMin} exceeds target ${resolvedTarget}`)
  }
  return { min: resolvedMin, target: resolvedTarget, range }
}

/**
 * Resolve all DSH versions in the closed interval `[B, T]` (including prereleases),
 * sorted ascending and deduplicated. Equal endpoints return `[T]` without network access
 * unless an explicit `published` list is injected to verify against.
 */
export async function resolveDshVersionRange(options = {}) {
  const { published, fetchPublished, packageName = '@deepseek-ai/dsh', cwd = root, env = process.env } = options
  const { min, target, range } = resolveEndpoints(options)

  if (published === undefined && min === target) {
    return { min, target, range, source: 'equal-endpoints', versions: [target] }
  }

  const rawPublished = published !== undefined
    ? published
    : await (fetchPublished ? fetchPublished() : fetchPublishedDshVersions({ packageName, cwd, env }))

  const sortedPublished = sortUniqueSemver(rawPublished, `published ${packageName} versions`)
  const known = new Set(sortedPublished)
  if (!known.has(min)) {
    throw new Error(`Missing lower endpoint ${min} in published ${packageName} versions`)
  }
  if (!known.has(target)) {
    throw new Error(`Missing target endpoint ${target} in published ${packageName} versions`)
  }

  const versions = sortedPublished.filter((version) =>
    compareSemver(min, version) <= 0 && compareSemver(version, target) <= 0)
  return {
    min,
    target,
    range,
    source: published !== undefined ? 'injected' : 'registry',
    versions,
  }
}

/**
 * Validate a candidate DSH version list against `[B, T]` and the authoritative published
 * release list (resolved via `published`, `fetchPublished`, or `pnpm view`).
 */
export async function validateVersionInventory(options = {}) {
  const { versions, published, fetchPublished, packageName = '@deepseek-ai/dsh', cwd = root, env = process.env } = options
  const { min, target, range } = resolveEndpoints(options)
  if (!Array.isArray(versions) || versions.length === 0) {
    throw new Error('Candidate version list must be a non-empty array')
  }

  const errors = []
  const seen = new Set()
  const duplicates = new Set()
  const parsed = []
  let unsorted = false

  for (const item of versions) {
    let current
    try {
      current = parseSemver(item)
    } catch (error) {
      errors.push(error.message)
      continue
    }
    if (seen.has(current.raw)) duplicates.add(current.raw)
    seen.add(current.raw)
    if (parsed.length > 0 && compareSemver(parsed.at(-1), current) > 0) {
      unsorted = true
    }
    parsed.push(current)
  }

  if (duplicates.size > 0) errors.push(`Duplicate versions: ${[...duplicates].join(', ')}`)
  if (unsorted) errors.push('Version list is not sorted in ascending SemVer order')
  if (!seen.has(min)) errors.push(`Missing lower endpoint ${min}`)
  if (!seen.has(target)) errors.push(`Missing target endpoint ${target}`)

  const outOfRange = parsed
    .filter((item) => compareSemver(min, item) > 0 || compareSemver(item, target) > 0)
    .map((item) => item.raw)
  if (outOfRange.length > 0) {
    errors.push(`Out-of-range versions outside [${min}, ${target}]: ${outOfRange.join(', ')}`)
  }

  let expected
  try {
    expected = (await resolveDshVersionRange({
      min,
      target,
      published,
      fetchPublished,
      packageName,
      cwd,
      env,
    })).versions
  } catch (error) {
    errors.push(error instanceof Error ? error.message : String(error))
  }

  if (expected) {
    const expectedSet = new Set(expected)
    const unexpected = [...seen].filter((item) => !expectedSet.has(item))
    if (unexpected.length > 0) {
      errors.push(`Unpublished or unexpected versions: ${unexpected.join(', ')}`)
    }
    const missingIntermediate = expected.filter((item) =>
      item !== min && item !== target && !seen.has(item))
    if (missingIntermediate.length > 0) {
      errors.push(`Missing intermediate versions in [${min}, ${target}]: ${missingIntermediate.join(', ')}`)
    }
  }

  if (errors.length > 0) {
    throw new Error(`Invalid DSH version inventory: ${errors.join('; ')}`)
  }
  return { min, target, range, versions: parsed.map((item) => item.raw) }
}

function readJsonArg(value) {
  const trimmed = value.trim()
  const text = trimmed.startsWith('[') ? trimmed : readFileSync(resolve(trimmed), 'utf8')
  return JSON.parse(text)
}

export async function runVersionsCli(args = process.argv.slice(2), { cwd = root, env = process.env } = {}) {
  const { values } = parseArgs({
    args,
    allowPositionals: false,
    options: {
      manifest: { type: 'string' },
      min: { type: 'string' },
      target: { type: 'string' },
      published: { type: 'string' },
      verify: { type: 'string' },
    },
  })
  const published = values.published !== undefined ? readJsonArg(values.published) : undefined
  const baseOptions = {
    cwd,
    env,
    manifestPath: values.manifest,
    min: values.min,
    target: values.target,
    published,
  }
  const result = values.verify !== undefined
    ? await validateVersionInventory({ ...baseOptions, versions: readJsonArg(values.verify) })
    : await resolveDshVersionRange(baseOptions)
  process.stdout.write(JSON.stringify(result, null, 2) + '\n')
  return result
}

if (import.meta.main) {
  try {
    await runVersionsCli()
  } catch (error) {
    console.error(error instanceof Error ? error.message : String(error))
    process.exitCode = 1
  }
}
