import type { ChildProcess } from 'node:child_process'

export function startWebServer(options?: {
  bin?: string
  patchFile?: string
  workspaceDir: string
  env?: NodeJS.ProcessEnv
  command?: string
  args?: string[]
  startupTimeoutMs?: number
  stopTimeoutMs?: number
  graceMs?: number
  signal?: AbortSignal
  killChild?: (child: ChildProcess, signal: NodeJS.Signals) => void
}): Promise<{
  entryUrl: string
  origin: string
  pid: number | undefined
  detached: boolean
  readonly exited: boolean
  readonly secrets: readonly string[]
  exitDetail(): string
  onExit(listener: (info: unknown) => void): () => void
  stop(options?: { timeoutMs?: number }): Promise<unknown>
}>
