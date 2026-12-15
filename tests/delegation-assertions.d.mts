export interface ExpectedRoute {
  provider: string
  model: string
  reasoningEffort?: string
}

export interface SettledNotice {
  senderSessionId?: string | null
  stopReason?: string | null
  text?: string
}

export function extractSdkTools(systemText: string): string[]

export function assertRouteMatch(
  label: string,
  role: string,
  req: { provider?: unknown; model?: unknown; reasoningEffort?: unknown } | undefined,
  expectedRoute: ExpectedRoute,
): void

export function assertChildCapabilities(
  label: string,
  options: {
    delegationDepth?: unknown
    sdkTools?: readonly string[]
    missingSdkDetail?: string
  },
): void

export function assertDelegationSettlement(
  label: string,
  options: {
    expectedProvider: string
    expectedParentSessionId?: string
    expectedChildReply?: string
    startInfo?: {
      runId?: string
      provider?: string
      parentSessionId?: string
      id?: string
      childId?: string
    }
    endInfo?: {
      runId?: string
      stopReason?: string
      replyText?: string
    }
    settledNotices?: readonly SettledNotice[]
  },
): void

export function assertDelegationCore(options: {
  label: string
  expectedProvider: string
  expectedParentSessionId?: string
  expectedParentRoute: ExpectedRoute
  expectedChildRoute: ExpectedRoute
  expectedChildReply?: string
  expectedInheritedMarker?: string
  startInfo?: {
    runId?: string
    provider?: string
    parentSessionId?: string
    id?: string
    childId?: string
  }
  endInfo?: {
    runId?: string
    stopReason?: string
    replyText?: string
  }
  delegationDepth?: unknown
  parentReqs?: readonly Record<string, unknown>[]
  childReqs?: readonly Record<string, unknown>[]
  settledNotices?: readonly SettledNotice[]
  childSdkTools?: readonly string[]
  childUserPrompts?: readonly string[]
  missingSdkDetail?: string
}): void
