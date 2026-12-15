import { CORE_SCHEMA, Type, load } from 'js-yaml'
import type { PresetDefinition } from '@deepseek-ai/dsh-agent-preset-registry'
import { policyService, revisionService, revisionServiceLabel } from './revision.ts'
import type { CozyMode } from './preset.ts'

type Row = PresetDefinition['plugins'][number]
const replacedTopLevelRows = new Set(['persona', 'command-goal', 'tool-goal', 'planning'])
const replacedDelegationRows = new Set(['workflow-ptc', 'tool-workflow'])
const knownPtcRows = new Set([
  'agent-instructions', 'command-compact', 'command-goal', 'compaction', 'compaction-basic', 'delegation',
  'persona', 'plan-mode', 'planning', 'present', 'skill-filesystem', 'time-context', 'tool-ask-user',
  'tool-bash', 'tool-document', 'tool-fs', 'tool-fs-search', 'tool-goal', 'tool-jobs',
  'tool-plugin-manager', 'tool-plugin-market', 'tool-pwsh', 'tool-registry-ptc',
  'tool-result-pruner', 'tool-schedule', 'tool-skill', 'tool-subagent', 'tool-subagent-control',
  'tool-subagent-fork', 'tool-todo', 'tool-web', 'tool-workflow', 'workflow-ptc',
])
export interface HostCapabilities {
  readonly ptcRegistry: boolean
  readonly documentTool: boolean
}

const tool = (id: string, config?: object): Row => ({
  id, name: `@deepseek-ai/dsh-${id}`, ...(config === undefined ? {} : { config }),
})

/** Detect optional host plugins without depending on a DSH release number.
 * @param resolves - Resolves an optional host package from Cozy's profile.
 * @returns The host PTC and document capabilities used by the adapter.
 */
export function detectHostCapabilities(resolves: (name: string) => boolean): HostCapabilities {
  return {
    ptcRegistry: resolves('@deepseek-ai/dsh-tool-registry-ptc'),
    documentTool: resolves('@deepseek-ai/dsh-tool-document'),
  }
}

/** Read the PTC declaration shipped by this host bundle.
 * @param resolve - Resolves an exported host bundle resource.
 * @param read - Reads the resolved bundle resource.
 * @param warn - Reports unavailable or unrecognized baseline content.
 * @returns The PTC declaration plugins, or undefined when the host does not expose them.
 */
export function readOfficialPtcPlugins(
  resolve: (specifier: string) => string,
  read: (path: string) => string,
  warn: (message: string) => void,
): Row[] | undefined {
  const specifier = '@deepseek-ai/dsh-web-app/presets/ptc.patch.yml'
  let url: string
  try {
    url = resolve(specifier)
  } catch (error) {
    warn(`Cozy: official PTC baseline is unavailable; using the bundled compatibility baseline (${errorName(error)}).`)
    return undefined
  }

  try {
    const declaration = officialPtcPreset(parseLoaderYaml(read(url)))
    if (!declaration) throw new Error('PTC declaration is missing its plugin list')
    return declaration.plugins
  } catch (error) {
    warn(`Cozy: official PTC baseline could not be read; using the bundled compatibility baseline (${errorName(error)}).`)
    return undefined
  }
}

/** Adapt official PTC rows into Cozy's scoped preset while retaining unrelated host rows.
 * @param officialRows - Rows declared by the host's PTC preset.
 * @param mode - Cozy mode identity.
 * @param revision - Isolates this registration's policy service.
 * @param warn - Reports a PTC declaration whose required roles are not recognized.
 * @returns Cozy's transformed PTC rows, or undefined when the declaration is unknown.
 */
