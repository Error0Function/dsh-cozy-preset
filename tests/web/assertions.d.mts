export function mainReqs(entries: readonly Record<string, unknown>[]): Record<string, unknown>[]

export function assertWebDelegationTurn(options: {
  label: string
  expectedParentSessionId?: string
  expectedProvider: string
  expectedParentRoute: { provider: string; model: string; reasoningEffort?: string }
  expectedChildRoute: { provider: string; model: string; reasoningEffort?: string }
  expectedChildReply?: string
  expectedInheritedMarker?: string
  traceSlice: readonly Record<string, unknown>[]
}): {
  start: Record<string, unknown>
  end: Record<string, unknown>
  childReq: Record<string, unknown>
  parentReqs: Record<string, unknown>[]
}
