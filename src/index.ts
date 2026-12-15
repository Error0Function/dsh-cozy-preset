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
import { resolveModeDisplayNames } from './mode-names.ts'
import { cozyPreset, modes, type CozyMode } from './preset.ts'
import { openNotesStore, type NotesStore } from './notes-store.ts'
import { builtinPromptPresets, type PromptPreset } from './prompt.ts'
import { locateEvent, policyService, scopeEvent, settingsChangedEvent, settingsService } from './revision.ts'
import { cozyConfig, type CozyConfig, type SubagentModel } from './schema.ts'

export { settingsService }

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

    const copy = hostCopy(ctx)
    const descriptions: Record<CozyMode, string> = {
      solo: copy.soloDescription,
      lead: copy.leadDescription,
    }
    const readNames = () => resolveModeDisplayNames(
      this.config.soloDisplayName.get(),
      this.config.leadDisplayName.get(),
      message => ctx.logger.warn(message),
    )
    interface RegisteredMode {
      name: string
      dispose(): Promise<void>
    }
    let disposed = false
    const registerMode = async (mode: CozyMode, name: string): Promise<RegisteredMode> => {
      const presetId = modes[mode].id
      const revision = randomUUID()
      let active = true
      const announce = async () => {
        try {
          await using lease = await ctx.agentPresets.acquireScope(presetId)
          if (active && !disposed) ctx.emit(scopeEvent, revision, lease.key, settings)
        } catch (error) {
          ctx.logger.debug(`${presetId} has no usable revision: ${String(error)}`)
        }
      }
      const stopLocate = ctx.on(locateEvent, wanted => { if (wanted === revision) void announce() })
      let unregister: () => Promise<void>
      try {
        unregister = await ctx.agentPresets.register(cozyPreset(mode, revision, descriptions[mode], message => ctx.logger.warn(message), name))
      } catch (error) {
        stopLocate()
        throw error
      }
      if (disposed) {
        stopLocate()
        await unregister()
        throw new Error(`Cozy preset ${presetId} disposed during registration`)
      }
      // Do not await: an incomplete revision may be waiting for the Host to finish loading.
      void announce()
      return {
        name,
        async dispose() {
          active = false
          stopLocate()
          await unregister()
        },
      }
    }
    const registered: Partial<Record<CozyMode, RegisteredMode>> = {}
    let syncQueue: Promise<void> = Promise.resolve()
    yield () => {
      disposed = true
      return syncQueue.then(async () => {
        await Promise.all((['solo', 'lead'] as const).map(async mode => {
          const entry = registered[mode]
          delete registered[mode]
          await entry?.dispose()
        }))
      })
    }
    const initialNames = readNames()
    for (const mode of ['solo', 'lead'] as const) {
      registered[mode] = await registerMode(mode, initialNames[mode])
    }
    const syncDisplayNames = () => {
      syncQueue = syncQueue.then(async () => {
        if (disposed) return
        const wanted = readNames()
        for (const mode of ['solo', 'lead'] as const) {
          if (disposed) return
          const current = registered[mode]
          if (current?.name === wanted[mode]) continue
          delete registered[mode]
          if (current) await current.dispose()
          if (disposed) return
          registered[mode] = await registerMode(mode, wanted[mode])
        }
      }).catch(error => {
        if (!disposed) ctx.logger.error('Cozy could not update mode display names', error)
      })
    }
    ctx.on('loader/volatile-update', () => {
      settings.refreshPromptPresets()
      syncDisplayNames()
    })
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
      // The library attaches after settings initialization and detaches during teardown.
      if (resolveCopy && warned.get(mode) !== id) {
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
