export const mainProvider: string
export const mainModel: string
export const subProvider: string
export const subModel: string
export const flakyProvider: string
export const flakyModel: string
export const inject: readonly string[]

export function summarizeObservedRequest(
  req: {
    sessionId: string
    purpose?: unknown
    provider: string
    model: string
    reasoningEffort?: string
    messages?: readonly Record<string, unknown>[]
  },
  options?: { systemMarkerPattern?: RegExp },
): {
  entry: Record<string, unknown>
  lastUser: Record<string, unknown> | undefined
  lastUserText: string
  afterUser: readonly Record<string, unknown>[]
  lastToolResult: Record<string, unknown> | undefined
  userMsgs: readonly Record<string, unknown>[]
  speakUpNotices: string[]
}

export function apply(ctx: unknown): void
