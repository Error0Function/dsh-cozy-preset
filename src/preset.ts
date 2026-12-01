import type { PresetDefinition } from '@deepseek-ai/dsh-agent-preset-registry'
import { policyService, revisionService, revisionServiceLabel } from './revision.ts'

export const modes = {
  solo: { id: 'cozy-solo', name: 'Cozy Solo', order: 5 },
  lead: { id: 'cozy-lead', name: 'Cozy Lead', order: 6 },
} as const

export type CozyMode = keyof typeof modes
export type CozyPresetId = (typeof modes)[CozyMode]['id']

type Row = PresetDefinition['plugins'][number]

function hasHostPackage(name: string): boolean {
  try {
    import.meta.resolve(name)
    return true
  } catch (error) {
    if (error instanceof Error && 'code' in error && error.code === 'ERR_MODULE_NOT_FOUND') return false
    throw error
  }
}

const tool = (id: string, config?: object): Row => ({
  id, name: `@deepseek-ai/dsh-${id}`, ...(config === undefined ? {} : { config }),
})

/**
 * Official PTC order with Cozy’s narrower capability set.
 * @param revision - names this registration, so its policy row can ask for its own scope key.
 */
export function cozyPreset(mode: CozyMode, revision: string, description: string): PresetDefinition {
  const subagent = (provider: 'spawn' | 'fork', toolName: string, id: string): Row => ({
    id, name: '@deepseek-ai/dsh-tool-subagent',
    config: {
      provider, toolName, modelSelection: false, modelDiscovery: false, maxDepth: 1,
    },
  })
  return {
    ...modes[mode],
    description,
    plugins: [
      tool('agent-instructions', { maxBytes: 65536 }),
      tool('time-context'),
      { ...tool('tool-bash'), disabled: { __jsExpr: "process.platform === 'win32'" } },
      { ...tool('tool-pwsh'), disabled: { __jsExpr: "process.platform !== 'win32'" } },
      tool('tool-fs'),
      tool('tool-fs-search', { sampleOverCapGlobResults: false }),
      tool('tool-jobs'),
      tool('tool-schedule'),
      tool('skill-filesystem', {
        customSkillDirs: [{ __jsExpr: "process.getBuiltinModule('node:path').join(process.getBuiltinModule('node:path').dirname(process.getBuiltinModule('node:module').createRequire(baseUrl).resolve('@deepseek-ai/dsh-agent-preset/package.json')), 'skills')" }],
      }),
      tool('tool-skill'),
      {
        id: 'compaction', name: 'cordis:group', group: true,
        isolate: { compaction: true, toolResultPruner: true },
        config: [
          tool('compaction-basic'),
          tool('command-compact'),
          { id: 'tool-result-pruner', name: '@deepseek-ai/dsh-compaction-tool-result-pruner', config: { thresholdChars: 8192, headChars: 4096, tailChars: 1024 } },
        ],
      },
      {
        id: 'delegation', name: 'cordis:group', group: true,
        config: [
          tool('tool-subagent-control', { interrupt: true }),
          subagent('spawn', 'subagent', 'tool-subagent'),
          subagent('fork', 'subagent_fork', 'tool-subagent-fork'),
        ],
      },
      {
        id: 'dsh-cozy-preset-policy', name: 'dsh-cozy-preset/policy',
        isolate: { [policyService]: true, [revisionService]: revisionServiceLabel(revision) },
        config: { presetId: modes[mode].id, revision, mode },
      },
      tool('tool-ask-user'),
      tool('tool-todo', { allowParallelInProgress: true }),
      tool('tool-web', { fetch: true, searchTimeoutMs: 60000 }),
      hasHostPackage('@deepseek-ai/dsh-tool-registry-ptc') ? {
        ...tool('tool-registry-ptc'),
        inject: [revisionService],
        isolate: { [revisionService]: revisionServiceLabel(revision) },
      } : tool('tool-executor-ptc'),
      { id: 'present', name: '@deepseek-ai/dsh-tool-present' },
      ...(hasHostPackage('@deepseek-ai/dsh-tool-document') ? [tool('tool-document')]
        : hasHostPackage('@deepseek-ai/dsh-tool-office') ? [tool('tool-office')] : []),
      { id: 'tool-plugin-manager', name: '@deepseek-ai/dsh-plugin-manager/tools', disabled: { __jsExpr: "!ctx.get('profileContext') || !ctx.get('pluginManager') || !ctx.get('sandboxPolicy')" } },
      { id: 'tool-plugin-market', name: '@deepseek-ai/dsh-plugin-market/tools', disabled: { __jsExpr: "!ctx.get('profileContext') || !ctx.get('pluginMarket')" } },
      { ...tool('tool-cordis'), disabled: { __jsExpr: "!ctx.get('cordisInspect')" } },
    ],
  }
}
