import { readFileSync } from 'node:fs'
import type { PresetDefinition } from '@deepseek-ai/dsh-agent-preset-registry'
import { adaptOfficialPtcRows, detectHostCapabilities, fallbackCozyPtcRows, readOfficialPtcPlugins } from './compatibility.ts'
import { modes, normalizeModeDisplayName, type CozyMode, type CozyPresetId } from './mode-names.ts'

export { modes, normalizeModeDisplayName, resolveModeDisplayNames, type CozyMode, type CozyPresetId } from './mode-names.ts'

/**
 * Derives Cozy's preset from the PTC baseline shipped with this DSH host.
 * @param revision - Names this registration so its policy row can use its scope.
 */
export function cozyPreset(
  mode: CozyMode,
  revision: string,
  description: string,
  warn: (message: string) => void,
  name: string = modes[mode].name,
): PresetDefinition {
  const capabilities = detectHostCapabilities(name => {
    try {
      import.meta.resolve(name)
      return true
    } catch (error) {
      if (error instanceof Error && 'code' in error && error.code === 'ERR_MODULE_NOT_FOUND') return false
      throw error
    }
  })
  const officialRows = readOfficialPtcPlugins(
    specifier => import.meta.resolve(specifier),
    url => readFileSync(new URL(url), 'utf8'),
    warn,
  )
  const plugins = officialRows && adaptOfficialPtcRows(officialRows, mode, revision, capabilities, warn)
    || fallbackCozyPtcRows(mode, revision, warn, capabilities)
  return {
    ...modes[mode],
    name: normalizeModeDisplayName(mode, name),
    description,
    plugins,
  }
}
