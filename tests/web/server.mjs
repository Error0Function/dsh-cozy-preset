import { spawn } from 'node:child_process'
import { killTree, sanitizeDiagnosticText } from '../../scripts/commands.mjs'
import { waitForCondition } from './wait.mjs'

export async function startWebServer({
  bin,
  patchFile,
  workspaceDir,
  env = process.env,
  command = process.execPath,
  args = [bin, '--profile', 'web', '--patch', patchFile, '--no-open', '--port', '0'],
  startupTimeoutMs = 30_000,
  stopTimeoutMs = 5_000,
  graceMs = 2_000,
  signal,
  killChild,
} = {}) {
  if (signal?.aborted) {
    throw signal.reason instanceof Error ? signal.reason : new Error('Aborted before starting DSH Web server')
  }

  // Keep detached: false so killing the runner's Unix process group terminates the server too.
  const child = spawn(command, args, {
    cwd: workspaceDir,
    env,
    detached: false,
    stdio: ['ignore', 'pipe', 'pipe'],
  })

  const sanitizedLines = []
  const exitListeners = new Set()
  let exited = false
  let exitInfo
  let entryUrl
  let stopPromise

  const notifyExit = () => {
    for (const listener of [...exitListeners]) {
      listener(exitInfo)
    }
  }

  const exitPromise = new Promise((resolveExit, rejectExit) => {
    child.once('error', (error) => {
      exited = true
      exitInfo = { error }
      notifyExit()
      rejectExit(error)
    })
    child.once('exit', (code, sig) => {
      exited = true
      exitInfo = { code, signal: sig }
      notifyExit()
      resolveExit(exitInfo)
    })
  })
  // Prevent unhandled rejection when exitPromise rejects before stop() or startup awaits it.
  exitPromise.catch(() => undefined)

  for (const stream of [child.stdout, child.stderr]) {
    if (!stream) continue
    let pending = ''
    stream.setEncoding('utf8')
    stream.on('data', (chunk) => {
      const batch = (pending + chunk).split(/\r?\n/)
      pending = batch.pop() ?? ''
      for (const line of batch) {
        if (!entryUrl) {
          const match = line.match(/https?:\/\/(?:127\.0\.0\.1|localhost):\d+\S*/)
          if (match) entryUrl = match[0]
        }
        sanitizedLines.push(sanitizeDiagnosticText(line, entryUrl ? [entryUrl] : []))
        if (sanitizedLines.length > 80) sanitizedLines.shift()
      }
    })
    stream.on('end', () => {
      if (!pending) return
      if (!entryUrl) {
        const match = pending.match(/https?:\/\/(?:127\.0\.0\.1|localhost):\d+\S*/)
        if (match) entryUrl = match[0]
      }
      sanitizedLines.push(sanitizeDiagnosticText(pending, entryUrl ? [entryUrl] : []))
      if (sanitizedLines.length > 80) sanitizedLines.shift()
    })
  }

  const currentSecrets = () => {
    if (!entryUrl) return []
    const items = [entryUrl]
    try {
      const parsed = new URL(entryUrl)
      for (const [key, value] of parsed.searchParams.entries()) {
        if (/token|secret|auth|session|key|code/i.test(key) && value.length >= 4) {
          items.push(value)
        }
      }
    } catch {
      // Ignore malformed entry URL.
    }
    return items
  }

  const exitDetail = () => {
    if (!exited) return 'running'
    const secrets = currentSecrets()
    const base = exitInfo?.error
      ? sanitizeDiagnosticText(exitInfo.error.message, secrets)
      : `exit=${exitInfo?.code ?? exitInfo?.signal ?? 'unknown'}`
    const tail = sanitizedLines.slice(-20).join('\n')
    return tail ? `${base}\n${tail}` : base
  }

  const sendKill = (sig) => {
    if (exited) return
    if (killChild) {
      killChild(child, sig)
      return
    }
    if (process.platform === 'win32') {
      killTree(child)
      return
    }
    if (sig === 'SIGKILL') killTree(child)
    else {
      try { child.kill(sig) } catch { /* Ignore already exited process. */ }
    }
  }

  const destroyStreams = () => {
    child.stdout?.destroy()
    child.stderr?.destroy()
  }

  const stop = ({ timeoutMs = stopTimeoutMs } = {}) => {
    if (stopPromise) return stopPromise
    stopPromise = (async () => {
      if (exited) {
        destroyStreams()
        return exitInfo
      }
      sendKill(process.platform === 'win32' ? 'SIGKILL' : 'SIGTERM')
      let graceTimer
      let stopTimer
      try {
        if (!exited && process.platform !== 'win32' && graceMs < timeoutMs) {
          graceTimer = setTimeout(() => {
            sendKill('SIGKILL')
          }, graceMs)
        }
        await Promise.race([
          exitPromise,
          new Promise((_, rejectTimeout) => {
            stopTimer = setTimeout(() => {
              rejectTimeout(new Error(`Timed out waiting for DSH Web server (pid=${child.pid ?? 'unknown'}) to exit after ${timeoutMs}ms`))
            }, timeoutMs)
          }),
        ])
        destroyStreams()
        return exitInfo
      } catch (error) {
        if (!exited && !killChild) {
          sendKill('SIGKILL')
        }
        destroyStreams()
        throw error
      } finally {
        clearTimeout(graceTimer)
        clearTimeout(stopTimer)
      }
    })()
    return stopPromise
  }

  try {
    await waitForCondition(() => {
      if (entryUrl) return entryUrl
      if (exited) {
        throw new Error(`DSH Web exited before publishing an entry URL (${exitDetail()})`)
      }
      return undefined
    }, {
      description: 'DSH Web server URL',
      scenario: 'web-server:startup',
      timeoutMs: startupTimeoutMs,
      intervalMs: 100,
      signal,
      server: {
        get exited() { return false },
        get secrets() { return currentSecrets() },
        onExit(listener) {
          if (exited) {
            listener(exitInfo)
            return () => {}
          }
          exitListeners.add(listener)
          return () => exitListeners.delete(listener)
        },
      },
    })
  } catch (error) {
    await stop({ timeoutMs: stopTimeoutMs }).catch(() => undefined)
    throw error
  }

  return {
    entryUrl,
    origin: new URL(entryUrl).origin,
    pid: child.pid,
    detached: false,
    get exited() { return exited },
    get secrets() { return currentSecrets() },
    exitDetail,
    onExit(listener) {
      if (exited) {
        listener(exitInfo)
        return () => {}
      }
      exitListeners.add(listener)
      return () => exitListeners.delete(listener)
    },
    stop,
  }
}
