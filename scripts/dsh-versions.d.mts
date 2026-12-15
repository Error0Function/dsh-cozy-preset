export interface ParsedSemver {
  raw: string
  major: bigint
  minor: bigint
  patch: bigint
  prerelease: string[]
}

export interface DshEndpoints {
  min: string
  target: string
  range?: string
}

export interface DshVersionRangeResult {
  min: string
  target: string
  range?: string
  source: 'equal-endpoints' | 'injected' | 'registry'
  versions: string[]
}

export function releaseVersion(value: string): RegExpExecArray
export function parseSemver(value: string): ParsedSemver
export function compareSemver(left: string | ParsedSemver, right: string | ParsedSemver): -1 | 0 | 1
export function isOlderRelease(next: string, existing: string): boolean
export function sortUniqueSemver(versions: readonly string[], label?: string): string[]
export function readTargetDshVersion(manifest: unknown): string
export function readMinimumDshVersion(manifest: unknown): { min: string; range: string }
export function readDshEndpoints(manifest: unknown): DshEndpoints
export function fetchPublishedDshVersionsFromRegistry(options?: {
  packageName?: string
  registry?: string
  fetchImpl?: typeof fetch
}): Promise<string[]>
export function fetchPublishedDshVersions(options?: {
  packageName?: string
  cwd?: string
  env?: NodeJS.ProcessEnv
  registry?: string
  fetchImpl?: typeof fetch
}): Promise<string[]>
export function resolveDshVersionRange(options?: {
  manifest?: unknown
  manifestPath?: string
  min?: string
  target?: string
  published?: readonly string[]
  fetchPublished?: () => Promise<readonly string[]>
  packageName?: string
  cwd?: string
  env?: NodeJS.ProcessEnv
}): Promise<DshVersionRangeResult>
export function validateVersionInventory(options: {
  versions: readonly string[]
  manifest?: unknown
  manifestPath?: string
  min?: string
  target?: string
  published?: readonly string[]
  fetchPublished?: () => Promise<readonly string[]>
  packageName?: string
  cwd?: string
  env?: NodeJS.ProcessEnv
}): Promise<{ min: string; target: string; range?: string; versions: string[] }>
export function runVersionsCli(
  args?: readonly string[],
  options?: { cwd?: string; env?: NodeJS.ProcessEnv },
): Promise<unknown>
