export const baselinePackage: '@deepseek-ai/dsh-agent'
export const WATCH_STATUSES: readonly ['passed', 'not_run', 'host_blocked', 'drift', 'plugin_failed']
export type WatchStatus = typeof WATCH_STATUSES[number]

export interface WatchCheckEntry {
  name: string
  status: WatchStatus
  detail: string
}

export interface WatchCheckGroup {
  title: string
  status: WatchStatus
  checks: WatchCheckEntry[]
}

export interface WatchCandidateResult {
  version: string
  commit: string
  source: string
  packageName: string
  packageVersion: string
  outcome: WatchStatus
  passed: boolean
  resumedFromCheckpoint: boolean
  channels: {
    host: { status: WatchStatus; passed: boolean; checks: WatchCheckEntry[] }
    published: {
      status: WatchStatus
      passed: boolean
      packageName: string
      version: string
      requestedVersion: string
      usedLatestFallback: boolean
      integrity: string | null
      sha256: string | null
      tarballUrl?: string | null
      attempts?: number
      checks: WatchCheckEntry[]
    }
    source: { status: WatchStatus; passed: boolean; commit: string; sha256: string | null; checks: WatchCheckEntry[] }
    drift: { status: WatchStatus; passed: boolean; checks: WatchCheckEntry[] }
  }
  groups: WatchCheckGroup[]
}

export function withBoundedRetry<T>(
  label: string,
  fn: (attempt: number) => Promise<T>,
  options?: { maxRetries?: number; baseDelayMs?: number; retryWhen?: (error: unknown) => boolean },
): Promise<{ value: T; attempts: number }>

export function classifyOutcome(channels: {
  host: WatchCheckEntry[]
  published: WatchCheckEntry[]
  source: WatchCheckEntry[]
  drift: WatchCheckEntry[]
}): WatchStatus

export function verifyOfficialHost(options: Record<string, unknown>): Promise<{
  checks: WatchCheckEntry[]
  cliBin?: string
  ptcReady: boolean
  status: WatchStatus
}>

export function verifyPublishedPackage(options: Record<string, unknown>): Promise<{
  checks: WatchCheckEntry[]
  status: WatchStatus
  passed: boolean
  packageName: string
  version: string
  requestedVersion: string
  usedLatestFallback: boolean
  integrity: string | null
  sha256: string | null
  tarballUrl: string | null
  attempts: number
}>

export function checkCandidate(options: {
  scratch: string
  commit: string
  version: string
  source?: string
  range?: string
  semver?: unknown
  packageName?: string
  packageVersion?: string
  allowPublishedFallback?: boolean
  checkpointFile?: string
  retest?: boolean
  maxTransientRetries?: number
  sourceCwd?: string
  cliBin?: string
  readManifest?: (commit: string, sourceCwd?: string) => Promise<Record<string, any>>
  ensureCli?: (version: string) => Promise<string>
  fetchPackument?: (packageName: string, version: string) => Promise<Record<string, any>>
  fetchPackageIndex?: (packageName: string) => Promise<Record<string, any>>
  downloadBytes?: (url: string) => Promise<Buffer>
  copyPtcPatch?: (version: string, workDir: string, target: string, opts: Record<string, unknown>) => Promise<void>
  runCommand?: (...args: any[]) => Promise<any>
  probe?: (tgz: string, version: string) => Promise<any>
}): Promise<WatchCandidateResult>
