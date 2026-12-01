import { randomUUID } from 'node:crypto'
import { Service, type Context } from '@deepseek-ai/cordis'
import type {} from '@deepseek-ai/dsh-agent-preset-registry'
import type {} from '@deepseek-ai/dsh-typert-registry'
import { openPresets } from './presets-store.ts'
import { openCreatorStore } from './creator-store.ts'
import { installCreator } from './creator.ts'
import { hostCopy } from './host-locale.ts'
import { createSnippetNotices } from './snippet-notices.ts'
import { bundleName, presetNamespace, presetRemote } from './presets-contract.ts'
import { cozyPreset, modes, type CozyMode } from './preset.ts'
import { openNotesStore, type NotesStore } from './notes-store.ts'
import { builtinPromptPresets, type PromptPreset } from './prompt.ts'
import { locateEvent, policyService, scopeEvent, settingsChangedEvent } from './revision.ts'
import { cozyConfig, type CozyConfig, type SubagentModel } from './schema.ts'

export const settingsService = 'error0functionCozyPresetSettings'

export type PromptPresetResolver = (id: string) => PromptPreset | undefined

export interface CozySettings {
  readonly notes: NotesStore
  reportSnippetFailure: ReturnType<typeof createSnippetNotices>['report']
  /** @param mode Mode to read. @returns The current immutable prompt preset. */
  currentPrompt(mode: CozyMode): PromptPreset
  /** @returns Model override to snapshot at the next turn start. */
  currentSubagentModel(): SubagentModel | undefined
  /** @returns The web tools to admit for the next turn. */
  currentWebTools(): { webSearch: boolean; webFetch: boolean }
  /** @returns The Speak up settings to snapshot at turn start. */
  currentSpeakUp(): { enabled: boolean; steps: number }
  /** @returns The notes word limit now in force; read at each notes call, not snapshotted. */
  currentNotesWordLimit(): number
  /** @param resolve Synchronous lookup of committed copies. @returns A disposer that detaches the lookup. */
  setPromptPresetResolver(resolve: PromptPresetResolver): () => void
  /** Refresh after successfully committing a change to user prompt presets. */
  refreshPromptPresets(): void
}

declare module '@deepseek-ai/cordis' {
  interface Context {
    [settingsService]: CozySettings
    [presetNamespace]: Omit<Awaited<ReturnType<typeof openPresets>>, 'close' | 'remove'> & {
      deleteCopy(id: string): Promise<boolean>
      watchSnippetNotices: ReturnType<typeof createSnippetNotices>['watch']
    }
  }
}

/** Registers Cozy Solo and Cozy Lead without changing the default mode. */
export default class CozyPreset {
  static inject = ['agentPresets', 'agents', 'sessions', 'sessionProjections', 'storageDomain', 'typert', 'tools']
  static Config = cozyConfig

  private readonly ctx: Context
  private readonly config: CozyConfig

  constructor(ctx: Context, config: CozyConfig) {
    this.ctx = ctx
    this.config = config
  }

  async* [Service.init]() {
    const ctx = this.ctx
    const notes = await openNotesStore(ctx, agent => ctx.agentPresets.serviceFor(agent, policyService)?.owns(agent) === true)
    yield notes.close
    const creator = await openCreatorStore(ctx)
    yield creator.close
    await installCreator(ctx, creator)
    const notices = createSnippetNotices(randomUUID())
    const settings = this.settings(notes.store, notices.report)
    const presets = await openPresets(ctx, settings, id =>
      this.config.soloPromptPreset.get() === id || this.config.leadPromptPreset.get() === id)
    yield presets.close
    const library = { list: presets.list, copy: presets.copy, save: presets.save, deleteCopy: presets.remove,
      watchSnippetNotices: notices.watch,
      get typertRemote() { return { service: library, serviceKey: presetNamespace, namespace: presetNamespace } },
    }
    ctx.provide(presetNamespace, library)
    yield ctx.typert.register({
      package: bundleName, face: 'host', schemas: [], model: { services: [], events: [], objects: [] },
      invocations: presetRemote.descriptors,
    })
    ctx.provide(settingsService, settings)
    ctx.on('loader/volatile-update', settings.refreshPromptPresets)

    const copy = hostCopy(ctx)
    for (const mode of ['solo', 'lead'] as const) {
      const presetId = modes[mode].id
      const description = mode === 'solo' ? copy.soloDescription : copy.leadDescription
      const revision = randomUUID()
      let registered = true
      const announce = async () => {
        try {
          await using lease = await ctx.agentPresets.acquireScope(presetId)
          if (registered) ctx.emit(scopeEvent, revision, lease.key, settings)
        } catch (error) {
          ctx.logger.debug(`${presetId} has no usable revision: ${String(error)}`)
        }
      }
      yield ctx.on(locateEvent, (wanted) => { if (wanted === revision) void announce() })
      yield await ctx.agentPresets.register(cozyPreset(mode, revision, description))
      yield () => { registered = false }
      // Do not await: an incomplete revision may be waiting for the Host to finish loading.
      void announce()
    }
  }

  private settings(notes: NotesStore, reportSnippetFailure: CozySettings['reportSnippetFailure']): CozySettings {
    let resolveCopy: PromptPresetResolver | undefined
    const warned = new Map<CozyMode, string>()
    const select = (mode: CozyMode, id: string): PromptPreset => {
      const builtin = Object.hasOwn(builtinPromptPresets, id)
        ? builtinPromptPresets[id as keyof typeof builtinPromptPresets] : undefined
      const copy = builtin === undefined ? resolveCopy?.(id) : undefined
      if (builtin !== undefined || copy !== undefined) {
        warned.delete(mode)
        return builtin ?? Object.freeze({ ...copy! })
      }
      const fallback = `cozy-${mode}-default` as const
      if (warned.get(mode) !== id) {
        warned.set(mode, id)
        this.ctx.logger.warn(`Cozy: prompt preset ${JSON.stringify(id)} not found for ${modes[mode].id}; using ${fallback}.`)
      }
      return builtinPromptPresets[fallback]
    }
    const read = () => ({
      model: this.config.subagentModel.get() ?? undefined,
      webTools: { webSearch: this.config.webSearch.get(), webFetch: this.config.webFetch.get() },
      speakUp: { enabled: this.config.speakUp.get(), steps: this.config.speakUpSteps.get() },
      solo: select('solo', this.config.soloPromptPreset.get()),
      lead: select('lead', this.config.leadPromptPreset.get()),
    })
    let current = read()
    const settings: CozySettings = {
      notes, reportSnippetFailure,
      currentPrompt: mode => current[mode],
      currentSubagentModel: () => current.model,
      currentWebTools: () => ({ ...current.webTools }),
      currentSpeakUp: () => ({ ...current.speakUp }),
      currentNotesWordLimit: () => this.config.notesWordLimit.get(),
      setPromptPresetResolver(resolve) {
        if (resolveCopy !== undefined) throw new Error('Cozy already has a prompt preset resolver')
        resolveCopy = resolve
        current = read()
        return () => {
          if (resolveCopy !== resolve) return
          resolveCopy = undefined
          current = read()
        }
      },
      refreshPromptPresets: () => {
        current = read()
        this.ctx.emit(settingsChangedEvent, settings)
      },
    }
    return settings
  }
}
