import { mkdirSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { assertCozyEnabledInConfigDump, log, reportHome, run, sanitizeDiagnosticError, sanitizeDiagnosticText, scratchDir } from '../../scripts/commands.mjs'
import { runColdRestartScenario, runControlsAndOutageScenario, runDelegationScenario, runPresetLibraryScenario, runSettingsLayoutScenario } from './scenarios.mjs'
import { startWebServer } from './server.mjs'
import { assertChromiumAvailable, dismissWelcomeIfVisible, ensureWorkspaceConnected, launchChromium, openTrackedPage } from './ui.mjs'
import { createTraceReader } from './wait.mjs'

export { assertChromiumAvailable, openTrackedPage }

export async function runWebE2E({ bin, tgz, version }) {
  const timings = {}
  const totalStart = Date.now()
  const scratch = scratchDir('dsh-web-')
  const homeDir = join(scratch, 'home')
  const workspaceDir = join(scratch, 'workspace')
  const controlDir = join(scratch, 'control')
  const tmpDir = join(scratch, 'tmp')
  const traceFile = join(scratch, 'trace.jsonl')
  const patchFile = join(scratch, 'web.patch.yml')
  mkdirSync(homeDir, { recursive: true })
  mkdirSync(workspaceDir, { recursive: true })
  mkdirSync(controlDir, { recursive: true })
  mkdirSync(tmpDir, { recursive: true })

  const isolatedEnv = {
    ...process.env,
    DSH_HOME: homeDir,
    DSH_TELEMETRY_DISABLED: '1',
    TMPDIR: tmpDir,
    TEMP: tmpDir,
    TMP: tmpDir,
    COZY_WEB_TRACE_FILE: traceFile,
    COZY_WEB_CONTROL_DIR: controlDir,
  }

  const traceReader = createTraceReader(traceFile)
  const knownSecrets = new Set()
  const rememberSecrets = (srv) => {
    for (const s of srv?.secrets ?? []) knownSecrets.add(s)
  }
  const currentSecrets = () => [...knownSecrets]
  let server
  let browser
  let activeSession
  const report = { version, modes: {}, cases: {} }
  const abortController = new AbortController()
  const onStopSignal = (sig) => {
    abortController.abort(new Error(`Web E2E cancelled by ${sig}`))
    void browser?.close().catch(() => undefined)
    void server?.stop().catch(() => undefined)
  }
  process.once('SIGINT', onStopSignal)
  process.once('SIGTERM', onStopSignal)

  let mainError
  try {
    const cliVersionOut = (await run('check DSH CLI version for Web E2E', process.execPath, [bin, '--version'], {
      cwd: scratch,
      env: isolatedEnv,
      capture: true,
      echo: false,
    })).stdout.trim()
    if (cliVersionOut !== version) {
      throw new Error(`Expected DSH CLI version ${version}, got ${cliVersionOut || '(empty)'}`)
    }
    report.actualCliVersion = cliVersionOut

    const patchModule = await import(pathToFileURL(fileURLToPath(new URL('./patch.mjs', import.meta.url))).href)
    const patchRows = await patchModule.patches(bin)
    writeFileSync(patchFile, JSON.stringify(patchRows, null, 2) + '\n')

    const installStart = Date.now()
    await run('install archive in isolated web profile', process.execPath, [bin, 'plugin', '--profile', 'web', 'add', realpathSync(tgz), '--ignore-scripts'], {
      cwd: scratch,
      env: isolatedEnv,
    })
    timings.installMs = Date.now() - installStart

    const dumpRes = await run('dump web profile configuration', process.execPath, [bin, '--profile', 'web', '--patch', patchFile, '--dump-config'], {
      cwd: scratch,
      env: isolatedEnv,
      capture: true,
      echo: false,
    })
    report.configurationExport = await assertCozyEnabledInConfigDump(dumpRes.stdout, { bin, profile: 'web' })
    log(`Verified web --dump-config (cli=${cliVersionOut}, entry=${report.configurationExport.entryName}, enabled=true, entries=${report.configurationExport.entryCount})`)

    const launchStart = Date.now()
    browser = await launchChromium()
    timings.browserLaunchMs = Date.now() - launchStart

    // Server instance #1
    const srv1Start = Date.now()
    server = await startWebServer({ bin, patchFile, workspaceDir, env: isolatedEnv, signal: abortController.signal })
    rememberSecrets(server)
    timings.server1StartMs = Date.now() - srv1Start
    log(`Web E2E server #1 ready at ${server.origin}`)

    activeSession = await openTrackedPage(browser, server.entryUrl)
    await dismissWelcomeIfVisible(activeSession.page, { expectWelcome: true })
    await ensureWorkspaceConnected(activeSession.page, workspaceDir, { forceSwitch: true, server, signal: abortController.signal })

    const presetOutcome = await runPresetLibraryScenario({
      page: activeSession.page,
      traceReader,
      session: activeSession,
      server,
      signal: abortController.signal,
    })
    report.modes.composerOptions = presetOutcome.composerOptions
    report.cases.presetLibrary = presetOutcome.presetLibrary

    const delegationOutcome = await runDelegationScenario({
      page: activeSession.page,
      traceReader,
      session: activeSession,
      server,
      signal: abortController.signal,
    })
    report.cases.delegation = delegationOutcome

    const { coldCopyName } = await runControlsAndOutageScenario({
      page: activeSession.page,
      traceReader,
      session: activeSession,
      server,
      controlDir,
      legacyLeadSessionId: delegationOutcome.parentSessionId,
      signal: abortController.signal,
    })

    // Assert server #1 browser session stayed free of uncaught errors and confirm clean stop
    activeSession.assertClean()
    await activeSession.context.close()
    activeSession = undefined
    await server.stop()
    server = undefined

    // Server instance #2 (cold restart reusing the SAME DSH_HOME & DB, fresh BrowserContext)
    const srv2Start = Date.now()
    server = await startWebServer({ bin, patchFile, workspaceDir, env: isolatedEnv, signal: abortController.signal })
    rememberSecrets(server)
    timings.server2ColdRestartMs = Date.now() - srv2Start
    log(`Web E2E server #2 (cold restart) ready at ${server.origin}`)

    activeSession = await openTrackedPage(browser, server.entryUrl)
    report.cases.coldRestartAndControls = await runColdRestartScenario({
      page: activeSession.page,
      traceReader,
      session: activeSession,
      server,
      workspaceDir,
      coldCopyName,
      legacyLeadSessionId: delegationOutcome.parentSessionId,
      signal: abortController.signal,
    })

    activeSession.assertClean()
    await activeSession.context.close()
    activeSession = undefined

    const evidenceDir = process.env.COZY_WEB_UI_EVIDENCE_DIR?.trim() || undefined
    activeSession = await openTrackedPage(browser, server.entryUrl, {
      locale: 'zh-CN',
      viewport: { width: 1680, height: 960 },
    })
    report.cases.settingsLayout = await runSettingsLayoutScenario({
      page: activeSession.page,
      server: { ...server, version },
      workspaceDir,
      evidenceDir,
      signal: abortController.signal,
    })

    activeSession.assertClean()
    await activeSession.context.close()
    activeSession = undefined
    await browser.close()
    browser = undefined
    await server.stop()
    server = undefined

    timings.totalMs = Date.now() - totalStart
    report.timings = timings
    return report
  } catch (error) {
    const secrets = currentSecrets()
    mainError = sanitizeDiagnosticError(error, secrets)
    reportHome(homeDir)
    try {
      traceReader.sync()
    } catch (traceError) {
      log(`Web E2E trace inspection failed: ${sanitizeDiagnosticText(traceError instanceof Error ? traceError.message : String(traceError), secrets)}`)
    }
    log(`Web E2E sanitized trace: ${traceReader.summary(0)}`)
    throw mainError
  } finally {
    process.off('SIGINT', onStopSignal)
    process.off('SIGTERM', onStopSignal)
    const secrets = currentSecrets()
    const cleanupErrors = []
    if (activeSession) await activeSession.context.close().catch(e => cleanupErrors.push(sanitizeDiagnosticError(e, secrets)))
    if (browser) await browser.close().catch(e => cleanupErrors.push(sanitizeDiagnosticError(e, secrets)))
    if (server) await server.stop().catch(e => cleanupErrors.push(sanitizeDiagnosticError(e, secrets)))
    try {
      rmSync(scratch, { recursive: true, force: true, maxRetries: 3 })
    } catch (error) {
      console.warn(`Web cleanup skipped: ${sanitizeDiagnosticText(error.message, secrets)}`)
    }
    if (!mainError && cleanupErrors.length === 1) throw cleanupErrors[0]
    if (!mainError && cleanupErrors.length > 1) throw new AggregateError(cleanupErrors, 'Web E2E cleanup failed')
  }
}
