import type { Context } from '@deepseek-ai/cordis'
import type { Agent } from '@deepseek-ai/dsh-agent'
import { defineDomain, domainTable } from '@deepseek-ai/dsh-storage-domain'
import { z } from 'zod'

type SessionId = Agent['id']
const record = z.object({ version: z.literal(1), enabled: z.boolean() })
export const creatorDomain = defineDomain({
  name: 'error0function_cozy_preset_creator', version: 1,
  tables: { state: domainTable<SessionId, z.infer<typeof record>>(record) },
})

/** Store staged creator state independently of other Cozy data. */
export async function openCreatorStore(ctx: Context) {
  const domain = await ctx.storageDomain.open(creatorDomain)
  const table = domain.table('state')
  const pending = new Map<SessionId, Promise<unknown>>()
  const cleanup = new Set<SessionId>()
  let closed = false
  const ordered = <T>(id: SessionId, operation: () => Promise<T>): Promise<T> => {
    const previous = pending.get(id)
    const result = previous === undefined ? operation() : previous.then(operation, operation)
    pending.set(id, result)
    const finish = () => { if (pending.get(id) === result) pending.delete(id) }
    void result.then(finish, finish)
    return result
  }
  const read = (id: SessionId) => table.get(id)?.enabled ?? false
  const update = (id: SessionId, next: (before: boolean) => boolean, signal?: AbortSignal) => {
    if (closed) return Promise.reject(new Error('Cozy creator state is unavailable'))
    return ordered(id, async () => {
      signal?.throwIfAborted()
      const enabled = next(read(id))
      await table.put(id, { version: 1, enabled })
      return enabled
    })
  }
  const removeIfMissing = (id: SessionId) => {
    if (closed || cleanup.has(id) || (!table.get(id) && !pending.has(id))) return
    const persistence = ctx.get('sessionPersistence')
    if (!persistence) return
    cleanup.add(id)
    const check = ordered(id, async () => {
      if (ctx.sessions.get(id) !== undefined) return
      const persisted = await persistence.stat(id)
      if (persisted === undefined && ctx.sessions.get(id) === undefined) await table.delete(id)
    })
    void check.catch(error => ctx.logger.warn('Cozy: could not check removed creator state', error))
      .finally(() => cleanup.delete(id))
  }
  // Disposing a live session does not necessarily delete its persisted history.
  const removeApi = ctx.on('api-session/removed', removeIfMissing)
  const removeSession = ctx.on('session/disposed', session => removeIfMissing(session.id), { global: true })
  const close = async () => {
    closed = true
    removeSession()
    removeApi()
    await Promise.allSettled(pending.values())
    await domain.close()
  }
  try {
    const persistence = ctx.get('sessionPersistence')
    const keys = [...table.keys()]
    if (persistence && keys.length > 0) {
      const persisted: readonly { header: { id: SessionId } }[] = await persistence.list()
      const existing = new Set([...persisted.map(row => row.header.id), ...ctx.sessions.list().map(session => session.id)])
      await table.deleteMany(keys.filter(id => !existing.has(id)))
    }
  } catch (error) {
    await close()
    throw error
  }
  return { read, update, close }
}

export type CreatorStore = Awaited<ReturnType<typeof openCreatorStore>>
