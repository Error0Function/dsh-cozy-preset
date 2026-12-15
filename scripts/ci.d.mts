export interface MatrixTarget {
  version: string
  runner: string
  platform: string
  arch: string
}

export interface DshMatrixPlan {
  min: string
  target: string
  versions: string[]
  native: MatrixTarget[]
  web: MatrixTarget[]
  baseline: {
    version: string
    runner: string
    platform: string
    arch: string
    nodeVersion: string
  }
}

export interface ExpectedCiJob {
  name: string
  taskType: 'candidate' | 'tests' | 'source' | 'consume' | 'web' | 'baseline' | 'summary'
  runner: string
  dshVersion: string
  nodeVersion?: string
  required: boolean
  isSummary?: boolean
}

export interface CandidateIdentity {
  name: string
  version: string
  commit: string
  tag: string | null
  sha256: string
  dsh?: {
    min: string
    target: string
    range?: string
    source?: string
    versions: string[]
  }
  matrix?: {
    nativeCount: number
    webCount: number
  }
}

export const hostedPlatforms: MatrixTarget[]
export const intermediatePlatforms: MatrixTarget[]
export const webPlatform: { runner: string; platform: string; arch: string }
export const minimumNodeVersion: string
export const MAX_MATRIX_JOBS: number
export const MAX_OUTPUT_BYTES: number

export function releaseVersion(value: string): RegExpExecArray
export function isOlderRelease(next: string, existing: string): boolean
export function planDshMatrix(options: {
  min: string
  target: string
  versions: readonly string[]
  maxMatrixJobs?: number
}): DshMatrixPlan
export function expectedCiJobs(plan: DshMatrixPlan, options?: { baseline?: boolean }): ExpectedCiJob[]
export function fetchAllRunJobs(
  fetchPage: (page: number) => Promise<{ total_count?: number; jobs: unknown[] }>,
): Promise<unknown[]>
export function assertIdentity(args: {
  tag: string
  version: string
  commit: string
  refCommit: string
  artifact: { tag: string | null; version: string; commit: string }
}): void
export function readPackedManifest(archivePath?: string): Promise<Record<string, unknown>>
export function assertManifestsMatch(
  expectedManifest: Record<string, unknown>,
  packed: Record<string, unknown>,
): { min: string; target: string; range?: string }
export function verifyCandidate(options?: {
  manifestFile?: { name: string; version?: string }
  commit?: string
  archivePath?: string
  digestPath?: string
  identityPath?: string
}): Promise<CandidateIdentity>
export function verifyCandidateInventory(options: {
  identity: CandidateIdentity
  packed: Record<string, unknown>
  expectedManifest?: Record<string, unknown>
  env?: NodeJS.ProcessEnv
  fetchPublished?: () => Promise<readonly string[]>
}): Promise<{
  endpoints: { min: string; target: string; range?: string }
  versions: string[]
  plan: DshMatrixPlan
}>
export function assertCandidateRun(
  runInfo: unknown,
  jobs: unknown[],
  expected: {
    repository: string
    commit: string
    tag?: string | null
    minDsh: string
    targetDsh: string
    versions: readonly string[]
    baseline?: boolean
    allowPendingRun?: boolean
    allowPendingSummary?: boolean
  },
): { plan: DshMatrixPlan; expected: ExpectedCiJob[]; observations: unknown[] }
export function reportRunChecks(options?: {
  env?: NodeJS.ProcessEnv
  manifestFile?: Record<string, unknown>
  archivePath?: string
  digestPath?: string
  identityPath?: string
  fetchPublished?: () => Promise<readonly string[]>
  githubApi?: (path: string, options?: { body?: unknown }) => Promise<unknown>
  writeSummary?: (text: string) => void
}): Promise<{
  identity: CandidateIdentity
  inventory: { endpoints: { min: string; target: string; range?: string }; versions: string[]; plan: DshMatrixPlan }
  checked: { plan: DshMatrixPlan; expected: ExpectedCiJob[]; observations: unknown[] }
}>
export function dispatchRelease(options?: {
  env?: NodeJS.ProcessEnv
  githubApi?: (path: string, options?: { body?: unknown }) => Promise<unknown>
  fetchPublished?: () => Promise<readonly string[]>
  archivePath?: string
  digestPath?: string
  identityPath?: string
  repoManifestName?: string
}): Promise<{
  identity: CandidateIdentity
  inventory: { endpoints: { min: string; target: string; range?: string }; versions: string[]; plan: DshMatrixPlan }
}>
export function releaseCheck(
  runId?: string,
  options?: {
    env?: NodeJS.ProcessEnv
    manifestFile?: Record<string, unknown>
    archivePath?: string
    digestPath?: string
    identityPath?: string
    githubApi?: (path: string, options?: { body?: unknown }) => Promise<unknown>
    fetchPublished?: () => Promise<readonly string[]>
    headCommit?: string
  },
): Promise<{
  identity: CandidateIdentity
  inventory: { endpoints: { min: string; target: string; range?: string }; versions: string[]; plan: DshMatrixPlan }
}>
export function assertWebProbeEvidence(web: unknown): {
  composerOptions: string[]
  cases: Record<string, unknown>
}
export function formatNativeConsumeSummary(identity: CandidateIdentity, probe: unknown): string
export function formatWebConsumeSummary(identity: CandidateIdentity, web: unknown): string
export function publishVerified(options: {
  bytes: Buffer
  checksum: Buffer
  npm: { download(): Promise<Buffer | undefined>; upload(): Promise<void> }
  github: {
    get(): Promise<unknown>
    download(found: unknown, kind: 'archive' | 'checksum'): Promise<Buffer | undefined>
    create(): Promise<unknown>
    upload(missing: { archive: boolean; checksum: boolean }): Promise<unknown>
  }
  report?: (text: string) => void
}): Promise<void>
