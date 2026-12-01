import type { Context } from '@deepseek-ai/cordis'
import type { Agent } from '@deepseek-ai/dsh-agent'
import { defineDomain, domainTable } from '@deepseek-ai/dsh-storage-domain'
import { foldSubagentDescriptor } from '@deepseek-ai/dsh-subagent'
import { z } from 'zod'

type SessionId = Agent['id']
const record = z.object({ version: z.literal(1), text: z.string() })
export const notesDomain = defineDomain({
  name: 'error0function_cozy_preset_notes',
  version: 1,
  tables: { notes: domainTable<SessionId, z.infer<typeof record>>(record) },
})

declare module '@deepseek-ai/cordis' {
  interface Events {
    /** @mode emit @param sessionId Session that left the Host's live store. */
    'api-session/removed'(sessionId: SessionId): void
  }
}

/** Shared notes access for the live Cozy preset revisions. */
export interface NotesStore {
  /** @param id Session whose committed notes to read. @returns The committed text, or empty text. */
  read(id: SessionId): string
  /** @param id Session to change. @param transform Synchronous edit of committed text. @returns The newly committed text. */
  change(id: SessionId, transform: (text: string) => string): Promise<string>
}

/** Open one Host-owned domain, copy fresh fork notes, and collect orphaned records. */
export async function openNotesStore(ctx: Context, owns: (agent: Agent) => boolean) {
  const domain = await ctx.storageDomain.open(notesDomain)
  const table = domain.table('notes')
  const operations = new Map<SessionId, Promise<unknown>>()
  const cleanup = new Set<SessionId>()
  let closed = false
  const ordered = <T>(id: SessionId, operation: () => Promise<T>): Promise<T> => {
    const previous = operations.get(id)
    const pending = previous === undefined ? operation() : previous.then(operation, operation)
    operations.set(id, pending)
    const finish = () => { if (operations.get(id) === pending) operations.delete(id) }
    void pending.then(finish, finish)
    return pending
  }
  const store: NotesStore = {
    read: id => table.get(id)?.text ?? '',
    change: (id, transform) => {
      if (closed) return Promise.reject(new Error('Cozy notes are not available'))
      return ordered(id, async () => {
        const text = transform(store.read(id))
        await table.put(id, { version: 1, text })
        return text
      })
    },
  }
  const removeIfMissing = (id: SessionId) => {
    if (closed || cleanup.has(id) || (!table.get(id) && !operations.has(id))) return
    const persistence = ctx.get('sessionPersistence')
    if (persistence === undefined) return
    cleanup.add(id)
    const check = ordered(id, async () => {
      if (ctx.sessions.get(id) !== undefined) return
      const persisted = await persistence.stat(id)
      if (persisted === undefined && ctx.sessions.get(id) === undefined) await table.delete(id)
    })
    void check.catch(error => ctx.logger.warn('Cozy: could not check removed session notes', error)).finally(() => cleanup.delete(id))
  }
  // Both notifications mean departure from the live store, not durable deletion.
  const removeApi = ctx.on('api-session/removed', removeIfMissing)
  const removeSession = ctx.on('session/disposed', session => removeIfMissing(session.id), { global: true })
  const copyFork = ctx.on('agent/created', async ({ agent, source, signal }) => {
    const { id, header } = agent.session
    if (source !== 'startup' || header.origin !== 'subagent' || header.parentSession === undefined || !owns(agent)) return
    const parent = ctx.agents.get(header.parentSession)
    if (parent === undefined || !owns(parent)) return
    if (foldSubagentDescriptor(agent.session.ownEvents())?.provider !== 'fork') return
    // Fresh child setup has appended its own descriptor; this awaited event gates its first turn.
    const text = store.read(header.parentSession)
    signal?.throwIfAborted()
    if (text !== '') await store.change(id, () => text)
  }, { global: true })
  const close = async () => {
    closed = true
    copyFork()
    removeSession()
    removeApi()
    await Promise.allSettled(operations.values())
    await domain.close()
  }
  try {
    const persistence = ctx.get('sessionPersistence')
    const keys = [...table.keys()]
    if (persistence !== undefined && keys.length > 0) {
      const persisted: readonly { header: { id: SessionId } }[] = await persistence.list()
      const existing = new Set([...persisted.map(s => s.header.id), ...ctx.sessions.list().map(s => s.id)])
      await table.deleteMany(keys.filter(id => !existing.has(id)))
    }
  } catch (error) {
    await close()
    throw error
  }
  return { store, close }
}