export function adaptOfficialPtcRows(
  officialRows: Row[],
  mode: CozyMode,
  revision: string,
  capabilities: HostCapabilities,
  warn: (message: string) => void,
): Row[] | undefined {
  const rows = structuredClone(officialRows) as Row[]
  for (const row of rows) {
    if (row.id === undefined || !knownPtcRows.has(row.id)) {
      warn(`Cozy: official PTC row ${JSON.stringify(row.id)} is not recognized; retaining it without a Cozy-specific compatibility branch.`)
    }
    if (row.group === true && Array.isArray(row.config)) {
      for (const child of row.config as Row[]) {
        if (!isRecord(child)) {
          warn(`Cozy: malformed child in ${row.id}; using the bundled compatibility baseline.`)
          return undefined
        }
        if (child.id === undefined || !knownPtcRows.has(child.id)) {
          warn(`Cozy: official PTC child row ${JSON.stringify(child.id)} in ${row.id} is not recognized; retaining it without a Cozy-specific compatibility branch.`)
        }
      }
    }
  }
  const baseRows = rows.filter(row => row.id === undefined || !replacedTopLevelRows.has(row.id))
  const groups = baseRows.filter(row => row.id === 'delegation')
  const [delegation] = groups
  const executors = baseRows.filter(row => row.id === 'tool-registry-ptc')
  if (groups.length !== 1 || delegation.disabled || delegation.group !== true || !isPluginRows(delegation.config)
    || executors.length !== 1 || executors[0].disabled || baseRows.some(row => row.id === 'dsh-cozy-preset-policy')) {
    warn('Cozy: expected one delegation group and one PTC executor without an existing Cozy policy.')
    return undefined
  }
  const children = delegation.config.filter(row => row.id === undefined || !replacedDelegationRows.has(row.id))
  const required = (id: string) => {
    const matches = children.filter(row => row.id === id)
    const [row] = matches
    return matches.length === 1 && !row.disabled && (row.config === undefined || isRecord(row.config)) ? row : undefined
  }
  const control = required('tool-subagent-control')
  const spawn = required('tool-subagent')
  const fork = required('tool-subagent-fork')
  if (!control || !spawn || !fork || !isRecord(spawn.config) || !isRecord(fork.config)
    || spawn.config.provider !== 'spawn' || spawn.config.toolName !== 'subagent'
    || fork.config.provider !== 'fork' || fork.config.toolName !== 'subagent_fork') {
    warn('Cozy: missing, duplicate or incompatible subagent control, spawn or fork row.')
    return undefined
  }
  delete delegation.isolate
  Object.assign(control.config ??= {}, { interrupt: true })
  for (const row of [spawn, fork]) {
    Object.assign(row.config, { modelSelection: false, modelDiscovery: false, maxDepth: 1 })
  }
  delegation.config = children

  if (!capabilities.ptcRegistry) {
    warn('Cozy: the official PTC registry row is not available in this profile; retaining it. Compatibility is not guaranteed.')
  }

  const documentIndex = baseRows.findIndex(row => row.id === 'tool-document')
  if (documentIndex !== -1 && !capabilities.documentTool) {
    warn('Cozy: official document tool is not available in this profile; omitting the optional document row.')
    baseRows.splice(documentIndex, 1)
  }

  for (const row of baseRows) {
    if (row.id === 'tool-plugin-manager') {
      row.disabled = { __jsExpr: "!ctx.get('profileContext') || !ctx.get('pluginManager') || !ctx.get('sandboxPolicy')" }
    } else if (row.id === 'tool-plugin-market') {
      row.disabled = { __jsExpr: "!ctx.get('profileContext') || !ctx.get('pluginMarket')" }
    } else if (row.id === 'tool-registry-ptc') {
      row.inject = [revisionService]
      row.isolate = { [revisionService]: revisionServiceLabel(revision) }
    }
  }

  const delegationIndex = baseRows.indexOf(delegation)
  baseRows.splice(delegationIndex + 1, 0, {
    id: 'dsh-cozy-preset-policy',
    name: 'dsh-cozy-preset/policy',
    isolate: { [policyService]: true, [revisionService]: revisionServiceLabel(revision) },
    config: { presetId: mode === 'solo' ? 'cozy-solo' : 'cozy-lead', revision, mode },
  })
  if (!baseRows.some(row => row.id === 'tool-cordis')) {
    baseRows.push({ id: 'tool-cordis', name: '@deepseek-ai/dsh-tool-cordis' })
  }
  for (const row of baseRows) {
    if (row.id === 'tool-cordis') row.disabled = { __jsExpr: "!ctx.get('cordisInspect')" }
  }
  return baseRows
}

/** Build Cozy's standalone fallback when the host does not publish its PTC patch.
 * @param mode - Cozy mode identity.
 * @param revision - Isolates this registration's policy service.
 * @param warn - Reports the fallback and unknown executor condition.
 * @param capabilities - Optional PTC implementations detected in the current host.
 * @returns The last known Cozy PTC composition.
 */
