export function assertDelegationResult(options: Record<string, unknown>): {
  presetId: string
  toolName: string
  provider: string
  parentSessionId: string
  childSessionId: string
  childProvider: string
  childModel: string
  childReasoningEffort: string | null
  stopReason: string
  delegationDepth: number
  parentSettledReplyVerified: boolean
}
