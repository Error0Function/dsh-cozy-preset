import assert from 'node:assert/strict'
import { existsSync } from 'node:fs'
import { chromium } from 'playwright'
import { sanitizeDiagnosticError, sanitizeDiagnosticText } from '../../scripts/commands.mjs'
import { waitForCondition } from './wait.mjs'

const composerNoticeDismissedKey = 'dsh.agent-preset.composer-notice-dismissed'
const sessionPanelDockingKey = 'dsh.session-panel.docked'

function isTransientDomReadError(page, error) {
  if (page.isClosed()) return false
  const name = error instanceof Error ? error.name : ''
  const message = error instanceof Error ? error.message : String(error)
  return name === 'TimeoutError' || /not attached to the DOM|Element is not attached/i.test(message)
}

export async function readAttributeIfPresent(page, locator, attr) {
  if ((await locator.count()) === 0) return undefined
  try {
    return await locator.first().getAttribute(attr, { timeout: 1_000 })
  } catch (error) {
    if (isTransientDomReadError(page, error)) return undefined
    throw error
  }
}

async function readTextIfPresent(page, locator) {
  if ((await locator.count()) === 0) return undefined
  try {
    return await locator.first().textContent({ timeout: 1_000 })
  } catch (error) {
    if (isTransientDomReadError(page, error)) return undefined
    throw error
  }
}

export async function readInputValueIfPresent(page, locator) {
  if ((await locator.count()) === 0) return undefined
  try {
    return await locator.first().inputValue({ timeout: 1_000 })
  } catch (error) {
    if (isTransientDomReadError(page, error)) return undefined
    throw error
  }
}

export async function isEnabledIfPresent(page, locator) {
  if ((await locator.count()) === 0) return false
  try {
    return await locator.first().isEnabled({ timeout: 1_000 })
  } catch (error) {
    if (isTransientDomReadError(page, error)) return false
    throw error
  }
}

async function isDisabledIfPresent(page, locator) {
  if ((await locator.count()) === 0) return undefined
  try {
    return await locator.first().isDisabled({ timeout: 1_000 })
  } catch (error) {
    if (isTransientDomReadError(page, error)) return undefined
    throw error
  }
}

export function assertChromiumAvailable() {
  const executablePath = chromium.executablePath()
  if (!executablePath || !existsSync(executablePath)) {
    throw new Error(
      `Playwright Chromium executable was not found (${executablePath || 'empty path'}). ` +
      'Run `pnpm run test:web -- --install-browser` and retry.',
    )
  }
  return executablePath
}

export async function launchChromium() {
  assertChromiumAvailable()
  try {
    return await chromium.launch({ headless: true })
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error)
    if (/error while loading shared libraries|missing dependencies|libnss3|libgbm1|libatk|host system/i.test(message)) {
      throw new Error(
        `Failed to launch Playwright Chromium due to missing system libraries. ` +
        `On Linux, install browser OS dependencies via Playwright's official installer (\`pnpm exec playwright install-deps chromium\`) and retry.\n` +
        sanitizeDiagnosticText(message),
      )
    }
    throw sanitizeDiagnosticError(error)
  }
}

export async function openTrackedPage(
  browser,
  url,
  {
    goto = (page, targetUrl) => page.goto(targetUrl, { waitUntil: 'domcontentloaded' }),
    locale = 'en-US',
    viewport = { width: 1680, height: 960 },
  } = {},
) {
  const context = await browser.newContext({
    locale,
    timezoneId: 'Asia/Shanghai',
    viewport,
  })
  const page = await context.newPage()
  const pageErrors = []
  const consoleErrors = []

  page.on('pageerror', (error) => {
    pageErrors.push(sanitizeDiagnosticText(error?.stack || error?.message || String(error), [url]))
  })
  page.on('console', (msg) => {
    if (msg.type() === 'error') {
      consoleErrors.push(sanitizeDiagnosticText(msg.text(), [url]))
    }
  })

  await page.addInitScript(([noticeKey, dockingKey]) => {
    try {
      if (localStorage.getItem(noticeKey) === null) localStorage.setItem(noticeKey, 'true')
      if (localStorage.getItem(dockingKey) === null) localStorage.setItem(dockingKey, 'false')
    } catch {
      // Ignore storage access failures before origin document loads.
    }
  }, [composerNoticeDismissedKey, sessionPanelDockingKey])

  try {
    await goto(page, url)
  } catch (error) {
    await context.close().catch(() => undefined)
    throw sanitizeDiagnosticError(error, [url])
  }

  return {
    context,
    page,
    errorSummary() {
      return {
        pageErrorCount: pageErrors.length,
        consoleErrorCount: consoleErrors.length,
        lastPageError: pageErrors.at(-1) ?? null,
        lastConsoleError: consoleErrors.at(-1) ?? null,
      }
    },
    assertClean() {
      assert.deepEqual(pageErrors, [], `Unexpected uncaught pageerror(s): ${pageErrors.join(' | ')}`)
      assert.deepEqual(consoleErrors, [], `Unexpected console.error(s): ${consoleErrors.join(' | ')}`)
    },
  }
}

