import type { SettingsPathOpView } from '@deepseek-ai/dsh-api-remotes/client'
import type { ConfigFormSnapshot } from '@deepseek-ai/dsh-client-ui-settings/client'
import { modes, normalizeModeDisplayName, resolveModeDisplayNames, type CozyMode } from '../mode-names.ts'

export type ModelChoice = { provider: string; model: string; reasoningEffort?: string }
export interface SettingsValue {
  soloDisplayName?: string
  leadDisplayName?: string
  soloPromptPreset: string
  leadPromptPreset: string
  subagentModel: ModelChoice | null
  webSearch?: boolean
  webFetch?: boolean
  speakUp?: boolean
  speakUpSteps: number
  notesWordLimit: number
}
export const modeDefaults = { soloPromptPreset: 'cozy-solo-default', leadPromptPreset: 'cozy-lead-default' } as const
export const modeFields = ['soloPromptPreset', 'leadPromptPreset'] as const
export type ModeField = typeof modeFields[number]
export const modeLabels = { soloPromptPreset: 'solo', leadPromptPreset: 'lead' } as const
export const modeDisplayNameDefaults = { soloDisplayName: modes.solo.name, leadDisplayName: modes.lead.name } as const
export const modeDisplayNameFields = ['soloDisplayName', 'leadDisplayName'] as const
export type ModeDisplayNameField = typeof modeDisplayNameFields[number]
export function effectiveModeDisplayNames(value: Partial<SettingsValue> | undefined): Record<CozyMode, string> {
  return resolveModeDisplayNames(value?.soloDisplayName, value?.leadDisplayName)
}
export function hasDuplicateModeDisplayNames(soloRaw: unknown, leadRaw: unknown): boolean {
  return normalizeModeDisplayName('solo', soloRaw) === normalizeModeDisplayName('lead', leadRaw)
}
export const referencedBy = (value: SettingsValue | undefined, id: string) => modeFields.filter(field => value?.[field] === id)
export type Mutate = (operations: readonly SettingsPathOpView[], revision: number | undefined) => Promise<boolean>

/** Reset references first; never delete after a refused or unconfirmed config write. */
export async function removeCopy(
  id: string, confirmedModes: readonly ModeField[], current: ConfigFormSnapshot<SettingsValue>, mutate: Mutate,
  remove: (id: string) => Promise<{ ok: false } | { ok: true; value: boolean }>,
): Promise<void> {
  if (current.status !== 'ready' || current.value === undefined) throw new Error('Cozy settings unavailable')
  const modes = referencedBy(current.value, id)
  if (modes.some(mode => !confirmedModes.includes(mode))) throw new Error('Cozy prompt preset references changed')
  if (modes.length && (!current.writable || !await mutate(modes.map(field => ({
    op: 'set', path: [field], value: modeDefaults[field],
  })), current.revision))) throw new Error('Cozy mode selection reset was refused')
  const result = await remove(id)
  if (!result.ok || !result.value) throw new Error('Cozy prompt preset deletion failed')
}
