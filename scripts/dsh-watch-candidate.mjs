import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, writeFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { parseArgs } from 'node:util'
import { dshCliDir, log, read, run } from './commands.mjs'

async function addCheck(group, name, check) {
  log(`Check: ${name}`)
  try {
    await check()
    group.push({ name, status: 'Passed', detail: '' })
    return true
  } catch (error) {
    log(`Check failed: ${name}: ${error.message}`)
    group.push({ name, status: 'Failed', detail: error.message })
    return false
  }
}

// Copies the official PTC patch to target. It comes from the DSH CLI that node scripts/ci.mjs fetch installed;
// when that copy is missing, the patch is taken from the published @deepseek-ai/dsh-web-app tarball.
async function copyPtcPatch(version, workDir, target, options) {
  const cli = join(dshCliDir(version), 'node_modules', '@deepseek-ai', 'dsh')
  if (existsSync(cli)) {
    const installed = join(dirname(realpathSync(cli)), 'dsh-web-app')
    const patch = join(installed, 'presets', 'ptc.patch.yml')
    const manifest = join(installed, 'package.json')
    if (existsSync(patch) && existsSync(manifest) && JSON.parse(readFileSync(manifest, 'utf8')).version === version) {
      copyFileSync(patch, target)
      return log(`Read the PTC patch from the installed DSH CLI: ${patch}`)
    }
  }
  log('The installed DSH CLI has no matching PTC patch; downloading @deepseek-ai/dsh-web-app')
  const url = await read('find the dsh-web-app tarball', 'pnpm', ['view', `@deepseek-ai/dsh-web-app@${version}`, 'dist.tarball'], options)
  if (!/^https:\/\//.test(url)) throw new Error(`Unexpected tarball address: ${url}`)
  const response = await fetch(url, { signal: AbortSignal.timeout(120_000) })
  if (!response.ok) throw new Error(`Download ${url}: HTTP ${response.status}`)
  const tgz = join(workDir, 'dsh-web-app.tgz')
  writeFileSync(tgz, Buffer.from(await response.arrayBuffer()))
  await run('extract the PTC patch', 'tar', ['-xf', tgz, '-C', workDir, 'package/presets/ptc.patch.yml'], options)
  copyFileSync(join(workDir, 'package', 'presets', 'ptc.patch.yml'), target)
}

// The watch reads this devDependency version from the tagged package.json as the DSH baseline.
export const baselinePackage = '@deepseek-ai/dsh-agent'

export async function checkCandidate({ scratch, commit, version }) {
  const behavior = []
  const drift = []

  const candidate = mkdtempSync(join(scratch, 'version-'))
  const sourcePath = join(candidate, 'src')
  mkdirSync(sourcePath)
  const ptcPatch = join(candidate, 'ptc.patch.yml')
  const env = {
    ...process.env,
    DSH_HOME: join(candidate, 'home'),
    DSH_TELEMETRY_DISABLED: '1',
    COZY_WATCH_PTC_PATCH: ptcPatch,
  }
  const archive = join(candidate, 'dsh-cozy-preset.tgz')
  const options = { cwd: sourcePath, env }
  const installed = await addCheck(behavior, 'Prepare source and install dependencies', async () => {
    const sourceTar = join(candidate, 'source.tar')
    await run('export the source', 'git', ['archive', '--format=tar', `--output=${sourceTar}`, commit], { env })
    await run('unpack the source', 'tar', ['-xf', sourceTar, '-C', sourcePath], { env })
    const manifestPath = join(sourcePath, 'package.json')
    const manifest = JSON.parse(readFileSync(manifestPath, 'utf8'))
    for (const key of Object.keys(manifest.devDependencies)) {
      if (key.startsWith('@deepseek-ai/dsh-')) manifest.devDependencies[key] = version
    }
    writeFileSync(manifestPath, JSON.stringify(manifest, null, 2) + '\n')
    await run('install dependencies', 'pnpm', ['install', '--no-frozen-lockfile', '--config.virtual-store-dir-max-length=48'], options)
  })
  if (installed) {
    await addCheck(behavior, 'Type check and build', () => run('type check and build', 'pnpm', ['typecheck'], { ...options, capture: true }))
    await addCheck(behavior, 'Behavior tests', () => run('behavior tests', 'pnpm', ['test:behavior'], { ...options, capture: true }))
    const packed = await addCheck(behavior, 'Pack', () => run('pack', 'pnpm', ['pack', '--out', archive], options))
    if (packed) {
      await addCheck(behavior, 'Official DSH native probe', () =>
        run('native probe', process.execPath, ['scripts/ci.mjs', 'probe', archive, '--version', version], { ...options, capture: true }))
    } else {
      behavior.push({ name: 'Official DSH native probe', status: 'Not run', detail: 'Packing failed' })
    }
    const patched = await addCheck(drift, 'Read the official PTC patch', () => copyPtcPatch(version, candidate, ptcPatch, options))
    if (patched) {
      const { lines, code } = await run('drift tests', 'pnpm', ['test:drift'], { ...options, capture: true, echo: false, allowFailure: true })
      let testFailures = 0
      for (const line of lines) {
        const match = /^(ok|not ok) [0-9]+ - (.+)$/i.exec(line)
        if (!match) continue
        const passed = match[1].toLowerCase() === 'ok'
        drift.push({ name: match[2], status: passed ? 'Passed' : 'Failed', detail: '' })
        if (!passed) testFailures++
        log(`${passed ? 'ok' : 'not ok'} - ${match[2]}`)
      }
      if (drift.length === 1 || (code !== 0 && testFailures === 0)) {
        drift.push({
          name: 'Run drift tests', status: 'Failed',
          detail: `Tests did not report the expected results (exit code ${code})`,
        })
      }
    } else {
      drift.push({ name: 'Upstream drift tests', status: 'Not run', detail: 'The PTC patch is unavailable' })
    }
  } else {
    behavior.push({ name: 'Remaining behavior checks', status: 'Not run', detail: 'Source preparation or dependency install failed' })
    drift.push({ name: 'Upstream drift tests', status: 'Not run', detail: 'Dependency install failed' })
  }
  return {
    groups: [{ title: 'Behavior tests', checks: behavior }, { title: 'Drift checks', checks: drift }],
    passed: [...behavior, ...drift].every(({ status }) => status === 'Passed'),
  }
}

if (import.meta.main) {
  const names = ['scratch', 'commit', 'version']
  const { values } = parseArgs({ options: Object.fromEntries(names.map((name) => [name, { type: 'string' }])) })
  if (names.some((name) => !values[name])) {
    throw new Error('Usage: node scripts/dsh-watch-candidate.mjs --scratch <dir> --commit <sha> --version <DSH version>')
  }
  values.scratch = resolve(values.scratch)
  console.log(JSON.stringify(await checkCandidate(values)))
}
