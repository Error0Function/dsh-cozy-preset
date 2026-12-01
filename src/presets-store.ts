import { randomUUID } from 'node:crypto'
import type { Context } from '@deepseek-ai/cordis'
import { defineDomain, domainTable } from '@deepseek-ai/dsh-storage-domain'
import type { z } from 'zod'
import type { CozySettings } from './index.ts'
import { builtinPromptPresets } from './prompt.ts'
import { copyId, presetInput, presetName, presetRecord, type PresetCopy, type PresetInput } from './presets-contract.ts'

export const presetDomain = defineDomain({
  name: 'error0function_cozy_preset_library', version: 1,
  tables: { copies: domainTable<string, z.infer<typeof presetRecord>>(presetRecord) },
})

async function openMigratedPresets(ctx: Context) {
  try { return await ctx.storageDomain.open(presetDomain) }
  catch (error) {
    if (!(error instanceof Error && 'code' in error && error.code === 'invalid-record')) throw error
  }

  // Only the startup rewrite accepts a missing section. The ordinary reader never does.
  const migrationRecord = presetRecord.extend({ sections: presetInput.shape.sections.partial({ speakUpPrompt: true }) })
  const domain = await ctx.storageDomain.open(defineDomain({
    ...presetDomain,
    tables: { copies: domainTable<string, z.infer<typeof migrationRecord>>(migrationRecord) },
  }))
  try {
    const records = domain.table('copies')
    const { speakUpPrompt } = builtinPromptPresets['cozy-solo-default']
    for (const [id, record] of records.entries()) {
      if (record.sections.speakUpPrompt === undefined) {
        await records.put(id, presetRecord.parse({ ...record, sections: { ...record.sections, speakUpPrompt } }))
      }
    }
  } finally {
    await domain.close()
  }
  return ctx.storageDomain.open(presetDomain)
}

/** Open the durable prompt library and expose only committed records to Cozy. */
export async function openPresets(ctx: Context, settings: CozySettings, selected: (id: string) => boolean) {
  const domain = await openMigratedPresets(ctx)
  const records = domain.table('copies')
  let detach: () => void
  try { detach = settings.setPromptPresetResolver(id => records.get(id)?.sections) }
  catch (error) { await domain.close(); throw error }
  return {
    async close() {
      try { await domain.close() } finally { detach() }
    },
    list(): PresetCopy[] {
      return [...records.entries()].map(([id, { name, sections }]) => ({ id, name, sections }))
    },
    async copy(source: string, name: string): Promise<PresetCopy> {
      const sections = Object.hasOwn(builtinPromptPresets, source)
        ? builtinPromptPresets[source as keyof typeof builtinPromptPresets] : records.get(source)?.sections
      if (sections === undefined) throw new Error('Cozy: prompt preset no longer exists')
      const value = { name: presetName.parse(name), sections: { ...sections } }
      const id = randomUUID()
      await records.put(id, { schemaVersion: 1, ...value })
      settings.refreshPromptPresets()
      return { id, ...value }
    },
    async save(id: string, input: PresetInput): Promise<PresetCopy> {
      const value = presetInput.parse(input)
      await records.update(copyId.parse(id), () => ({ schemaVersion: 1, ...value }))
      settings.refreshPromptPresets()
      return { id, ...value }
    },
    async remove(id: string): Promise<boolean> {
      if (selected(id)) throw new Error('Cozy: prompt preset is still selected')
      const removed = await records.delete(copyId.parse(id))
      if (removed) settings.refreshPromptPresets()
      return removed
    },
  }
}