export async function dismissWelcomeIfVisible(page, { expectWelcome = false } = {}) {
  await page.locator('[data-slot="root"]').waitFor({ state: 'attached', timeout: 20_000 })
  const continueButton = page.getByRole('button', { name: /^(Continue|继续)$/ })
  const composer = page.locator('[data-composer-input][contenteditable="true"]')
  if (expectWelcome) {
    await continueButton.waitFor({ state: 'visible', timeout: 15_000 })
  } else {
    await Promise.race([
      continueButton.waitFor({ state: 'visible', timeout: 15_000 }),
      composer.waitFor({ state: 'visible', timeout: 15_000 }),
    ])
  }
  if (await continueButton.isVisible().catch(() => false)) {
    await continueButton.click()
    await continueButton.waitFor({ state: 'hidden', timeout: 10_000 }).catch(() => undefined)
  }
}

async function ensureSidebarOpen(page) {
  const openSidebar = page.getByRole('button', { name: /^(Open sidebar|打开侧边栏)$/ })
  if (await openSidebar.isVisible().catch(() => false)) {
    try {
      await openSidebar.click({ timeout: 5_000 })
    } catch (error) {
      if (!(await openSidebar.isVisible().catch(() => false))) return
      throw error
    }
  }
}

export async function ensureWorkspaceConnected(
  page,
  workspaceDir,
  { forceSwitch = false, scenario = 'workspace:connect', server, signal } = {},
) {
  const composer = page.locator('[data-composer-input][contenteditable="true"]')
  if (!forceSwitch && await composer.isVisible().catch(() => false)) return
  await ensureSidebarOpen(page)
  const addWorkspace = page.getByRole('button', { name: /^(Add workspace|添加工作区)$/ })
  await addWorkspace.waitFor({ timeout: 15_000 })
  await addWorkspace.click()
  const dialog = page.getByRole('dialog', { name: /^(Select Workspace Directory|选择工作区目录)$/ })
  await dialog.waitFor({ timeout: 10_000 })
  const openBtn = dialog.getByRole('button', { name: /^(Open|打开)$/ })
  await waitForCondition(
    async () => (await isDisabledIfPresent(page, openBtn)) === false,
    {
      scenario,
      description: 'Select Workspace Directory initial listing',
      timeoutMs: 10_000,
      server,
      signal,
    },
  )
  const pathInput = dialog.locator('input[aria-label="Edit path"], input[aria-label="编辑路径"]')
  for (let attempt = 0; attempt < 3; attempt++) {
    const editBtn = dialog.getByRole('button', { name: /^(Edit path|编辑路径)$/ })
    if (await editBtn.isVisible().catch(() => false)) {
      await editBtn.click()
    }
    try {
      await pathInput.waitFor({ state: 'visible', timeout: 3_000 })
      await pathInput.fill(workspaceDir, { timeout: 5_000 })
      break
    } catch (error) {
      if (attempt === 2) throw error
    }
  }
  await page.keyboard.press('Enter')
  await pathInput.waitFor({ state: 'detached', timeout: 10_000 })
  await openBtn.click()
  await dialog.waitFor({ state: 'hidden', timeout: 10_000 })
  await composer.waitFor({ timeout: 15_000 })
}

export async function openCozySettings(page) {
  await page.locator('[data-slot="root"]').waitFor({ state: 'attached', timeout: 20_000 })
  const configRoot = page.locator('[data-plugin-detail="dsh-cozy-preset"] [data-plugin-config]')
  if (await configRoot.isVisible().catch(() => false)) return configRoot
  await ensureSidebarOpen(page)
  await page.getByRole('button', { name: /^(Plugins|插件)$/ }).click()
  const cardOpen = page.locator('[data-plugin-package="dsh-cozy-preset"] button:not([role="switch"])')
  await cardOpen.waitFor({ timeout: 15_000 })
  await cardOpen.click()
  await configRoot.waitFor({ timeout: 15_000 })
  return configRoot
}

export async function returnToNewSession(page) {
  await ensureSidebarOpen(page)
  const newSession = page.locator('button[aria-label="New session"]:visible').last()
  await newSession.waitFor({ timeout: 10_000 })
  await newSession.click()
  const composer = page.locator('[data-composer-input][contenteditable="true"]')
  await composer.waitFor({ timeout: 15_000 })
}

export async function openSessionById(page, sessionId) {
  await ensureSidebarOpen(page)
  const row = page.locator(`[data-row-key="session:${sessionId}"]`)
  if (!(await row.isVisible().catch(() => false))) {
    const workspaces = page.locator('[data-row-key^="workspace:"]')
    const count = await workspaces.count()
    for (let i = 0; i < count; i++) {
      const ws = workspaces.nth(i)
      if ((await ws.getAttribute('aria-expanded')) === 'false') {
        await ws.click()
      }
    }
  }
  await row.waitFor({ state: 'visible', timeout: 10_000 })
  await row.click()
  await page.locator(`[data-conversation-session="${sessionId}"] [data-composer-input][contenteditable="true"]`).waitFor({ timeout: 15_000 })
}

