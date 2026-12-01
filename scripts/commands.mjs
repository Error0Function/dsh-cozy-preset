import { spawn, spawnSync } from 'node:child_process'
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { delimiter, join, resolve } from 'node:path'

function commandOptions(command, args, env) {
  if (process.platform !== 'win32' || !['npm', 'pnpm'].includes(command)) {
    return { file: command, args, options: { env } }
  }

  const path = Object.entries(env).find(([key]) => key.toLowerCase() === 'path')?.[1] ?? ''
  const file = path.split(delimiter).filter(Boolean).flatMap((dir) =>
    ['.exe', '.cmd', '.bat'].map((extension) => resolve(dir.replace(/^"|"$/g, ''), command + extension)),
  ).find(existsSync)
  if (!file) throw new Error(`${command} was not found on PATH`)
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
const deadline = Date.now() + stepBudgetMs

const clock = () => new Date().toISOString().slice(11, 19)
const seconds = (ms) => `${(ms / 1000).toFixed(1)}s`

// Prefixes progress lines with a UTC time so a silent command can be located in the job log.
export function log(message) {
  console.log(`[ci ${clock()}] ${message}`)
}

function killTree(child) {
  if (child.exitCode !== null || child.signalCode !== null) return
  if (process.platform === 'win32') {
    spawnSync('taskkill', ['/PID', String(child.pid), '/T', '/F'], { stdio: 'inherit' })
  } else {
    try { process.kill(-child.pid, 'SIGKILL') } catch { child.kill('SIGKILL') }
  }
}

// Lines that usually name the cause of a failed pnpm, npm, TypeScript, or node:test command.
const reasonPattern = /(^not ok |ERR_PNPM|npm error|error TS\d+|Error:)/i

// Runs one named command under the watchdog and logs its start, end, and elapsed time. A heartbeat line every
// minute shows that a silent command is still running. The limit is timeoutMs or the rest of the step budget,
// whichever is shorter; on expiry the whole process tree ends.
// capture collects stdout and stderr lines (echo prints them as they arrive); allowFailure returns a non-zero
// exit code instead of throwing. A timeout always throws.
export function run(name, command, args, {
  cwd, env = process.env, timeoutMs = Infinity, heartbeatMs = 60_000, capture = false, echo = true, allowFailure = false,
} = {}) {
  const limit = Math.min(timeoutMs, deadline - Date.now())
  if (limit <= 0) return Promise.reject(new Error(`${name} not started: the step budget of ${seconds(stepBudgetMs)} is spent`))
  const invocation = commandOptions(command, args, env)
  log(`Start ${name}: ${command} ${args.join(' ')} (limit ${seconds(limit)})`)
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
      log(`${code === 0 ? 'Done' : 'Failed'} ${name}: exit ${code} in ${elapsed}`)
      if (code === 0 || allowFailure) return resolve({ code, stdout, lines })
      const reason = lines.filter((line) => reasonPattern.test(line)).slice(0, 4).join(' / ')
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
export const dshCliDir = (version) => join(resolve(process.env.RUNNER_TEMP || tmpdir()), `dsh-cli-${version}`)

function cliEntry(version) {
  const cli = join(dshCliDir(version), 'node_modules', '@deepseek-ai', 'dsh')
  if (!existsSync(join(cli, 'package.json'))) return undefined
  const { bin, version: installed } = JSON.parse(readFileSync(join(cli, 'package.json'), 'utf8'))
  return installed === version ? join(cli, typeof bin === 'string' ? bin : bin.dsh) : undefined
}

// Installs the DSH CLI unless that version is already there, and returns its entry script. The CLI has several
// hundred packages, and pnpm installs them several times faster than npm on hosted Windows runners. In Actions
// the store sits in RUNNER_TEMP, on the same drive as the CLI, so pnpm can link instead of copy. A cold install
// can still take over a minute, so workflows fetch in a separate step.
export async function fetchDsh(version) {
  if (!/^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?(?:\+[0-9A-Za-z.-]+)?$/.test(version)) throw new Error(`Expected an exact DSH version: ${version}`)
  const ready = cliEntry(version)
  if (ready) return log(`DSH ${version} is already installed in ${dshCliDir(version)}`), ready
  const dir = dshCliDir(version)
  rmSync(dir, { recursive: true, force: true, maxRetries: 3 })
  mkdirSync(dir, { recursive: true })
  writeFileSync(join(dir, 'package.json'), '{ "private": true }\n')
  const args = ['add', `@deepseek-ai/dsh@${version}`, '--ignore-scripts', '--config.virtual-store-dir-max-length=48']
  if (process.env.GITHUB_ACTIONS && process.env.RUNNER_TEMP) args.push('--store-dir', join(process.env.RUNNER_TEMP, 'pnpm-store'))
  await run(`fetch DSH ${version}`, 'pnpm', args, { cwd: dir })
  const entry = cliEntry(version)
  if (!entry) throw new Error(`pnpm did not install @deepseek-ai/dsh@${version} in ${dir}`)
  return entry
}