export function fallbackCozyPtcRows(
  mode: CozyMode,
  revision: string,
  warn: (message: string) => void,
  capabilities: HostCapabilities,
): Row[] {
  warn('Cozy: using its bundled PTC compatibility baseline because the host declaration is unavailable.')
  const delegation: Row = {
    id: 'delegation', name: 'cordis:group', group: true,
    config: [
      tool('tool-subagent-control'),
      { id: 'tool-subagent', name: '@deepseek-ai/dsh-tool-subagent', config: { provider: 'spawn', toolName: 'subagent' } },
      { id: 'tool-subagent-fork', name: '@deepseek-ai/dsh-tool-subagent', config: { provider: 'fork', toolName: 'subagent_fork' } },
    ],
  }
  const registry = tool('tool-registry-ptc')
  const document = capabilities.documentTool ? tool('tool-document') : undefined
  const baseline: Row[] = [
    tool('agent-instructions', { maxBytes: 65536 }), tool('time-context'),
    { ...tool('tool-bash'), disabled: { __jsExpr: "process.platform === 'win32'" } },
    { ...tool('tool-pwsh'), disabled: { __jsExpr: "process.platform !== 'win32'" } },
    tool('tool-fs'), tool('tool-fs-search', { sampleOverCapGlobResults: false }), tool('tool-jobs'), tool('tool-schedule'),
    tool('skill-filesystem', { customSkillDirs: [{ __jsExpr: "process.getBuiltinModule('node:path').join(process.getBuiltinModule('node:path').dirname(process.getBuiltinModule('node:module').createRequire(baseUrl).resolve('@deepseek-ai/dsh-agent-preset/package.json')), 'skills')" }] }),
    tool('tool-skill'), { id: 'compaction', name: 'cordis:group', group: true, isolate: { compaction: true, toolResultPruner: true }, config: [tool('compaction-basic'), tool('command-compact'), { id: 'tool-result-pruner', name: '@deepseek-ai/dsh-compaction-tool-result-pruner', config: { thresholdChars: 8192, headChars: 4096, tailChars: 1024 } }] },
    delegation,
    tool('tool-ask-user'), tool('tool-todo', { allowParallelInProgress: true }), tool('tool-web', { fetch: true, searchTimeoutMs: 60000 }), registry,
    { id: 'present', name: '@deepseek-ai/dsh-tool-present' }, ...(document ? [document] : []),
    { id: 'tool-plugin-manager', name: '@deepseek-ai/dsh-plugin-manager/tools' },
    { id: 'tool-plugin-market', name: '@deepseek-ai/dsh-plugin-market/tools' },
  ]
  const rows = adaptOfficialPtcRows(baseline, mode, revision, capabilities, warn)
  if (!rows) throw new Error('Invalid bundled Cozy PTC baseline')
  return rows
}

/** Parse a host patch value without evaluating its child-owned JavaScript expressions.
 * @param source - Loader patch YAML text.
 * @returns Parsed patch rows.
 */
export function parseLoaderYaml(source: string): unknown {
  const js = new Type('tag:yaml.org,2002:js', { kind: 'scalar', resolve: data => typeof data === 'string', construct: data => ({ __jsExpr: data }) })
  return load(source, { schema: CORE_SCHEMA.extend([js]) })
}

/** Select the official PTC declaration from one or more Loader patches.
 * @param patches - Parsed Loader patch list.
 * @returns The registered PTC preset definition, or undefined when the list has no PTC declaration.
 */
export function officialPtcPreset(patches: unknown): { plugins: Row[] } | undefined {
  if (!Array.isArray(patches)) return undefined
  const declarations = patches.flatMap(patch => isRecord(patch) && Array.isArray(patch.insert) ? patch.insert : [])
  const declaration = declarations.find(row => isRecord(row) && row.id === 'preset-ptc')
  if (!isRecord(declaration) || !isRecord(declaration.config) || declaration.config.id !== 'ptc' || !isPluginRows(declaration.config.plugins)) return undefined
  return { plugins: structuredClone(declaration.config.plugins) }
}

function isPluginRows(value: unknown): value is Row[] {
  return Array.isArray(value) && value.every(row => isRecord(row) && typeof row.id === 'string' && typeof row.name === 'string')
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

function errorName(error: unknown): string {
  return error instanceof Error ? error.name : 'unknown error'
}