export async function selectComposerPreset(page, targetLabel, { scenario = 'composer:preset', server, signal } = {}) {
  const trigger = page.locator('button[aria-haspopup="menu"][title*="preset" i]')
  await trigger.waitFor({ timeout: 10_000 })
  await trigger.click()
  const menu = page.locator('[role="menu"]')
  await menu.waitFor({ timeout: 5_000 })
  await menu.getByText(targetLabel, { exact: true }).click()
  await waitForCondition(
    async () => (await readTextIfPresent(page, trigger))?.includes(targetLabel),
    {
      scenario,
      description: `composer preset ${targetLabel}`,
      timeoutMs: 10_000,
      server,
      signal,
    },
  )
}

export async function verifyComposerPresetOptions(page, labels) {
  const trigger = page.locator('button[aria-haspopup="menu"][title*="preset" i]')
  await trigger.waitFor({ timeout: 10_000 })
  await trigger.click()
  const menu = page.locator('[role="menu"]')
  await menu.waitFor({ timeout: 5_000 })
  for (const label of labels) {
    await menu.getByText(label, { exact: true }).waitFor({ timeout: 5_000 })
  }
  await page.keyboard.press('Escape')
  await menu.waitFor({ state: 'hidden', timeout: 5_000 }).catch(() => undefined)
}

export async function selectChoice(page, labelPrefix, optionText, { scenario = 'settings:choice', server, signal } = {}) {
  const trigger = page.locator(`button[aria-label^="${labelPrefix}:"]`)
  await trigger.waitFor({ timeout: 10_000 })
  await trigger.click()
  const menu = page.locator('[role="menu"]')
  await menu.waitFor({ timeout: 5_000 })
  await menu.getByText(optionText, { exact: true }).click()
  await waitForCondition(
    async () => (await readAttributeIfPresent(page, trigger, 'aria-label'))?.includes(optionText),
    {
      scenario,
      description: `Choice ${labelPrefix} = ${optionText}`,
      timeoutMs: 10_000,
      server,
      signal,
    },
  )
}

export async function setSwitch(page, label, desired, { scenario = 'settings:switch', server, signal } = {}) {
  const sw = page.getByRole('switch', { name: label })
  await sw.waitFor({ timeout: 10_000 })
  const current = await sw.getAttribute('aria-checked')
  if (current !== String(desired)) {
    await sw.click()
  }
  await waitForCondition(
    async () => (await readAttributeIfPresent(page, sw, 'aria-checked')) === String(desired),
    {
      scenario,
      description: `switch ${label} = ${desired}`,
      timeoutMs: 5_000,
      server,
      signal,
    },
  )
}

export async function saveModeSettings(page, { scenario = 'settings:save', server, signal } = {}) {
  const panel = page.getByRole('tabpanel', { name: 'Mode settings' })
  const draftBar = panel.getByRole('group', { name: 'Unsaved changes' })
  const save = draftBar.getByRole('button', { name: 'Save', exact: true })
  await save.waitFor({ timeout: 5_000 })
  await waitForCondition(
    () => isEnabledIfPresent(page, save),
    {
      scenario,
      description: 'Mode settings Save enabled',
      timeoutMs: 5_000,
      server,
      signal,
    },
  )
  await save.click()
  await waitForCondition(
    async () => (await draftBar.count()) === 0,
    {
      scenario,
      description: 'Mode settings Save completed',
      timeoutMs: 10_000,
      server,
      signal,
    },
  )
  assert.equal(await panel.getByRole('alert').count(), 0, `${scenario}: unexpected error alert after saving mode settings`)
}

export async function sendComposerPrompt({
  page,
  traceReader,
  promptText,
  checkTrace,
  scenario = 'web-e2e',
  description = `trace settlement for ${promptText}`,
  session,
  server,
  timeoutMs = 25_000,
  signal,
}) {
  const offset = traceReader.sync().length
  const composer = page.locator('[data-composer-input][contenteditable="true"]')
  await composer.waitFor({ timeout: 15_000 })
  await composer.click()
  await page.keyboard.press('ControlOrMeta+A')
  await page.keyboard.type(promptText)
  await page.keyboard.press('Enter')
  const matched = await waitForCondition(
    () => checkTrace(traceReader.slice(offset)),
    {
      scenario,
      description,
      timeoutMs,
      intervalMs: 100,
      signal,
      server,
      describeState: () => {
        const err = session ? `, browser=${JSON.stringify(session.errorSummary())}` : ''
        return `${traceReader.summary(offset)}${err}`
      },
    },
  )
  await composer.waitFor({ timeout: 15_000 })
  return { offset, matched, slice: traceReader.slice(offset) }
}
