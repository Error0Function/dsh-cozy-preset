import { existsSync, mkdirSync, readFileSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { parseArgs } from 'node:util'
import { dshVersionFromManifest, fetchDsh, log, run, sanitizeDiagnosticError, scratchDir } from './commands.mjs'

const root = fileURLToPath(new URL('..', import.meta.url))
const manifest = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8'))

export async function installPlaywrightBrowser() {
  const playwrightCli = join(root, 'node_modules', 'playwright', 'cli.js')
  if (!existsSync(playwrightCli)) {
    throw new Error('Playwright is not installed in node_modules; run pnpm install first')
  }
  await run('install Playwright Chromium browser', process.execPath, [playwrightCli, 'install', 'chromium'], { cwd: root })
}

export async function runWebSuite({ tgz, version = process.env.CI_DSH_VERSION ?? dshVersionFromManifest(manifest), installBrowser = false } = {}) {
  const started = Date.now()
  if (installBrowser) {
    await installPlaywrightBrowser()
  }
  const fetchStart = Date.now()
  const bin = await fetchDsh(version)
  const fetchMs = Date.now() - fetchStart

  let tempPackDir
  let archivePath = tgz
  try {
    if (!archivePath) {
      tempPackDir = scratchDir('dsh-web-pack-')
      const outDir = join(tempPackDir, 'candidate')
      mkdirSync(outDir, { recursive: true })
      archivePath = join(outDir, `${manifest.name.replace(/^@/, '').replace('/', '-')}.tgz`)
      await run('pack temporary archive for Web E2E', 'pnpm', ['pack', '--out', archivePath], { cwd: root })
    }
    const { runWebE2E } = await import('../tests/web/run.mjs')
    const result = await runWebE2E({ bin, tgz: archivePath, version })
    result.timings = { ...(result.timings ?? {}), fetchDshMs: fetchMs, suiteTotalMs: Date.now() - started }
    log(`Web E2E passed in ${(result.timings.suiteTotalMs / 1000).toFixed(1)}s: ${JSON.stringify(result.timings)}`)
    return result
  } finally {
    if (tempPackDir) {
      try { rmSync(tempPackDir, { recursive: true, force: true, maxRetries: 3 }) } catch (error) { console.warn(`Cleanup skipped: ${error.message}`) }
    }
  }
}

export function parseWebCliArgs(argv = process.argv.slice(2)) {
  const cliArgs = argv[0] === '--' ? argv.slice(1) : argv
  const { values } = parseArgs({
    args: cliArgs,
    options: {
      tgz: { type: 'string' },
      version: { type: 'string' },
      'install-browser': { type: 'boolean', default: false },
    },
  })
  return {
    tgz: values.tgz,
    version: values.version,
    installBrowser: values['install-browser'],
  }
}

if (import.meta.main) {
  try {
    const values = parseWebCliArgs(process.argv.slice(2))
    if (values.installBrowser && !values.tgz && !values.version) {
      await installPlaywrightBrowser()
    } else {
      const result = await runWebSuite({
        tgz: values.tgz,
        version: values.version,
        installBrowser: values.installBrowser,
      })
      console.log(JSON.stringify({ ok: true, ...result }))
    }
  } catch (error) {
    const clean = sanitizeDiagnosticError(error)
    console.error(clean.stack || clean.message)
    process.exitCode = 1
  }
}
