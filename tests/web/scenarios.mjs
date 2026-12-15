import assert from 'node:assert/strict'
import { mkdirSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import en from '../../locale/en.json' with { type: 'json' }
import { assertWebDelegationTurn, mainReqs } from './assertions.mjs'
import { mainModel, mainProvider, subModel, subProvider } from './observer.mjs'
import {
  dismissWelcomeIfVisible,
  ensureWorkspaceConnected,
  isEnabledIfPresent,
  openCozySettings,
  openSessionById,
  readAttributeIfPresent,
  readInputValueIfPresent,
  returnToNewSession,
  saveModeSettings,
  selectChoice,
  selectComposerPreset,
  sendComposerPrompt,
  setSwitch,
  verifyComposerPresetOptions,
} from './ui.mjs'
import { waitForCondition } from './wait.mjs'

export async function runPresetLibraryScenario({ page, traceReader, session, server, signal }) {
  const scenario = 'preset-library'
  await verifyComposerPresetOptions(page, ['Cozy Solo', 'Cozy Lead'])
  await selectComposerPreset(page, 'Cozy Lead', { scenario, server, signal })

  await openCozySettings(page)
  await page.getByRole('tab', { name: 'Preset library' }).click()
  await page.getByText(en.readOnlyPreset, { exact: true }).waitFor({ timeout: 5_000 })
  const promptTextarea = page.locator('[data-plugin-config] textarea')
  await promptTextarea.waitFor({ timeout: 5_000 })
  assert.equal(await promptTextarea.getAttribute('readonly'), '')
  assert.equal(await page.getByRole('button', { name: 'Delete' }).count(), 0)

  await page.getByRole('button', { name: 'Make a copy' }).click()
  const nameInput = page.getByRole('tabpanel', { name: 'Preset library' }).getByLabel('Name', { exact: true })
  await nameInput.waitFor({ timeout: 5_000 })
  const customCopyName = 'Cozy Web E2E Copy'
  const customInstruction = 'WEB_CUSTOM_PRESET_MARKER_3B'
  await nameInput.fill(customCopyName)
  await waitForCondition(
    async () => (await readAttributeIfPresent(page, promptTextarea, 'readonly')) === null,
    { scenario, description: 'editable copy textarea', timeoutMs: 5_000, server, signal },
  )
  const originalSectionText = await promptTextarea.inputValue()
  await promptTextarea.fill(`${originalSectionText}\n${customInstruction}`)
  const draftGroup = page.getByRole('group', { name: 'Unsaved changes' })
  await draftGroup.getByRole('button', { name: 'Save', exact: true }).click()
  await draftGroup.waitFor({ state: 'hidden', timeout: 10_000 })

  await page.getByRole('tab', { name: 'Mode settings' }).click()
  await selectChoice(page, 'Cozy Solo prompt preset', customCopyName, { scenario, server, signal })
  await saveModeSettings(page, { scenario, server, signal })

  await page.reload({ waitUntil: 'domcontentloaded' })
  await openCozySettings(page)
  await waitForCondition(
    async () => (await readAttributeIfPresent(page, page.locator('button[aria-label^="Cozy Solo prompt preset:"]'), 'aria-label'))?.includes(customCopyName),
    { scenario, description: 'Cozy Solo persisted copy selection after reload', timeoutMs: 10_000, server, signal },
  )

  await page.getByRole('tab', { name: 'Preset library' }).click()
  await selectChoice(page, 'Prompt preset', customCopyName, { scenario, server, signal })
  assert.ok((await promptTextarea.inputValue()).includes(customInstruction), 'Custom instruction lost across reload')

  await returnToNewSession(page)
  await selectComposerPreset(page, 'Cozy Solo', { scenario, server, signal })
  const customTurn = await sendComposerPrompt({
    page,
    traceReader,
    promptText: 'WEB_PROBE_CUSTOM_PROMPT',
    scenario,
    description: 'live custom preset prompt LLM request',
    session,
    server,
    signal,
    checkTrace: (slice) => {
      const reqs = mainReqs(slice)
      return reqs.some(r => (r.userPrompts ?? []).includes('WEB_PROBE_CUSTOM_PROMPT')) ? reqs : false
    },
  })
  assert.ok(
    customTurn.matched.some(r => (r.systemMarkers ?? []).includes(customInstruction)),
    `${scenario}: custom preset marker missing from active system prompt`,
  )
  await page.getByText('WEB_ACK:WEB_PROBE_CUSTOM_PROMPT').waitFor({ timeout: 10_000 })

  await openCozySettings(page)
  await page.getByRole('tab', { name: 'Mode settings' }).click()
  await selectChoice(page, 'Cozy Solo prompt preset', 'Cozy Solo default', { scenario, server, signal })
  await saveModeSettings(page, { scenario, server, signal })

  await page.getByRole('tab', { name: 'Preset library' }).click()
  await selectChoice(page, 'Prompt preset', customCopyName, { scenario, server, signal })
  await page.getByRole('button', { name: 'Delete' }).click()
  const deleteDialog = page.getByRole('dialog', { name: 'Delete this copy?' })
  await deleteDialog.waitFor({ timeout: 5_000 })
  await deleteDialog.getByRole('button', { name: 'Delete' }).click()
  await deleteDialog.waitFor({ state: 'hidden', timeout: 10_000 })

  return {
    composerOptions: ['Cozy Solo', 'Cozy Lead'],
    presetLibrary: { customCopyName, survivedReload: true, promptApplied: true, deleted: true },
  }
}

async function runDelegationTurn({
  page,
  traceReader,
  session,
  server,
  signal,
  scenario,
  promptText,
  expectedParentSessionId,
  expectedProvider,
  expectedParentRoute,
  expectedChildRoute,
  expectedChildReply,
  expectedInheritedMarker,
}) {
  const turn = await sendComposerPrompt({
    page,
    traceReader,
    promptText,
    scenario,
    description: `subagent-start(${expectedProvider}), subagent-end, child request, and parent subagent-settled notice`,
    session,
    server,
    signal,
    checkTrace: (slice) => {
      const start = slice.find(
        e => e.type === 'subagent-start'
          && e.provider === expectedProvider
          && (!expectedParentSessionId || e.parentSessionId === expectedParentSessionId),
      )
      if (!start) return false

      const end = slice.find(e => e.type === 'subagent-end' && e.runId === start.runId)
      if (end && end.stopReason !== 'completed') {
        throw new Error(`[${scenario}] subagent ${start.runId} ended with stopReason=${end.stopReason} (expected completed)`)
      }

      const reqs = mainReqs(slice)
      const childReq = reqs.find(r => r.sessionId === start.childId)
      const parentSettled = reqs.some(
        r => r.sessionId === start.parentSessionId
          && (r.settledNotices ?? []).some(n => n.senderSessionId === start.childId),
      )
      return end && childReq && parentSettled ? slice : false
    },
  })

  return assertWebDelegationTurn({
    label: scenario,
    expectedParentSessionId,
    expectedProvider,
    expectedParentRoute,
    expectedChildRoute,
    expectedChildReply,
    expectedInheritedMarker,
    traceSlice: turn.matched,
  })
}

export async function runDelegationScenario({ page, traceReader, session, server, signal }) {
  const scenario = 'delegation'
  await returnToNewSession(page)
  await selectComposerPreset(page, 'Cozy Lead', { scenario, server, signal })
  await sendComposerPrompt({
    page,
    traceReader,
    promptText: 'WEB_PROBE_HISTORY_SEED',
    scenario: `${scenario}:history-seed`,
    description: 'parent history seed LLM request',
    session,
    server,
    signal,
    checkTrace: slice => mainReqs(slice).some(r => (r.userPrompts ?? []).includes('WEB_PROBE_HISTORY_SEED')),
  })
  await page.getByText('WEB_ACK:WEB_PROBE_HISTORY_SEED').waitFor({ timeout: 10_000 })
  const parentSessionId = await page.locator('[data-conversation-session]').getAttribute('data-conversation-session')
  assert.ok(parentSessionId && parentSessionId.length > 0, 'Expected started Cozy Lead parentSessionId')

  const followSpawn = await runDelegationTurn({
    page,
    traceReader,
    session,
    server,
    signal,
    scenario: 'web-follow-spawn',
    promptText: 'WEB_PROBE_SPAWN_FOLLOW',
    expectedParentSessionId: parentSessionId,
    expectedProvider: 'spawn',
    expectedParentRoute: { provider: mainProvider, model: mainModel },
    expectedChildRoute: { provider: mainProvider, model: mainModel, reasoningEffort: 'high' },
    expectedChildReply: `WEB_CHILD_OK:${mainProvider}/${mainModel}/high`,
  })

  await openCozySettings(page)
  await page.getByRole('tab', { name: 'Mode settings' }).click()
  await page.getByRole('tab', { name: 'Specify' }).click()
  await selectChoice(page, 'Provider', 'Cozy Web Sub', { scenario, server, signal })
  await selectChoice(page, 'Model', 'Sub Beta', { scenario, server, signal })
  await selectChoice(page, 'Reasoning effort', 'Medium', { scenario, server, signal })
  await saveModeSettings(page, { scenario, server, signal })

  await page.reload({ waitUntil: 'domcontentloaded' })
  await openCozySettings(page)
  await waitForCondition(
    async () => (await readAttributeIfPresent(page, page.getByRole('tab', { name: 'Specify' }), 'aria-selected')) === 'true'
      && (await readAttributeIfPresent(page, page.locator('button[aria-label^="Provider:"]'), 'aria-label'))?.includes('Cozy Web Sub')
      && (await readAttributeIfPresent(page, page.locator('button[aria-label^="Model:"]'), 'aria-label'))?.includes('Sub Beta')
      && (await readAttributeIfPresent(page, page.locator('button[aria-label^="Reasoning effort:"]'), 'aria-label'))?.includes('Medium'),
    { scenario, description: 'Specify subagent model persisted across reload', timeoutMs: 10_000, server, signal },
  )

  // Return to the SAME already-started Cozy Lead parent session after reload
  await openSessionById(page, parentSessionId)
  const reopenedSessionId = await page.locator('[data-conversation-session]').getAttribute('data-conversation-session')
  assert.equal(reopenedSessionId, parentSessionId, 'Failed to return to the original started parent session after reload')

  const specifiedSpawn = await runDelegationTurn({
    page,
    traceReader,
    session,
    server,
    signal,
    scenario: 'web-specified-spawn',
    promptText: 'WEB_PROBE_SPAWN_SPEC',
    expectedParentSessionId: parentSessionId,
    expectedProvider: 'spawn',
    expectedParentRoute: { provider: mainProvider, model: mainModel },
    expectedChildRoute: { provider: subProvider, model: subModel, reasoningEffort: 'medium' },
    expectedChildReply: `WEB_CHILD_OK:${subProvider}/${subModel}/medium`,
  })

  const specifiedFork = await runDelegationTurn({
    page,
    traceReader,
    session,
    server,
    signal,
    scenario: 'web-specified-fork',
    promptText: 'WEB_PROBE_FORK_SPEC',
    expectedParentSessionId: parentSessionId,
    expectedProvider: 'fork',
    expectedParentRoute: { provider: mainProvider, model: mainModel },
    expectedChildRoute: { provider: subProvider, model: subModel, reasoningEffort: 'medium' },
    expectedChildReply: `WEB_CHILD_OK:${subProvider}/${subModel}/medium`,
    expectedInheritedMarker: 'WEB_PROBE_HISTORY_SEED',
  })

  assert.equal(followSpawn.start.parentSessionId, parentSessionId)
  assert.equal(specifiedSpawn.start.parentSessionId, parentSessionId)
  assert.equal(specifiedFork.start.parentSessionId, parentSessionId)

  return {
    parentSessionId,
    sameParentSession: true,
    followMain: {
      runId: followSpawn.start.runId,
      stopReason: followSpawn.end.stopReason,
      provider: followSpawn.childReq.provider,
      model: followSpawn.childReq.model,
      effort: followSpawn.childReq.reasoningEffort,
    },
    specifiedSpawn: {
      runId: specifiedSpawn.start.runId,
      stopReason: specifiedSpawn.end.stopReason,
      provider: specifiedSpawn.childReq.provider,
      model: specifiedSpawn.childReq.model,
      effort: specifiedSpawn.childReq.reasoningEffort,
    },
    specifiedFork: {
      runId: specifiedFork.start.runId,
      stopReason: specifiedFork.end.stopReason,
      provider: specifiedFork.childReq.provider,
      model: specifiedFork.childReq.model,
      effort: specifiedFork.childReq.reasoningEffort,
      inheritedHistory: true,
    },
  }
}

async function assertNoOverriddenBadge(page) {
  const count = await page.locator('[data-plugin-config]').getByText(/overridden|已覆盖/i).count()
  assert.equal(count, 0, 'Unexpected Overridden/已覆盖 badge rendered inside Cozy settings')
}

export async function runControlsAndOutageScenario({ page, traceReader, session, server, controlDir, legacyLeadSessionId, signal }) {
  const comboAScenario = 'controls:combo-a'
  await openCozySettings(page)
  await page.getByRole('tab', { name: 'Mode settings' }).click()
  await assertNoOverriddenBadge(page)
  const soloNameInput = page.locator('input[id$="-solo-display-name"]')
  const leadNameInput = page.locator('input[id$="-lead-display-name"]')
  const stepsInput = page.locator('input[id$="-speak-up-steps"]')
  const notesInput = page.locator('input[id$="-word-limit"]')
  assert.equal(await soloNameInput.inputValue(), 'Cozy Solo')
  assert.equal(await leadNameInput.inputValue(), 'Cozy Lead')
  assert.equal(await page.locator('[data-plugin-config]').getByRole('button', { name: 'Reset', exact: true }).count(), 0)

  await setSwitch(page, 'Web search (web_search)', false, { scenario: comboAScenario, server, signal })
  await setSwitch(page, 'Web fetch (web_fetch)', true, { scenario: comboAScenario, server, signal })
  await setSwitch(page, 'Speak up', false, { scenario: comboAScenario, server, signal })
  assert.equal(await stepsInput.isDisabled(), true, 'Expected speakUpSteps input to disable when Speak up turns off')
  assert.equal(await stepsInput.inputValue(), '16')
  await assertNoOverriddenBadge(page)
  await page.locator('[data-plugin-config]').getByText('Unsaved changes', { exact: true }).waitFor({ timeout: 5_000 })
  await saveModeSettings(page, { scenario: comboAScenario, server, signal })

  await page.reload({ waitUntil: 'domcontentloaded' })
  await openCozySettings(page)
  await waitForCondition(
    async () => (await readAttributeIfPresent(page, page.getByRole('switch', { name: 'Web search (web_search)' }), 'aria-checked')) === 'false'
      && (await readAttributeIfPresent(page, page.getByRole('switch', { name: 'Web fetch (web_fetch)' }), 'aria-checked')) === 'true'
      && (await readAttributeIfPresent(page, page.getByRole('switch', { name: 'Speak up' }), 'aria-checked')) === 'false',
    { scenario: comboAScenario, description: 'Web combo A switches persisted across reload', timeoutMs: 10_000, server, signal },
  )
  assert.equal(await stepsInput.isDisabled(), true)
  assert.equal(await stepsInput.inputValue(), '16')
  await assertNoOverriddenBadge(page)

  await returnToNewSession(page)
  await selectComposerPreset(page, 'Cozy Solo', { scenario: comboAScenario, server, signal })
  const webComboATurn = await sendComposerPrompt({
    page,
    traceReader,
    promptText: 'WEB_PROBE_SPEAK_UP:2',
    scenario: comboAScenario,
    description: 'tool turn with speakUp disabled',
    session,
    server,
    signal,
    checkTrace: (slice) => {
      const reqs = mainReqs(slice)
      return reqs.some(r => r.lastRole === 'tool' && (r.userPrompts ?? []).includes('WEB_PROBE_SPEAK_UP:2'))
        ? reqs
        : false
    },
  })
  await page.getByText('WEB_TOOL_DONE:').first().waitFor({ timeout: 10_000 })
  assert.ok(!webComboATurn.matched[0].sdkTools.includes('web_search'))
  assert.ok(webComboATurn.matched[0].sdkTools.includes('web_fetch'))
  assert.ok(webComboATurn.matched.every(r => r.speakUpNotices.length === 0))

  // Combo B: Web search ON + Web fetch OFF + Speak up ON (steps=2) + Notes limit=5 + Custom display names + Create copy for cold restart
  const comboBScenario = 'controls:combo-b'
  await openCozySettings(page)
  await page.getByRole('tab', { name: 'Mode settings' }).click()
  await setSwitch(page, 'Web search (web_search)', true, { scenario: comboBScenario, server, signal })
  await setSwitch(page, 'Web fetch (web_fetch)', false, { scenario: comboBScenario, server, signal })
  await setSwitch(page, 'Speak up', true, { scenario: comboBScenario, server, signal })
  assert.equal(await stepsInput.isDisabled(), false, 'Expected speakUpSteps to re-enable with preserved value')
  assert.equal(await stepsInput.inputValue(), '16')
  await stepsInput.fill('2')
  await notesInput.fill('5')

  // Reject identical display names, then save independent names
  await soloNameInput.fill('Cozy Lead')
  assert.equal(await soloNameInput.getAttribute('aria-invalid'), 'true')
  assert.equal(await leadNameInput.getAttribute('aria-invalid'), 'true')
  await page.locator('[data-plugin-config]').getByText(en.duplicateDisplayName, { exact: true }).first().waitFor({ timeout: 5_000 })
  const modeSaveBtn = page.getByRole('tabpanel', { name: 'Mode settings' }).getByRole('button', { name: 'Save', exact: true })
  assert.equal(await modeSaveBtn.isDisabled(), true)

  await soloNameInput.fill('Solo Custom')
  await leadNameInput.fill('Lead Custom')
  assert.equal(await soloNameInput.getAttribute('aria-invalid'), null)
  await assertNoOverriddenBadge(page)
  await saveModeSettings(page, { scenario: comboBScenario, server, signal })

  await page.reload({ waitUntil: 'domcontentloaded' })
  await openCozySettings(page)
  await waitForCondition(
    async () => (await readAttributeIfPresent(page, page.getByRole('switch', { name: 'Web search (web_search)' }), 'aria-checked')) === 'true'
      && (await readAttributeIfPresent(page, page.getByRole('switch', { name: 'Web fetch (web_fetch)' }), 'aria-checked')) === 'false'
      && (await readAttributeIfPresent(page, page.getByRole('switch', { name: 'Speak up' }), 'aria-checked')) === 'true'
      && (await readInputValueIfPresent(page, stepsInput)) === '2'
      && (await readInputValueIfPresent(page, notesInput)) === '5'
      && (await readInputValueIfPresent(page, soloNameInput)) === 'Solo Custom'
      && (await readInputValueIfPresent(page, leadNameInput)) === 'Lead Custom',
    { scenario: comboBScenario, description: 'Web combo B switches, display names, and numeric inputs persisted across reload', timeoutMs: 10_000, server, signal },
  )
  await assertNoOverriddenBadge(page)

  await page.getByRole('tab', { name: 'Preset library' }).click()
  await page.getByRole('button', { name: 'Make a copy' }).click()
  const coldCopyName = 'Cold Restart Copy'
  await page.getByRole('tabpanel', { name: 'Preset library' }).getByLabel('Name', { exact: true }).fill(coldCopyName)
  await page.getByRole('group', { name: 'Unsaved changes' }).getByRole('button', { name: 'Save', exact: true }).click()
  await page.getByRole('group', { name: 'Unsaved changes' }).waitFor({ state: 'hidden', timeout: 10_000 })

  await returnToNewSession(page)
  await verifyComposerPresetOptions(page, ['Solo Custom', 'Lead Custom'])
  await selectComposerPreset(page, 'Solo Custom', { scenario: comboBScenario, server, signal })
  const speakUpOnTurn = await sendComposerPrompt({
    page,
    traceReader,
    promptText: 'WEB_PROBE_SPEAK_UP:2',
    scenario: `${comboBScenario}:speak-up`,
    description: 'speak-up notice injected after 2 tool steps',
    session,
    server,
    signal,
    checkTrace: (slice) => {
      const reqs = mainReqs(slice)
      if (reqs.some(r => r.speakUpNotices.length > 0)) return reqs
      if (reqs.length >= 3 && reqs.at(-1)?.lastRole === 'tool') {
        throw new Error(`[${comboBScenario}:speak-up] Speak up reminder was not injected after 2 tool steps`)
      }
      return false
    },
  })
  await page.getByText('WEB_SPEAK_UP_ACK').waitFor({ timeout: 10_000 })
  assert.ok(speakUpOnTurn.matched[0].sdkTools.includes('web_search'))
  assert.ok(!speakUpOnTurn.matched[0].sdkTools.includes('web_fetch'))
  assert.ok(speakUpOnTurn.matched.some(r => r.speakUpNotices.some(n => n.includes('2 steps'))))
  assert.ok(speakUpOnTurn.matched.every(r => !(r.systemMarkers ?? []).some(m => m.includes('Solo Custom') || m.includes('Lead Custom'))))

  const notesTurn = await sendComposerPrompt({
    page,
    traceReader,
    promptText: 'WEB_PROBE_NOTES:5',
    scenario: `${comboBScenario}:notes`,
    description: 'cozy_notes tool execution and summary',
    session,
    server,
    signal,
    checkTrace: (slice) => {
      const reqs = mainReqs(slice)
      return reqs.some(r => r.lastRole === 'tool' && (r.userPrompts ?? []).includes('WEB_PROBE_NOTES:5'))
        ? reqs
        : false
    },
  })
  const notesSummary = page.getByText('WEB_TOOL_DONE:').filter({ hasText: 'Write rejected: the notes are over the word-count threshold (6/5 words)' })
  await notesSummary.waitFor({ timeout: 10_000 })
  const notesText = await notesSummary.textContent()
  assert.ok(notesText?.includes('Notes saved (6/5 words).'), `Unexpected notes summary: ${notesText}`)
  assert.ok(notesTurn.matched.length >= 2)

  // Verify old started Cozy Lead session reflects the custom display name cleanly
  if (legacyLeadSessionId) {
    await openSessionById(page, legacyLeadSessionId)
    await page.locator('header').getByText('Lead Custom', { exact: true }).waitFor({ timeout: 5_000 })
  }

  // Verify blank display name falls back to default, then restore Solo Custom for cold restart
  await openCozySettings(page)
  await page.getByRole('tab', { name: 'Mode settings' }).click()
  await soloNameInput.fill('')
  await saveModeSettings(page, { scenario: `${comboBScenario}:blank-fallback`, server, signal })
  await waitForCondition(
    async () => (await readInputValueIfPresent(page, soloNameInput)) === 'Cozy Solo',
    { scenario: comboBScenario, description: 'blank soloDisplayName fell back to Cozy Solo', timeoutMs: 5_000, server, signal },
  )
  await soloNameInput.fill('Solo Custom')
  await saveModeSettings(page, { scenario: `${comboBScenario}:restore-custom`, server, signal })

  // Live partial catalog outage & Retry recovery in Web UI (no console.error suppression)
  const outageScenario = 'catalog-outage-recovery'
  await openCozySettings(page)
  await page.getByRole('tab', { name: 'Mode settings' }).click()
  const flagFile = join(controlDir, 'catalog-fail.flag')
  writeFileSync(flagFile, 'fail')
  try {
    await page.reload({ waitUntil: 'domcontentloaded' })
    await openCozySettings(page)
    const statusWarning = page.getByRole('tabpanel', { name: 'Mode settings' }).getByRole('status')
    await statusWarning.waitFor({ timeout: 10_000 })
    assert.ok((await statusWarning.textContent())?.includes(en.catalogPartial))
    await selectChoice(page, 'Provider', 'Cozy Web Main', { scenario: outageScenario, server, signal })
    await selectChoice(page, 'Provider', 'Cozy Web Sub', { scenario: outageScenario, server, signal })
    await selectChoice(page, 'Model', 'Sub Beta', { scenario: outageScenario, server, signal })

    const retryBtn = page.getByRole('tabpanel', { name: 'Mode settings' }).getByRole('button', { name: 'Retry' })
    await retryBtn.scrollIntoViewIfNeeded()
    rmSync(flagFile, { force: true })
    if (await retryBtn.isVisible().catch(() => false)) {
      await retryBtn.click({ timeout: 3_000 }).catch(async (error) => {
        if (await statusWarning.isVisible().catch(() => false)) throw error
      })
    }
    await statusWarning.waitFor({ state: 'hidden', timeout: 10_000 })
    await selectChoice(page, 'Provider', 'Cozy Web Flaky', { scenario: outageScenario, server, signal })
  } finally {
    rmSync(flagFile, { force: true })
  }

  return { coldCopyName }
}

export async function runColdRestartScenario({
  page,
  traceReader,
  session,
  server,
  workspaceDir,
  coldCopyName = 'Cold Restart Copy',
  legacyLeadSessionId,
  signal,
}) {
  const scenario = 'cold-restart'
  await dismissWelcomeIfVisible(page, { expectWelcome: false })
  await ensureWorkspaceConnected(page, workspaceDir, { scenario, server, signal })
  await openCozySettings(page)
  const soloNameInput = page.locator('input[id$="-solo-display-name"]')
  const leadNameInput = page.locator('input[id$="-lead-display-name"]')
  await waitForCondition(
    async () => (await readAttributeIfPresent(page, page.getByRole('switch', { name: 'Web search (web_search)' }), 'aria-checked')) === 'true'
      && (await readAttributeIfPresent(page, page.getByRole('switch', { name: 'Web fetch (web_fetch)' }), 'aria-checked')) === 'false'
      && (await readAttributeIfPresent(page, page.getByRole('switch', { name: 'Speak up' }), 'aria-checked')) === 'true'
      && (await readInputValueIfPresent(page, page.locator('input[id$="-speak-up-steps"]'))) === '2'
      && (await readInputValueIfPresent(page, page.locator('input[id$="-word-limit"]'))) === '5'
      && (await readInputValueIfPresent(page, soloNameInput)) === 'Solo Custom'
      && (await readInputValueIfPresent(page, leadNameInput)) === 'Lead Custom'
      && (await readAttributeIfPresent(page, page.getByRole('tab', { name: 'Specify' }), 'aria-selected')) === 'true'
      && (await readAttributeIfPresent(page, page.locator('button[aria-label^="Provider:"]'), 'aria-label'))?.includes('Cozy Web Sub')
      && (await readAttributeIfPresent(page, page.locator('button[aria-label^="Model:"]'), 'aria-label'))?.includes('Sub Beta')
      && (await readAttributeIfPresent(page, page.locator('button[aria-label^="Reasoning effort:"]'), 'aria-label'))?.includes('Medium'),
    { scenario, description: 'cold-restarted Web settings hydrated from persisted DB', timeoutMs: 10_000, server, signal },
  )
  await assertNoOverriddenBadge(page)

  await page.getByRole('tab', { name: 'Preset library' }).click()
  await waitForCondition(
    () => isEnabledIfPresent(page, page.getByRole('button', { name: 'Make a copy' })),
    { scenario, description: 'Preset library hydrated after cold restart', timeoutMs: 10_000, server, signal },
  )
  await selectChoice(page, 'Prompt preset', coldCopyName, { scenario, server, signal })
  await page.getByRole('button', { name: 'Delete' }).click()
  const coldDeleteDialog = page.getByRole('dialog', { name: 'Delete this copy?' })
  await coldDeleteDialog.waitFor({ timeout: 5_000 })
  await coldDeleteDialog.getByRole('button', { name: 'Delete' }).click()
  await coldDeleteDialog.waitFor({ state: 'hidden', timeout: 10_000 })

  if (legacyLeadSessionId) {
    await openSessionById(page, legacyLeadSessionId)
    await page.locator('header').getByText('Lead Custom', { exact: true }).waitFor({ timeout: 5_000 })
  }

  await openCozySettings(page)
  await page.getByRole('tab', { name: 'Mode settings' }).click()
  await page.locator('[data-plugin-config] label[for$="-solo-display-name"]').locator('..').getByRole('button', { name: 'Reset', exact: true }).click()
  await page.locator('[data-plugin-config] label[for$="-lead-display-name"]').locator('..').getByRole('button', { name: 'Reset', exact: true }).click()
  await page.getByRole('tab', { name: 'Follow the main agent' }).click()
  await saveModeSettings(page, { scenario, server, signal })
  assert.equal(await page.locator('[data-plugin-config] label[for$="-solo-display-name"]').locator('..').getByRole('button', { name: 'Reset', exact: true }).count(), 0)
  assert.equal(await page.locator('[data-plugin-config] label[for$="-lead-display-name"]').locator('..').getByRole('button', { name: 'Reset', exact: true }).count(), 0)

  // Verify English narrow responsive layout (430x844) keeps controls inside container and pairs aligned
  await openCozySettings(page)
  await page.setViewportSize({ width: 430, height: 844 })
  await waitForCondition(
    async () => page.evaluate(() => {
      const c = document.querySelector('[data-plugin-config]')
      return Boolean(c && c.getBoundingClientRect().width < 500)
    }),
    { scenario, description: 'English narrow container settled', timeoutMs: 5_000, server, signal },
  )
  await page.waitForTimeout(200)
  const enNarrowMode = await page.evaluate(() => {
    const config = document.querySelector('[data-plugin-config]')
    const soloIn = config?.querySelector('input[id$="-solo-display-name"]')?.getBoundingClientRect()
    const soloCh = config?.querySelector('button[aria-label^="Cozy Solo prompt preset:"]')?.getBoundingClientRect()
    return config && soloIn && soloCh ? {
      scrollWidth: config.scrollWidth,
      clientWidth: config.clientWidth,
      paired: soloCh.left > soloIn.right && Math.abs(soloCh.top - soloIn.top) <= 1.5,
    } : null
  })
  assert.ok(enNarrowMode && enNarrowMode.scrollWidth <= enNarrowMode.clientWidth + 1 && enNarrowMode.paired, 'English narrow Mode settings layout check failed')
  await page.getByRole('tab', { name: 'Preset library' }).click()
  await page.waitForTimeout(100)
  const enNarrowLib = await page.evaluate(() => {
    const config = document.querySelector('[data-plugin-config]')
    const choice = config?.querySelector('button[aria-label^="Prompt preset:"]')?.getBoundingClientRect()
    const tabs = config?.querySelector('[role="tablist"][aria-label="Agent prompt sections"]')?.getBoundingClientRect()
    const copyBtn = [...config?.querySelectorAll('button') ?? []].find(b => b.textContent?.trim() === 'Make a copy')?.getBoundingClientRect()
    return config && choice && tabs && copyBtn ? {
      scrollWidth: config.scrollWidth,
      clientWidth: config.clientWidth,
      choiceTabsSameRow: tabs.left >= choice.right - 1 && Math.abs((tabs.top + tabs.height / 2) - (choice.top + choice.height / 2)) <= 6,
      actionsWrapped: copyBtn.top >= Math.max(choice.bottom, tabs.bottom) - 1,
    } : null
  })
  assert.ok(enNarrowLib && enNarrowLib.scrollWidth <= enNarrowLib.clientWidth + 1 && enNarrowLib.choiceTabsSameRow && enNarrowLib.actionsWrapped, 'English narrow Library layout check failed')
  await page.setViewportSize({ width: 1680, height: 960 })
  await waitForCondition(
    async () => page.evaluate(() => {
      const c = document.querySelector('[data-plugin-config]')
      return Boolean(c && c.getBoundingClientRect().width > 700)
    }),
    { scenario, description: 'English wide container restored', timeoutMs: 5_000, server, signal },
  )
  await page.waitForTimeout(150)

  await returnToNewSession(page)
  await verifyComposerPresetOptions(page, ['Cozy Solo', 'Cozy Lead'])
  if (legacyLeadSessionId) {
    await openSessionById(page, legacyLeadSessionId)
    await page.locator('header').getByText('Cozy Lead', { exact: true }).waitFor({ timeout: 5_000 })
    await returnToNewSession(page)
  }
  await selectComposerPreset(page, 'Cozy Lead', { scenario, server, signal })
  const reverted = await runDelegationTurn({
    page,
    traceReader,
    session,
    server,
    signal,
    scenario: 'web-reverted-follow-spawn',
    promptText: 'WEB_PROBE_SPAWN_REVERTED',
    expectedProvider: 'spawn',
    expectedParentRoute: { provider: mainProvider, model: mainModel },
    expectedChildRoute: { provider: mainProvider, model: mainModel, reasoningEffort: 'high' },
    expectedChildReply: `WEB_CHILD_OK:${mainProvider}/${mainModel}/high`,
  })

  return {
    webFetchOnlyA: true,
    webSearchOnlyB: true,
    speakUpOffAndOn: true,
    notesWordLimit: 5,
    modeDisplayNames: true,
    overriddenBadgesRemoved: true,
    legacySessionDisplayName: Boolean(legacyLeadSessionId),
    copySurvivedRestart: true,
    revertedChildRoute: {
      runId: reverted.start.runId,
      stopReason: reverted.end.stopReason,
      provider: reverted.childReq.provider,
      model: reverted.childReq.model,
      effort: reverted.childReq.reasoningEffort,
    },
    partialCatalogRetryRecovered: true,
  }
}

async function measureModeLayout(page, soloLabelPrefix = 'Cozy Solo 提示词预设') {
  return page.evaluate((soloPrefix) => {
    const body = document.querySelector('[data-plugin-body]')
    const config = document.querySelector('[data-plugin-config]')
    const soloInput = config?.querySelector('input[id$="-solo-display-name"]')
    const leadInput = config?.querySelector('input[id$="-lead-display-name"]')
    const soloChoice = config?.querySelector(`button[aria-label^="${soloPrefix}:"]`)
    const leadChoice = config?.querySelector('button[aria-label^="Cozy Lead 提示词预设:"]')
    const lastHint = config?.querySelector('[id$="-speak-up-steps-message"]')
    const modelTabs = config?.querySelector('[aria-labelledby$="-model"] [role="tablist"]')
    const noteLimit = config?.querySelector('input[id$="-word-limit"]')
    const bar = config?.querySelector('[role="group"][aria-labelledby$="-draft"]')
    const toRect = (el) => {
      if (!el) return null
      const r = el.getBoundingClientRect()
      return { left: Math.round(r.left * 10) / 10, right: Math.round(r.right * 10) / 10, top: Math.round(r.top * 10) / 10, bottom: Math.round(r.bottom * 10) / 10, width: Math.round(r.width * 10) / 10, height: Math.round(r.height * 10) / 10 }
    }
    const barStyle = bar ? getComputedStyle(bar) : null
    return {
      viewport: { width: window.innerWidth, height: window.innerHeight },
      scrollBody: body ? { scrollTop: Math.round(body.scrollTop), scrollHeight: Math.round(body.scrollHeight), clientHeight: Math.round(body.clientHeight), rect: toRect(body) } : null,
      config: config ? { scrollWidth: Math.round(config.scrollWidth), clientWidth: Math.round(config.clientWidth), rect: toRect(config) } : null,
      soloInput: toRect(soloInput),
      soloChoice: toRect(soloChoice),
      leadInput: toRect(leadInput),
      leadChoice: toRect(leadChoice),
      lastHint: toRect(lastHint),
      modelTabs: toRect(modelTabs),
      noteLimit: toRect(noteLimit),
      saveBar: bar ? {
        rect: toRect(bar),
        borderRadius: barStyle?.borderRadius ?? null,
        boxShadow: barStyle?.boxShadow ?? null,
      } : null,
    }
  }, soloLabelPrefix)
}

async function measureLibraryLayout(page) {
  return page.evaluate(() => {
    const body = document.querySelector('[data-plugin-body]')
    const config = document.querySelector('[data-plugin-config]')
    const choice = config?.querySelector('button[aria-label^="提示词预设:"]')
    const agentTabs = config?.querySelector('[role="tablist"][aria-label="Agent 提示词段落"]')
    const copyBtn = [...config?.querySelectorAll('button') ?? []].find(b => b.textContent?.trim() === '复制为副本')
    const deleteBtn = [...config?.querySelectorAll('button') ?? []].find(b => b.textContent?.trim() === '删除')
    const textarea = config?.querySelector('textarea')
    const bar = config?.querySelector('[role="group"][aria-labelledby$="-draft"]')
    const toRect = (el) => {
      if (!el) return null
      const r = el.getBoundingClientRect()
      return { left: Math.round(r.left * 10) / 10, right: Math.round(r.right * 10) / 10, top: Math.round(r.top * 10) / 10, bottom: Math.round(r.bottom * 10) / 10, width: Math.round(r.width * 10) / 10, height: Math.round(r.height * 10) / 10 }
    }
    const barStyle = bar ? getComputedStyle(bar) : null
    return {
      viewport: { width: window.innerWidth, height: window.innerHeight },
      scrollBody: body ? { scrollTop: Math.round(body.scrollTop), scrollHeight: Math.round(body.scrollHeight), clientHeight: Math.round(body.clientHeight), rect: toRect(body) } : null,
      config: config ? { scrollWidth: Math.round(config.scrollWidth), clientWidth: Math.round(config.clientWidth), rect: toRect(config) } : null,
      choice: toRect(choice),
      agentTabs: toRect(agentTabs),
      copyBtn: toRect(copyBtn),
      deleteBtn: toRect(deleteBtn),
      textarea: toRect(textarea),
      saveBar: bar ? {
        rect: toRect(bar),
        borderRadius: barStyle?.borderRadius ?? null,
        boxShadow: barStyle?.boxShadow ?? null,
      } : null,
    }
  })
}

async function scrollConfigBottomIntoView(page) {
  await page.evaluate(() => {
    const body = document.querySelector('[data-plugin-body]')
    const config = document.querySelector('[data-plugin-config]')
    if (!body || !config) return
    const bodyRect = body.getBoundingClientRect()
    const configRect = config.getBoundingClientRect()
    const targetScrollTop = body.scrollTop + (configRect.bottom - bodyRect.bottom) + 24
    body.scrollTo({ top: Math.max(0, targetScrollTop), behavior: 'instant' })
  })
  await page.waitForTimeout(100)
}

async function scrollConfigTopIntoView(page) {
  await page.evaluate(() => {
    const body = document.querySelector('[data-plugin-body]')
    const config = document.querySelector('[data-plugin-config]')
    if (!body || !config) return
    const bodyRect = body.getBoundingClientRect()
    const configRect = config.getBoundingClientRect()
    const targetScrollTop = body.scrollTop + (configRect.top - bodyRect.top) - 16
    body.scrollTo({ top: Math.max(0, targetScrollTop), behavior: 'instant' })
  })
  await page.waitForTimeout(100)
}

function assertSaveBarGeometry(layout, label, { expectInsetMin = 8 } = {}) {
  assert.ok(layout.saveBar && layout.config?.rect && layout.scrollBody?.rect, `${label}: missing SaveBar or container rects`)
  const bar = layout.saveBar.rect
  const cfg = layout.config.rect
  const body = layout.scrollBody.rect
  assert.ok(bar.left >= cfg.left + expectInsetMin, `${label}: SaveBar left (${bar.left}) not inset inside config (${cfg.left})`)
  assert.ok(bar.right <= cfg.right - expectInsetMin, `${label}: SaveBar right (${bar.right}) not inset inside config (${cfg.right})`)
  assert.ok(bar.top >= 0 && bar.bottom <= Math.min(layout.viewport.height, body.bottom) - 4, `${label}: SaveBar outside visible scrollport (${JSON.stringify(bar)})`)
  assert.ok(parseFloat(layout.saveBar.borderRadius || '0') >= 12, `${label}: expected rounded SaveBar, got ${layout.saveBar.borderRadius}`)
  assert.ok(layout.saveBar.boxShadow && layout.saveBar.boxShadow !== 'none', `${label}: expected SaveBar elevation shadow`)
}

export async function runSettingsLayoutScenario({ page, server, workspaceDir, evidenceDir, signal }) {
  const scenario = 'zh-layout-savebar'
  const screenshots = {}
  const saveShot = async (name) => {
    if (!evidenceDir) return null
    mkdirSync(evidenceDir, { recursive: true })
    const file = join(evidenceDir, name)
    await page.screenshot({ path: file })
    screenshots[name] = name
    return name
  }

  await dismissWelcomeIfVisible(page, { expectWelcome: false })
  await ensureWorkspaceConnected(page, workspaceDir, { scenario, server, signal })
  await openCozySettings(page)

  // 1. Wide Chinese Mode Settings (1680x960)
  await page.getByRole('tab', { name: '模式设置' }).click()
  await scrollConfigTopIntoView(page)
  const wideModeClean = await measureModeLayout(page)
  assert.equal(wideModeClean.saveBar, null, 'Clean Mode settings must not render SaveBar')
  assert.ok(wideModeClean.config && wideModeClean.config.rect.width > 700, `Expected wide panel > 700px, got ${wideModeClean.config?.rect.width}`)
  assert.ok(wideModeClean.config.scrollWidth <= wideModeClean.config.clientWidth + 1, 'Wide Mode settings overflowed horizontally')
  assert.ok(wideModeClean.soloInput && wideModeClean.soloChoice && wideModeClean.leadInput && wideModeClean.leadChoice)
  assert.ok(wideModeClean.soloChoice.left > wideModeClean.soloInput.right, 'Solo controls not side-by-side')
  assert.ok(Math.abs(wideModeClean.soloInput.top - wideModeClean.soloChoice.top) <= 1.5, 'Solo controls top misaligned')
  assert.ok(Math.abs(wideModeClean.soloInput.height - wideModeClean.soloChoice.height) <= 1.5, 'Solo controls height misaligned')
  assert.ok(wideModeClean.leadChoice.left > wideModeClean.leadInput.right, 'Lead controls not side-by-side')
  assert.ok(Math.abs(wideModeClean.leadInput.top - wideModeClean.leadChoice.top) <= 1.5, 'Lead controls top misaligned')
  assert.ok(wideModeClean.leadInput.top > wideModeClean.soloInput.bottom, 'Lead row not below Solo row')
  assert.ok(wideModeClean.modelTabs && wideModeClean.noteLimit && wideModeClean.noteLimit.left > wideModeClean.modelTabs.right, 'Expected notes to the right of the model picker')
  assert.ok(Math.abs(wideModeClean.modelTabs.top - wideModeClean.noteLimit.top) <= 2, 'Model picker and notes input misaligned')
  await saveShot('zh-wide-mode-clean.png')
  await page.getByRole('tab', { name: '指定', exact: true }).click()
  const expanded = page.locator('[role=tabpanel][id$="-override-panel"]')
  await expanded.waitFor({ state: 'visible' })
  const details = await expanded.boundingBox()
  assert.ok(details && details.y >= wideModeClean.noteLimit.bottom && details.width >= wideModeClean.config.clientWidth - 1, 'Model choices require a separate full row')
  await saveShot('zh-wide-model-options.png')
  await page.getByRole('button', { name: '放弃修改', exact: true }).click()
  await expanded.waitFor({ state: 'hidden' })

  // Top edit without scrolling -> floating SaveBar -> direct Save
  const scrollBeforeEdit = wideModeClean.scrollBody?.scrollTop ?? 0
  const soloInput = page.locator('input[id$="-solo-display-name"]')
  await soloInput.fill('星海独奏模式')
  const modeBar = page.getByRole('group', { name: '有未保存的修改' })
  await modeBar.waitFor({ timeout: 5_000 })
  await page.waitForTimeout(80)
  const wideModeUnsaved = await measureModeLayout(page)
  assert.ok(
    wideModeUnsaved.scrollBody && wideModeUnsaved.lastHint && wideModeUnsaved.saveBar
      && Math.abs(wideModeUnsaved.scrollBody.scrollTop - scrollBeforeEdit) <= 40
      && wideModeUnsaved.saveBar.rect.top >= wideModeUnsaved.lastHint.bottom - 1,
    `Expected wide SaveBar below last visible item without scrolling (${JSON.stringify({ scrollBeforeEdit, scrollTop: wideModeUnsaved.scrollBody?.scrollTop, lastHint: wideModeUnsaved.lastHint, bar: wideModeUnsaved.saveBar?.rect })})`,
  )
  assertSaveBarGeometry(wideModeUnsaved, 'zh-wide-mode-unsaved')
  await saveShot('zh-wide-mode-unsaved.png')
  await modeBar.getByRole('button', { name: '保存', exact: true }).click()
  await modeBar.waitFor({ state: 'hidden', timeout: 10_000 })
  await page.locator('button[aria-label^="星海独奏模式 提示词预设:"]').waitFor({ timeout: 5_000 })

  // Tab switch preserves draft, scroll bottom leaves last item uncovered, Discard restores value
  await soloInput.fill('跨页草稿测试')
  await modeBar.waitFor({ timeout: 5_000 })
  await page.getByRole('tab', { name: '预设库' }).click()
  assert.equal(await page.getByRole('group', { name: '有未保存的修改' }).count(), 0, 'Mode SaveBar leaked onto Preset library tab')
  await page.getByRole('tab', { name: '模式设置' }).click()
  assert.equal(await soloInput.inputValue(), '跨页草稿测试', 'Mode draft lost across tab switch')
  await modeBar.waitFor({ timeout: 5_000 })
  await scrollConfigBottomIntoView(page)
  const wideModeBottom = await measureModeLayout(page, '星海独奏模式 提示词预设')
  assertSaveBarGeometry(wideModeBottom, 'zh-wide-mode-bottom')
  assert.ok(
    wideModeBottom.saveBar.rect.top >= wideModeBottom.lastHint.bottom - 1,
    `Wide Mode SaveBar covered last item at bottom: ${JSON.stringify({ bar: wideModeBottom.saveBar?.rect, lastHint: wideModeBottom.lastHint, config: wideModeBottom.config?.rect, scrollBody: wideModeBottom.scrollBody })}`,
  )
  await modeBar.getByRole('button', { name: '放弃修改', exact: true }).click()
  await modeBar.waitFor({ state: 'hidden', timeout: 5_000 })
  assert.equal(await soloInput.inputValue(), '星海独奏模式')

  // Validation disables Save while keeping Discard active; restore default
  await soloInput.fill('Cozy Lead')
  assert.equal(await soloInput.getAttribute('aria-invalid'), 'true')
  assert.equal(await modeBar.getByRole('button', { name: '保存', exact: true }).isDisabled(), true)
  await modeBar.getByRole('button', { name: '放弃修改', exact: true }).click()
  await modeBar.waitFor({ state: 'hidden', timeout: 5_000 })
  await page.locator('[data-plugin-config] label[for$="-solo-display-name"]').locator('..').getByRole('button', { name: '重置', exact: true }).click()
  await modeBar.getByRole('button', { name: '保存', exact: true }).click()
  await modeBar.waitFor({ state: 'hidden', timeout: 10_000 })

  // 2. Wide Chinese Preset Library (1680x960) + Long preset name
  await page.getByRole('tab', { name: '预设库' }).click()
  await scrollConfigTopIntoView(page)
  const wideLibInitial = await measureLibraryLayout(page)
  assert.equal(wideLibInitial.saveBar, null, 'Clean Library must not render SaveBar')
  assert.ok(wideLibInitial.choice && wideLibInitial.agentTabs && wideLibInitial.copyBtn)
  assert.ok(wideLibInitial.agentTabs.left >= wideLibInitial.choice.right - 1, 'Choice and Agent tabs not adjacent')
  assert.ok(wideLibInitial.copyBtn.left >= wideLibInitial.agentTabs.right - 1, 'Copy button not to the right of Agent tabs')

  await page.getByRole('button', { name: '复制为副本', exact: true }).click()
  const libNameInput = page.getByRole('tabpanel', { name: '预设库' }).getByLabel('名称', { exact: true })
  await libNameInput.waitFor({ timeout: 5_000 })
  const longCopyName = '超长自定义提示词预设名称用于验证宽窄屏容器溢出截断与按钮换行表现测试样本 Alpha-020'
  await libNameInput.fill(longCopyName)
  const libBar = page.getByRole('group', { name: '有未保存的修改' })
  await libBar.waitFor({ timeout: 5_000 })
  await page.waitForTimeout(80)
  const wideLibUnsaved = await measureLibraryLayout(page)
  assertSaveBarGeometry(wideLibUnsaved, 'zh-wide-library-unsaved')
  await saveShot('zh-wide-library-unsaved.png')
  await libBar.getByRole('button', { name: '保存', exact: true }).click()
  await libBar.waitFor({ state: 'hidden', timeout: 10_000 })

  const wideLibLongClean = await measureLibraryLayout(page)
  assert.ok(wideLibLongClean.config.scrollWidth <= wideLibLongClean.config.clientWidth + 1, 'Long preset name overflowed wide Library')
  assert.ok(wideLibLongClean.choice.height <= 40, 'Long preset name wrapped selector vertically')
  assert.ok(wideLibLongClean.agentTabs.left >= wideLibLongClean.choice.right - 1 && wideLibLongClean.copyBtn.left >= wideLibLongClean.agentTabs.right - 1, 'Wide Library controls did not stay on one row with long name')
  await saveShot('zh-wide-library-clean.png')

  // Verify sub-tab & top-tab switch preserve Library draft, then Discard
  const promptBox = page.locator('[data-plugin-config] textarea')
  const savedPrompt = await promptBox.inputValue()
  await promptBox.fill(`${savedPrompt}\nZH_DRAFT_CHECK`)
  await libBar.waitFor({ timeout: 5_000 })
  await page.getByRole('tab', { name: '子 Agent', exact: true }).click()
  await libBar.waitFor({ timeout: 5_000 })
  await page.getByRole('tab', { name: '模式设置' }).click()
  assert.equal(await page.getByRole('group', { name: '有未保存的修改' }).count(), 0, 'Library SaveBar leaked onto Mode settings tab')
  await page.getByRole('tab', { name: '预设库' }).click()
  await libBar.waitFor({ timeout: 5_000 })
  await page.getByRole('tab', { name: '主 Agent', exact: true }).click()
  assert.ok((await promptBox.inputValue()).includes('ZH_DRAFT_CHECK'), 'Library draft lost across tab switch')
  await libBar.getByRole('button', { name: '放弃修改', exact: true }).click()
  await libBar.waitFor({ state: 'hidden', timeout: 5_000 })
  assert.equal(await promptBox.inputValue(), savedPrompt)

  // 3. Narrow Chinese Mode Settings & Preset Library (430x844)
  await page.setViewportSize({ width: 430, height: 844 })
  await waitForCondition(
    async () => page.evaluate(() => {
      const c = document.querySelector('[data-plugin-config]')
      return Boolean(c && c.getBoundingClientRect().width < 500)
    }),
    { scenario, description: 'Chinese narrow container settled', timeoutMs: 5_000, server, signal },
  )
  await page.waitForTimeout(200)

  const narrowLibClean = await measureLibraryLayout(page)
  assert.ok(narrowLibClean.config.scrollWidth <= narrowLibClean.config.clientWidth + 1, 'Narrow Library overflowed horizontally with long name')
  assert.ok(narrowLibClean.agentTabs.left >= narrowLibClean.choice.right - 1, 'Narrow Library Choice & Agent tabs failed to stay side-by-side')
  assert.ok(Math.abs((narrowLibClean.agentTabs.top + narrowLibClean.agentTabs.height / 2) - (narrowLibClean.choice.top + narrowLibClean.choice.height / 2)) <= 6, 'Narrow Library Choice & Agent tabs misaligned')
  assert.ok(narrowLibClean.copyBtn.top >= Math.max(narrowLibClean.choice.bottom, narrowLibClean.agentTabs.bottom) - 1, 'Narrow Library actions did not wrap cleanly below controls')

  await scrollConfigTopIntoView(page)
  await libNameInput.fill(`${longCopyName}-窄屏`)
  await libBar.waitFor({ timeout: 5_000 })
  await page.waitForTimeout(80)
  const narrowLibUnsaved = await measureLibraryLayout(page)
  assertSaveBarGeometry(narrowLibUnsaved, 'zh-narrow-library-unsaved', { expectInsetMin: 2 })
  await saveShot('zh-narrow-library-unsaved.png')
  await libBar.getByRole('button', { name: '保存', exact: true }).click()
  await libBar.waitFor({ state: 'hidden', timeout: 10_000 })

  // Narrow Library scroll bottom & discard, then clean up test copy
  await promptBox.fill(`${savedPrompt}\nZH_NARROW_BOTTOM`)
  await libBar.waitFor({ timeout: 5_000 })
  await scrollConfigBottomIntoView(page)
  const narrowLibBottom = await measureLibraryLayout(page)
  assertSaveBarGeometry(narrowLibBottom, 'zh-narrow-library-bottom', { expectInsetMin: 2 })
  assert.ok(narrowLibBottom.saveBar.rect.top >= narrowLibBottom.textarea.bottom - 1, 'Narrow Library SaveBar covered textarea at bottom')
  await libBar.getByRole('button', { name: '放弃修改', exact: true }).click()
  await libBar.waitFor({ state: 'hidden', timeout: 5_000 })

  await page.getByRole('button', { name: '删除', exact: true }).click()
  const zhDeleteDialog = page.getByRole('dialog', { name: '删除这个副本？' })
  await zhDeleteDialog.waitFor({ timeout: 5_000 })
  await zhDeleteDialog.getByRole('button', { name: '删除', exact: true }).click()
  await zhDeleteDialog.waitFor({ state: 'hidden', timeout: 10_000 })

  // Narrow Mode Settings
  await page.getByRole('tab', { name: '模式设置' }).click()
  await scrollConfigTopIntoView(page)
  const narrowModeClean = await measureModeLayout(page)
  assert.equal(narrowModeClean.saveBar, null, 'Clean narrow Mode settings must not render SaveBar')
  assert.ok(narrowModeClean.config.scrollWidth <= narrowModeClean.config.clientWidth + 1, 'Narrow Mode settings overflowed horizontally')
  for (const mode of ['solo', 'lead']) {
    const input = narrowModeClean[`${mode}Input`]
    const choice = narrowModeClean[`${mode}Choice`]
    assert.ok(choice.left > input.right && Math.abs(choice.top - input.top) <= 1.5, `${mode} controls should fit side-by-side`)
  }
  assert.ok(narrowModeClean.noteLimit.top > narrowModeClean.modelTabs.bottom, 'Narrow notes should follow model selection')
  await saveShot('zh-narrow-mode-clean.png')

  await soloInput.fill('窄屏顶部直存')
  await modeBar.waitFor({ timeout: 5_000 })
  await page.waitForTimeout(80)
  const narrowModeUnsaved = await measureModeLayout(page)
  assert.ok(
    narrowModeUnsaved.lastHint && narrowModeUnsaved.saveBar
      && narrowModeUnsaved.lastHint.bottom > narrowModeUnsaved.saveBar.rect.bottom,
    `Expected narrow sticky SaveBar to float while bottom field is below the fold (${JSON.stringify({ lastHint: narrowModeUnsaved.lastHint, bar: narrowModeUnsaved.saveBar?.rect })})`,
  )
  assertSaveBarGeometry(narrowModeUnsaved, 'zh-narrow-mode-unsaved', { expectInsetMin: 2 })
  await saveShot('zh-narrow-mode-unsaved.png')
  await modeBar.getByRole('button', { name: '保存', exact: true }).click()
  await modeBar.waitFor({ state: 'hidden', timeout: 10_000 })

  await soloInput.fill('窄屏底部放弃')
  await modeBar.waitFor({ timeout: 5_000 })
  await scrollConfigBottomIntoView(page)
  const narrowModeBottom = await measureModeLayout(page, '窄屏顶部直存 提示词预设')
  assertSaveBarGeometry(narrowModeBottom, 'zh-narrow-mode-bottom', { expectInsetMin: 2 })
  assert.ok(narrowModeBottom.saveBar.rect.top >= narrowModeBottom.lastHint.bottom - 1, 'Narrow Mode SaveBar covered last item at bottom')
  await modeBar.getByRole('button', { name: '放弃修改', exact: true }).click()
  await modeBar.waitFor({ state: 'hidden', timeout: 5_000 })
  assert.equal(await soloInput.inputValue(), '窄屏顶部直存')

  await page.evaluate(() => { const b = document.querySelector('[data-plugin-body]'); if (b) b.scrollTop = 0 })
  await page.locator('[data-plugin-config] label[for$="-solo-display-name"]').locator('..').getByRole('button', { name: '重置', exact: true }).click()
  await modeBar.getByRole('button', { name: '保存', exact: true }).click()
  await modeBar.waitFor({ state: 'hidden', timeout: 10_000 })

  const evidence = {
    locale: 'zh-CN',
    dshVersion: server.version,
    wide: {
      modeClean: wideModeClean,
      modeUnsaved: wideModeUnsaved,
      modeBottom: wideModeBottom,
      libraryInitial: wideLibInitial,
      libraryUnsaved: wideLibUnsaved,
      libraryLongClean: wideLibLongClean,
    },
    narrow: {
      libraryClean: narrowLibClean,
      libraryUnsaved: narrowLibUnsaved,
      libraryBottom: narrowLibBottom,
      modeClean: narrowModeClean,
      modeUnsaved: narrowModeUnsaved,
      modeBottom: narrowModeBottom,
    },
    checks: {
      pairedModeRowsAligned: true,
      widePanelUncapped: true,
      libraryChoiceAdjacentAgentTabs: true,
      libraryActionsWrappedFirst: true,
      longNameNoOverflow: true,
      saveBarInsetRoundedBothTabs: true,
      saveBarVisibleWithoutScrollTopEdit: true,
      saveBarBottomClearance: true,
      draftsPreservedAcrossTabs: true,
      discardAndValidationPassed: true,
    },
    screenshots,
  }
  if (evidenceDir) {
    mkdirSync(evidenceDir, { recursive: true })
    writeFileSync(join(evidenceDir, 'ui.json'), `${JSON.stringify(evidence, null, 2)}\n`)
  }
  return evidence
}
