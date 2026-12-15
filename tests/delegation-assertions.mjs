import assert from 'node:assert/strict'

export function extractSdkTools(systemText) {
  if (typeof systemText !== 'string') return []
  const start = systemText.search(/(?:type|interface)\s+ToolOutputMap\b/)
  if (start < 0) return []
  const brace = systemText.indexOf('{', start)
  const end = systemText.indexOf('keyof ToolOutputMap', brace)
  if (brace < 0 || end < 0 || end <= brace) return []
  const block = systemText.slice(brace, end)
  const names = []
  for (const match of block.matchAll(/^[ \t]{1,4}([a-zA-Z0-9_]+)\s*\??:/gm)) {
    names.push(match[1])
  }
  return names
}

export function assertRouteMatch(label, role, req, expectedRoute) {
  assert.ok(req, `${label}: missing ${role} LLM request`)
  assert.equal(req.provider, expectedRoute.provider, `${label}: ${role} provider mismatch`)
  assert.equal(req.model, expectedRoute.model, `${label}: ${role} model mismatch`)
  if (expectedRoute.reasoningEffort !== undefined) {
    assert.equal(req.reasoningEffort, expectedRoute.reasoningEffort, `${label}: ${role} reasoningEffort mismatch`)
  }
}

export function assertChildCapabilities(label, { delegationDepth, sdkTools = [], missingSdkDetail } = {}) {
  assert.equal(delegationDepth, 1, `${label}: child delegationDepth must be 1`)
  assert.ok(
    Array.isArray(sdkTools) && sdkTools.length > 0,
    missingSdkDetail || `${label}: child active SDK tools missing`,
  )
  assert.ok(
    sdkTools.includes('send_message'),
    `${label}: child active PTC SDK must expose send_message (got ${sdkTools.join(',')})`,
  )
  assert.ok(
    sdkTools.includes('interrupt_agent'),
    `${label}: child active PTC SDK must expose interrupt_agent (got ${sdkTools.join(',')})`,
  )
  assert.ok(!sdkTools.includes('subagent'), `${label}: child active PTC SDK must not expose subagent`)
  assert.ok(!sdkTools.includes('subagent_fork'), `${label}: child active PTC SDK must not expose subagent_fork`)
}

export function assertDelegationSettlement(label, {
  expectedProvider,
  expectedParentSessionId,
  expectedChildReply,
  startInfo,
  endInfo,
  settledNotices = [],
}) {
  assert.ok(
    startInfo,
    `${label}: missing subagent-start for ${expectedProvider}${expectedParentSessionId ? ` on parent ${expectedParentSessionId}` : ''}`,
  )
  assert.equal(startInfo.provider, expectedProvider, `${label}: unexpected subagent-start provider`)
  if (expectedParentSessionId) {
    assert.equal(startInfo.parentSessionId, expectedParentSessionId, `${label}: parentSessionId mismatch`)
  }
  assert.ok(endInfo, `${label}: missing subagent-end matching runId ${startInfo.runId}`)
  assert.equal(endInfo.runId, startInfo.runId, `${label}: subagent-end runId mismatch`)
  assert.equal(endInfo.stopReason, 'completed', `${label}: subagent-end stopReason must be completed`)
  if (expectedChildReply) {
    assert.ok(
      (endInfo.replyText ?? '').includes(expectedChildReply),
      `${label}: subagent-end reply missing child reply "${expectedChildReply}"`,
    )
  }

  const childId = startInfo.id ?? startInfo.childId
  const matchingChild = settledNotices.filter(notice => notice?.senderSessionId === childId)
  assert.ok(
    matchingChild.length > 0,
    `${label}: parent LLM requests missing subagent-settled notice for child ${childId}`,
  )
  const completedNotice = matchingChild.find(notice => notice.stopReason === 'completed')
  assert.ok(
    completedNotice,
    `${label}: parent subagent-settled notice stopReason must be completed (got ${matchingChild.map(n => n.stopReason ?? 'missing').join(',')})`,
  )
  if (expectedChildReply) {
    assert.ok(
      matchingChild.some(notice => notice.stopReason === 'completed' && (notice.text ?? '').includes(expectedChildReply)),
      `${label}: parent LLM requests missing settled child reply "${expectedChildReply}"`,
    )
  }
}

export function assertDelegationCore({
  label,
  expectedProvider,
  expectedParentSessionId,
  expectedParentRoute,
  expectedChildRoute,
  expectedChildReply,
  expectedInheritedMarker,
  startInfo,
  endInfo,
  delegationDepth,
  parentReqs = [],
  childReqs = [],
  settledNotices = [],
  childSdkTools = [],
  childUserPrompts = [],
  missingSdkDetail,
}) {
  assertDelegationSettlement(label, {
    expectedProvider,
    expectedParentSessionId,
    expectedChildReply,
    startInfo,
    endInfo,
    settledNotices,
  })

  assert.ok(parentReqs.length > 0, `${label}: expected parent LLM requests`)
  for (const parentReq of parentReqs) {
    assertRouteMatch(label, 'parent', parentReq, expectedParentRoute)
  }

  assert.equal(
    childReqs.length,
    1,
    `${label}: expected exactly 1 child conversation request (got ${childReqs.length})`,
  )
  assertRouteMatch(label, 'child', childReqs[0], expectedChildRoute)

  assertChildCapabilities(label, { delegationDepth, sdkTools: childSdkTools, missingSdkDetail })

  if (expectedProvider === 'fork' && expectedInheritedMarker) {
    assert.ok(
      childUserPrompts.includes(expectedInheritedMarker),
      `${label}: forked child missing inherited parent marker ${expectedInheritedMarker}`,
    )
  }
}
