import { spawn, spawnSync } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { tmpdir } from 'node:os'
import { delimiter, join, relative, resolve } from 'node:path'
import { pathToFileURL } from 'node:url'
import { readTargetDshVersion } from './dsh-versions.mjs'

function commandOptions(command, args, env) {
  if (process.platform !== 'win32' || !['npm', 'pnpm'].includes(command)) {
    return { file: command, args, options: { env } }
  }

  const path = Object.entries(env).find(([key]) => key.toLowerCase() === 'path')?.[1] ?? ''
  const file = path.split(delimiter).filter(Boolean).flatMap((dir) =>
    ['.exe', '.cmd', '.bat'].map((extension) => resolve(dir.replace(/^"|"$/g, ''), command + extension)),
  ).find(existsSync)
  if (!file) throw Object.assign(new Error(`${command} was not found on PATH`), { code: 'ENOENT' })
  if (file.toLowerCase().endsWith('.exe')) return { file, args, options: { env } }

  // Windows package-manager shims are batch files. Expand the quoted arguments
  // once in cmd.exe with delayed expansion disabled, without shell parsing on Unix.
  const shimEnv = { ...env, PLUGIN_COMMAND_FILE: file }
  const quoted = args.map((arg, index) => {
    if (/["\r\n\0]/.test(arg)) throw new Error(`Unsupported Windows argument to ${command}`)
    const key = `PLUGIN_COMMAND_ARG_${index}`
    // Double a trailing backslash so the child reads the closing quote correctly.
    shimEnv[key] = arg.replace(/\\+$/, (suffix) => suffix + suffix)
    return `"%${key}%"`
  })
  return {
    file: env.ComSpec || env.COMSPEC || 'cmd.exe',
    args: ['/d', '/s', '/v:off', '/c', `""%PLUGIN_COMMAND_FILE%" ${quoted.join(' ')}"`],
    options: { env: shimEnv, windowsVerbatimArguments: true },
  }
}

// The workflow gives every step five minutes. A script stops its own commands 30 seconds earlier, so the
// watchdog can end the process tree and print why before Actions cancels the step without output.
export const stepBudgetMs = 270_000
const processDeadline = Date.now() + stepBudgetMs

const clock = () => new Date().toISOString().slice(11, 19)
const seconds = (ms) => `${(ms / 1000).toFixed(1)}s`

// Prefixes progress lines with a UTC time so a silent command can be located in the job log.
export function log(message) {
  console.log(`[ci ${clock()}] ${message}`)
}

export function killTree(child) {
  if (child.exitCode !== null || child.signalCode !== null) return
  if (process.platform === 'win32') {
    spawnSync('taskkill', ['/PID', String(child.pid), '/T', '/F'], { stdio: 'inherit' })
  } else {
    try { process.kill(-child.pid, 'SIGKILL') } catch { child.kill('SIGKILL') }
  }
}

export function scratchDir(prefix) {
  return mkdtempSync(join(resolve(process.env.RUNNER_TEMP || tmpdir()), prefix))
}

export function dshVersionFromManifest(manifest) {
  try {
    return readTargetDshVersion(manifest)
  } catch {
    throw new Error('The @deepseek-ai/dsh* devDependencies must share one exact version; otherwise pass --version')
  }
}

export function sanitizeDiagnosticText(text, secrets = []) {
  let out = String(text ?? '')
  for (const raw of secrets) {
    if (typeof raw !== 'string' || raw.length < 4) continue
    try {
      const parsed = new URL(raw)
      if (parsed.search || parsed.hash) {
        const redactedUrl = `${parsed.origin}${parsed.pathname}${parsed.search ? '?<redacted>' : ''}${parsed.hash ? '#<redacted>' : ''}`
        out = out.split(raw).join(redactedUrl)
        if (parsed.search) out = out.split(parsed.search).join('?<redacted>')
        if (parsed.hash) out = out.split(parsed.hash).join('#<redacted>')
        continue
      }
    } catch {
      // Plain secret literal, redact below.
    }
    out = out.split(raw).join('<redacted>')
  }
  return out
    .replace(/([?&#](?:token|access_token|auth_token|session_token|session|secret|auth|code)=)[^&#\s"']+/gi, '$1<redacted>')
    .replace(/(authorization\s*:\s*)[^\r\n]+/gi, '$1<redacted>')
    .replace(/((?:set-)?cookie\s*:\s*)[^\r\n]+/gi, '$1<redacted>')
    .replace(/(x-[a-z0-9-]*(?:token|secret|auth|key|cookie|session)[a-z0-9-]*\s*:\s*)[^\r\n]+/gi, '$1<redacted>')
    .replace(/\b(Bearer|Basic)\s+[A-Za-z0-9._~+/=-]+/gi, '$1 <redacted>')
    .replace(/\b(?:sk-|ghp_|gho_|github_pat_)[A-Za-z0-9_-]{8,}/g, '<redacted>')
}

export function sanitizeDiagnosticError(error, secrets = []) {
  if (!(error instanceof Error)) {
    return new Error(sanitizeDiagnosticText(String(error), secrets))
  }
  const cleanMessage = sanitizeDiagnosticText(error.message, secrets)
  const cleanStack = error.stack ? sanitizeDiagnosticText(error.stack, secrets) : undefined
  const cleanCause = error.cause !== undefined ? sanitizeDiagnosticError(error.cause, secrets) : undefined
  const sanitized = new Error(cleanMessage, cleanCause === undefined ? undefined : { cause: cleanCause })
  sanitized.name = error.name
  if ('code' in error && error.code !== undefined) sanitized.code = error.code
  if (cleanStack) sanitized.stack = cleanStack
  return sanitized
}

async function resolveParseEntryYaml(bin) {
  const tryLoad = async (req) => {
    try {
      const resolved = req.resolve('@deepseek-ai/cordis-plugin-include')
      return (await import(pathToFileURL(resolved).href)).parseEntryYaml
    } catch {
      return undefined
    }
  }
  if (bin && existsSync(bin)) {
    const cliReq = createRequire(realpathSync(bin))
    const direct = await tryLoad(cliReq)
    if (direct) return direct
    try {
      const bootReq = createRequire(cliReq.resolve('@deepseek-ai/dsh-app-boot/package.json'))
      const fromBoot = await tryLoad(bootReq)
      if (fromBoot) return fromBoot
    } catch {
      // Fall through to local resolution.
    }
  }
  const local = await tryLoad(createRequire(import.meta.url))
  if (local) return local
  throw new Error('Could not resolve @deepseek-ai/cordis-plugin-include to parse --dump-config YAML')
}

function collectEnabledEntries(entries, out = []) {
  for (const entry of entries) {
    if (!entry || typeof entry !== 'object') continue
    if (entry.disabled === true) {
      out.push(entry)
      continue
    }
    out.push(entry)
    if (entry.name === '@deepseek-ai/cordis-plugin-group' && Array.isArray(entry.config)) {
      collectEnabledEntries(entry.config, out)
    }
  }
  return out
}

export async function assertCozyEnabledInConfigDump(yamlText, { bin, profile, expectedName = 'dsh-cozy-preset', parseEntries } = {}) {
  if (typeof yamlText !== 'string' || yamlText.trim().length === 0) {
    throw new Error(`Config dump for profile ${profile ?? 'unknown'} is empty`)
  }
  if (!/^# == /m.test(yamlText)) {
    throw new Error(`Config dump for profile ${profile ?? 'unknown'} is malformed (expected # == sections)`)
  }
  const parse = parseEntries ?? await resolveParseEntryYaml(bin)
  const parsed = parse(yamlText)
  if (!Array.isArray(parsed) || parsed.length === 0) {
    throw new Error(`Config dump for profile ${profile ?? 'unknown'} did not parse to a non-empty entry array`)
  }
  const flat = collectEnabledEntries(parsed)
  const matches = flat.filter(entry => entry.name === expectedName || entry.id === expectedName)
  if (matches.length === 0) {
    throw new Error(`Config dump for profile ${profile ?? 'unknown'} is missing ${expectedName}`)
  }
  const active = matches.find(entry => entry.disabled !== true && entry.name === expectedName)
  if (!active) {
    const disabled = matches.some(entry => entry.disabled === true)
    throw new Error(
      disabled
        ? `Config dump for profile ${profile ?? 'unknown'} exported ${expectedName} as disabled`
        : `Config dump for profile ${profile ?? 'unknown'} did not export a valid ${expectedName} entry`,
    )
  }
  return {
    profile: profile ?? null,
    entryId: active.id ?? null,
    entryName: active.name,
    disabled: false,
    entryCount: parsed.length,
    hasCozyLayerHeader: /^# == .*dsh-cozy-preset/m.test(yamlText),
  }
}

export function reportHome(home) {
  if (!existsSync(home)) return log(`DSH home ${home} was not created`)
  const files = []
  const walk = (dir, depth) => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const path = join(dir, entry.name)
      if (entry.isDirectory()) { if (depth < 6 && entry.name !== 'node_modules') walk(path, depth + 1) }
      else files.push({ path, size: statSync(path).size, time: statSync(path).mtimeMs })
    }
  }
  walk(home, 0)
  console.log('::group::DSH home after the failure')
  for (const file of files.slice(0, 200)) console.log(`${relative(home, file.path)} (${file.size} bytes)`)
  const logs = files.filter((file) => /\.log$/i.test(file.path)).sort((a, b) => b.time - a.time).slice(0, 5)
  for (const file of logs) {
    console.log(`--- last 40 lines of ${relative(home, file.path)}`)
    console.log(sanitizeDiagnosticText(readFileSync(file.path, 'utf8').split(/\r?\n/).slice(-40).join('\n')))
  }
  console.log('::endgroup::')
}

// Lines that usually name the cause of a failed pnpm, npm, TypeScript, or node:test command.
const reasonPattern = /(^not ok |ERR_PNPM|npm error|error TS\d+|Error:)/i

// Runs one named command under the watchdog and logs its start, end, and elapsed time. A heartbeat line every
// minute shows that a silent command is still running. The limit is timeoutMs or the rest of the step budget,
// whichever is shorter; on expiry the whole process tree ends.
// capture collects stdout and stderr lines (echo prints them as they arrive); allowFailure returns a non-zero
// exit code instead of throwing. A timeout always throws.
export function run(name, command, args, {
  cwd, env = process.env, timeoutMs = Infinity, heartbeatMs = 60_000, capture = false, echo = true, allowFailure = false, quiet = false, enforceProcessBudget = true,
} = {}) {
  const budgetRemaining = enforceProcessBudget ? processDeadline - Date.now() : stepBudgetMs
  const limit = Math.min(timeoutMs, budgetRemaining)
  if (limit <= 0) {
    return Promise.reject(new Error(`${name} not started: ${enforceProcessBudget ? `the step budget of ${seconds(stepBudgetMs)} is spent` : `invalid timeout limit ${limit}ms`}`))
  }
  const invocation = commandOptions(command, args, env)
  if (!quiet) log(`Start ${name}: ${command} ${args.join(' ')} (limit ${seconds(limit)})`)
  const started = Date.now()
  return new Promise((resolve, reject) => {
    // A separate process group on Unix lets the watchdog end grandchildren too; taskkill /T does this on Windows.
    const child = spawn(invocation.file, invocation.args, {
      ...invocation.options, cwd, detached: process.platform !== 'win32',
      stdio: capture ? ['ignore', 'pipe', 'pipe'] : 'inherit',
    })
    const lines = []
    let stdout = ''
    if (capture) {
      for (const [stream, isStdout] of [[child.stdout, true], [child.stderr, false]]) {
        let pending = ''
        stream.setEncoding('utf8')
        stream.on('data', (chunk) => {
          if (echo) process.stdout.write(chunk)
          if (isStdout) stdout += chunk
          const batch = (pending + chunk).split(/\r?\n/)
          pending = batch.pop()
          lines.push(...batch)
        })
        stream.on('end', () => { if (pending) lines.push(pending) })
      }
    }
    let timedOut = false
    const heartbeat = setInterval(() => log(`Still running ${name} after ${seconds(Date.now() - started)}`), heartbeatMs)
    const watchdog = setTimeout(() => {
      timedOut = true
      log(`${name} exceeded ${seconds(limit)}; ending its process tree`)
      killTree(child)
    }, limit)
    const stop = () => {
      log(`Received a stop signal; ending ${name}`)
      killTree(child)
    }
    process.once('SIGINT', stop)
    process.once('SIGTERM', stop)
    const settle = () => {
      clearInterval(heartbeat)
      clearTimeout(watchdog)
      process.off('SIGINT', stop)
      process.off('SIGTERM', stop)
    }
    child.once('error', (error) => { settle(); reject(error) })
    // close waits for the captured streams to end, so every line is collected.
    child.once('close', (exit, signal) => {
      settle()
      const elapsed = seconds(Date.now() - started)
      if (timedOut) return reject(new Error(`${name} timed out after ${elapsed}`))
      const code = exit ?? signal
      if (!quiet) log(`${code === 0 ? 'Done' : 'Failed'} ${name}: exit ${code} in ${elapsed}`)
      if (code === 0 || allowFailure) return resolve({ code, stdout, lines })
      const reason = sanitizeDiagnosticText(lines.filter((line) => reasonPattern.test(line)).slice(0, 4).join(' / '))
      reject(new Error(`${name} (exit ${code})${reason ? `: ${reason}` : ''}`))
    })
  })
}

// Runs a short query and returns its trimmed stdout without echoing it.
export async function read(name, command, args, options = {}) {
  return (await run(name, command, args, { ...options, capture: true, echo: false })).stdout.trim()
}

// The DSH CLI for one version lives in RUNNER_TEMP (emptied for every job) or the system temporary
// directory, so the fetch task and the probe in a later step share it.
export const dshCliDir = (version) => join(resolve(process.env.COZY_DSH_CACHE_DIR || process.env.RUNNER_TEMP || tmpdir()), `dsh-cli-${version}`)

function cliEntry(version) {
  const cli = join(dshCliDir(version), 'node_modules', '@deepseek-ai', 'dsh')
  if (!existsSync(join(cli, 'package.json'))) return undefined
  const { bin, version: installed } = JSON.parse(readFileSync(join(cli, 'package.json'), 'utf8'))
  return installed === version ? join(cli, typeof bin === 'string' ? bin : bin.dsh) : undefined
}

function isProcessAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false
  try {
    process.kill(pid, 0)
    return true
  } catch (error) {
    return error?.code === 'EPERM'
  }
}

async function withDirLock(lockDir, fn, lockTimeoutMs = stepBudgetMs) {
  mkdirSync(resolve(lockDir, '..'), { recursive: true })
  const lockDeadline = Date.now() + lockTimeoutMs
  const staleMs = stepBudgetMs + 60_000
  while (true) {
    try {
      mkdirSync(lockDir)
      writeFileSync(join(lockDir, 'owner.json'), JSON.stringify({ pid: process.pid, startedAt: Date.now() }))
      break
    } catch (error) {
      if (error?.code !== 'EEXIST') throw error
      if (Date.now() >= lockDeadline) {
        throw new Error(`Timed out waiting for DSH CLI install lock: ${lockDir}`)
      }
      try {
        const ownerFile = join(lockDir, 'owner.json')
        if (existsSync(ownerFile)) {
          const owner = JSON.parse(readFileSync(ownerFile, 'utf8'))
          const ageMs = Date.now() - Number(owner?.startedAt ?? 0)
          if (!isProcessAlive(owner?.pid) || ageMs > staleMs) {
            rmSync(lockDir, { recursive: true, force: true, maxRetries: 3 })
            continue
          }
        } else if (Date.now() - statSync(lockDir).mtimeMs > 10_000) {
          rmSync(lockDir, { recursive: true, force: true, maxRetries: 3 })
          continue
        }
      } catch {
        // Another contender may have just released or rotated the lock.
      }
      await new Promise((resolveWait) => setTimeout(resolveWait, 200))
    }
  }
  try {
    return await fn()
  } finally {
    rmSync(lockDir, { recursive: true, force: true, maxRetries: 3 })
  }
}

// Installs the DSH CLI unless that version is already there, and returns its entry script. The CLI has several
// hundred packages, and pnpm installs them several times faster than npm on hosted Windows runners. In Actions
// the store sits in RUNNER_TEMP, on the same drive as the CLI, so pnpm can link instead of copy. A cold install
// can still take over a minute, so workflows fetch in a separate step.
export async function fetchDsh(version) {
  if (!/^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?(?:\+[0-9A-Za-z.-]+)?$/.test(version)) throw new Error(`Expected an exact DSH version: ${version}`)
  const dir = dshCliDir(version)
  const ready = cliEntry(version)
  if (ready) return log(`DSH ${version} is already installed in ${dir}`), ready
  return withDirLock(`${dir}.lock`, async () => {
    const cached = cliEntry(version)
    if (cached) return log(`DSH ${version} is already installed in ${dir}`), cached
    const staging = `${dir}.staging-${process.pid}`
    rmSync(staging, { recursive: true, force: true, maxRetries: 3 })
    mkdirSync(staging, { recursive: true })
    try {
      writeFileSync(join(staging, 'package.json'), '{ "private": true }\n')
      const args = ['add', `@deepseek-ai/dsh@${version}`, '--ignore-scripts', '--config.virtual-store-dir-max-length=48']
      if (process.env.GITHUB_ACTIONS && process.env.RUNNER_TEMP) args.push('--store-dir', join(process.env.RUNNER_TEMP, 'pnpm-store'))
      await run(`fetch DSH ${version}`, 'pnpm', args, { cwd: staging })
      rmSync(dir, { recursive: true, force: true, maxRetries: 3 })
      renameSync(staging, dir)
    } finally {
      rmSync(staging, { recursive: true, force: true, maxRetries: 3 })
    }
    const entry = cliEntry(version)
    if (!entry) throw new Error(`pnpm did not install @deepseek-ai/dsh@${version} in ${dir}`)
    return entry
  })
}
