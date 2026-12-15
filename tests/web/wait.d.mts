export interface WaitServerHandle {
  readonly exited: boolean
  readonly secrets?: readonly string[]
  exitDetail?(): string
  onExit?(listener: (info?: unknown) => void): () => void
}

export function waitForCondition<T>(
  check: () => T | Promise<T>,
  options: {
    description: string
    scenario?: string
    timeoutMs?: number
    intervalMs?: number
    signal?: AbortSignal
    server?: WaitServerHandle
    describeState?: () => string
  },
): Promise<Exclude<T, false | null | undefined | '' | 0>>

export interface TraceReader {
  sync(): Record<string, unknown>[]
  slice(fromIndex?: number): Record<string, unknown>[]
  summary(fromIndex?: number): string
}

export function createTraceReader(traceFile: string): TraceReader
