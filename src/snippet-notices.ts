import type { DelegationTool } from './prompt.ts'
import type { SnippetNotice } from './presets-contract.ts'
import type { CozyMode } from './preset.ts'

/** One bounded journal of snippet failures for the running Host. */
export function createSnippetNotices(hostId: string) {
  const notices = new Map<string, SnippetNotice>()
  let updated = Promise.withResolvers<void>()
  return {
    report(mode: CozyMode, tool: DelegationTool) {
      const id = `${hostId}:${mode}:${tool}`
      if (notices.has(id)) return
      notices.set(id, { id, mode, tool })
      updated.resolve()
      updated = Promise.withResolvers<void>()
    },
    async *watch(signal: AbortSignal): AsyncGenerator<SnippetNotice> {
      const cancel = Promise.withResolvers<void>()
      const abort = () => cancel.resolve()
      signal.addEventListener('abort', abort, { once: true })
      let sent = 0
      try {
        while (!signal.aborted) {
          const next = updated.promise
          const batch = [...notices.values()].slice(sent)
          for (const notice of batch) {
            if (signal.aborted) return
            sent++
            yield notice
          }
          await Promise.race([next, cancel.promise])
        }
      } finally {
        signal.removeEventListener('abort', abort)
      }
    },
  }
}
