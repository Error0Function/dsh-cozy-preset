export interface TestStepSpec {
  name: string
  command: string
  args: string[]
  cwd?: string
  timeoutMs?: number
}

export interface TestStepSummary {
  name: string
  status: 'passed' | 'failed' | 'skipped'
  code?: number | string
  durationMs: number
  error?: string
}

export interface TestSuiteSummary {
  ok: boolean
  durationMs: number
  scratch: string
  build: TestStepSummary
  branches: TestStepSummary[]
}

export class TestSuiteError extends Error {
  readonly summary: TestSuiteSummary
  constructor(message: string, summary: TestSuiteSummary)
}

export type RunTestCommand = (
  name: string,
  command: string,
  args: readonly string[],
  options: {
    cwd?: string
    env: Record<string, string | undefined>
    capture?: boolean
    echo?: boolean
    allowFailure?: boolean
    timeoutMs?: number
    enforceProcessBudget?: boolean
  },
) => Promise<{ code?: number; lines?: string[] } | void>

export function runTestSuite(options?: {
  cwd?: string
  env?: NodeJS.ProcessEnv
  tempRoot?: string
  mkdir?: (path: string, options?: { recursive?: boolean }) => unknown
  runCommand?: RunTestCommand
  includeNative?: boolean
  includeWeb?: boolean
  build?: TestStepSpec
  nodeTestFiles?: readonly string[]
  branches?: readonly TestStepSpec[]
  dshVersions?: readonly string[]
  fetchPublished?: () => Promise<readonly string[]>
  nativeConcurrency?: number
  stepTimeoutMs?: number
  enforceProcessBudget?: boolean
  quiet?: boolean
}): Promise<TestSuiteSummary>
