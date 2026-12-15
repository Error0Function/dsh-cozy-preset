export const modes = {
  solo: { id: 'cozy-solo', name: 'Cozy Solo', order: 5 },
  lead: { id: 'cozy-lead', name: 'Cozy Lead', order: 6 },
} as const

export type CozyMode = keyof typeof modes
export type CozyPresetId = (typeof modes)[CozyMode]['id']

/** Normalize one configured mode display name, falling back to its default when blank. */
export function normalizeModeDisplayName(mode: CozyMode, value: unknown): string {
  const trimmed = typeof value === 'string' ? value.trim() : ''
  return trimmed || modes[mode].name
}

/** Resolve both mode display names and reject identical values back to defaults when warned. */
export function resolveModeDisplayNames(
  soloRaw: unknown,
  leadRaw: unknown,
  warn?: (message: string) => void,
): Record<CozyMode, string> {
  const solo = normalizeModeDisplayName('solo', soloRaw)
  const lead = normalizeModeDisplayName('lead', leadRaw)
  if (solo !== lead) return { solo, lead }
  warn?.(`Cozy: soloDisplayName and leadDisplayName cannot both be ${JSON.stringify(solo)}; using the default display names.`)
  return { solo: modes.solo.name, lead: modes.lead.name }
}
