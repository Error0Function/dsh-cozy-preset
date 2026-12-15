import type { WatchCandidateResult, WatchStatus } from './dsh-watch-candidate.mjs'

export const WATCH_LABEL: 'dsh-version-watch'
export const DEFAULT_MAX_RETRIES: 3
export const platforms: readonly [readonly [string, string, string], readonly [string, string, string]]

export function watchSourceKey(source: string): string
export function watchIssueTitle(version: string): string
export function parseWatchIssueState(body: string): Record<string, any> | undefined
export function getSourceRecords(state: Record<string, any> | undefined): Record<string, Record<string, any>>
export function classifyAggregateOutcome(platformEntries: ReadonlyArray<readonly [string, any]>): WatchStatus

export function formatWatchIssueBody(options: {
  state: Record<string, any>
  results: ReadonlyArray<readonly [string, any]>
  overallOutcome: WatchStatus
  overallPassed: boolean
  rangeNote: string
  runUrl?: string
  closedAt?: string | null
  priorSources?: Record<string, Record<string, any>>
}): string

export function selectWatchTarget(options?: Record<string, unknown>): Promise<{
  selected: boolean
  reason?: string
  state?: Record<string, any>
}>

export function resolveRunnerName(env?: NodeJS.ProcessEnv): string

export function runWatchCheck(options?: {
  state?: Record<string, any>
  env?: NodeJS.ProcessEnv
  workDir?: string
  runner?: string
  runCandidate?: (opts: Record<string, unknown>) => Promise<WatchCandidateResult>
  getToolchain?: () => Promise<string>
}): Promise<Record<string, any>>

export function reconcileWatchIssue(options?: Record<string, unknown>): Promise<{
  issue: Record<string, any>
  overallOutcome: WatchStatus
  overallPassed: boolean
  shouldClose: boolean
  results: ReadonlyArray<readonly [string, any]>
}>
