import { assertDelegationCore } from '../delegation-assertions.mjs'

export const mainReqs = entries => entries.filter(e => e.type === 'llm-request' && e.purpose === null)

export function assertWebDelegationTurn({
  label,
  expectedParentSessionId,
  expectedProvider,
  expectedParentRoute,
  expectedChildRoute,
  expectedChildReply,
  expectedInheritedMarker,
  traceSlice,
}) {
  const start = traceSlice.find(
    e => e.type === 'subagent-start'
      && e.provider === expectedProvider
      && (!expectedParentSessionId || e.parentSessionId === expectedParentSessionId),
  )
  const end = start ? traceSlice.find(e => e.type === 'subagent-end' && e.runId === start.runId) : undefined
  const reqs = mainReqs(traceSlice)
  const childReqs = start ? reqs.filter(r => r.sessionId === start.childId) : []
  const parentReqs = start ? reqs.filter(r => r.sessionId === start.parentSessionId) : []
  const settledNotices = parentReqs.flatMap(r => r.settledNotices ?? [])
  const [childReq] = childReqs

  assertDelegationCore({
    label,
    expectedProvider,
    expectedParentSessionId,
    expectedParentRoute,
    expectedChildRoute,
    expectedChildReply,
    expectedInheritedMarker,
    startInfo: start,
    endInfo: end ? { ...end, replyText: end.lastAssistantText ?? '' } : undefined,
    delegationDepth: start?.delegationDepth,
    parentReqs,
    childReqs,
    settledNotices,
    childSdkTools: childReq?.sdkTools ?? [],
    childUserPrompts: childReq?.userPrompts ?? [],
  })

  return { start, end, childReq, parentReqs }
}
