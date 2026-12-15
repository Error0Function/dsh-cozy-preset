import type { Context } from '@deepseek-ai/cordis'
import type {} from '@deepseek-ai/dsh-api-remotes/client'
import type {} from '@deepseek-ai/dsh-api-remotes/types'
import type { ISessions } from '@deepseek-ai/dsh-api-session-controller/client'
import type {} from '@deepseek-ai/dsh-client-ui-commands/client'
import type {} from '@deepseek-ai/dsh-client-locale/client'
import type {} from '@deepseek-ai/dsh-client-ui-plugin-manager/client'
import type {} from '@deepseek-ai/dsh-client-ui-renderer/client'
import type {} from '@deepseek-ai/dsh-client-ui-settings/client'
import { createSnapshotStore } from '@deepseek-ai/dsh-client-store'
import enLocale from '../../locale/en.json' with { type: 'json' }
import zhLocale from '../../locale/zh.json' with { type: 'json' }
import { bundleName, presetNamespace, presetRemote } from '../presets-contract.ts'
import { CozyNotice, type CozyNoticeItem } from './CozyNotice.tsx'
import type {} from '@deepseek-ai/dsh-client-ui-layout/client'
import { loadCatalog } from './compatibility.ts'
import type { SettingsValue } from './settings.ts'
import { createModeForm } from './mode-form.ts'
import { Settings, type CatalogState } from './CozySettingsPanel.tsx'

const { meta: _enMeta, ...en } = enLocale
const { meta: _zhMeta, ...zh } = zhLocale
const locale = 'error0function.cozyPreset'
declare module '@deepseek-ai/dsh-client-ui-slots' {
  interface LocaleNamespaceMap { [locale]: keyof typeof en }
}
export const inject = ['slots', 'locale', 'remote', 'configForms']

export async function apply(ctx: Context): Promise<void> {
  ctx.effect(() => ctx.locale.register(locale, { en, zh }))
  const form = ctx.configForms.get<SettingsValue>(bundleName)
  const mode = createModeForm(form)
  const modeNames = createSnapshotStore(mode.store.getSnapshot().modeNames)
  ctx.effect(() => mode.store.subscribe(() => modeNames.set(mode.store.getSnapshot().modeNames)))
  ctx.effect(() => mode.dispose)
  const catalog = createSnapshotStore<CatalogState>({ groups: [], unavailable: false })
  let generation = 0
  const refreshCatalog = async () => {
    const current = ++generation
    try {
      const state = await loadCatalog(ctx.get('remote.models'))
      if (generation === current) catalog.set(state)
    } catch (error) {
      if (generation !== current) return
      console.warn('Cozy: model catalog request failed', error instanceof Error ? error.name : 'RemoteError')
      catalog.set({ groups: catalog.getSnapshot().groups, unavailable: true, failed: true })
    }
  }
  ctx.effect(() => () => { generation++ })
  ctx.effect(() => ctx.remote.$on('llm/adapters-updated', () => { void refreshCatalog() }))
  ctx.effect(() => ctx.remote.$on('settings/document-updated', () => { void refreshCatalog() }))
  ctx.on('connection/reset', () => { catalog.set({ groups: [], unavailable: false }); void refreshCatalog() })
  const disposeRemote = await ctx.remote.$mount(presetRemote)
  ctx.effect(() => disposeRemote)
  ctx.inject([`remote.${presetNamespace}`, 'slots', 'configForms', 'sessions'], scope => {
    const library = scope.remote[presetNamespace]
    const notices = createSnapshotStore<readonly CozyNoticeItem[]>([])
    let commandNotice = 0
    // The Host and browser services share a key and this project's Cordis types.
    const sessions = scope.sessions as typeof scope.sessions & ISessions
    scope.on('command/executed', (id, name, result) => {
      // The default conversation views hide the durable command result while the session is blank.
      if (name !== 'creator' || !result.text || sessions.binding(id)?.session.getSnapshot().blank !== true) return
      notices.set([...notices.getSnapshot(), {
        kind: 'command', id: `creator:${++commandNotice}`, text: result.text, success: result.kind === 'success',
      }])
    }, { global: true })
    const seen = new Set<string>()
    const persistedSeen = 'cozy.snippet-notices'
    let stream: ReturnType<typeof library.watchSnippetNotices> | undefined
    const start = () => {
      stream?.dispose()
      const current = library.watchSnippetNotices()
      stream = current
      void (async () => {
        try {
          for await (const notice of current) {
            if (stream !== current) break
            if (seen.has(notice.id)) continue
            seen.add(notice.id)
            try {
              const stored = sessionStorage.getItem(persistedSeen)?.split(' ') ?? []
              if (stored.includes(notice.id)) continue
              sessionStorage.setItem(persistedSeen, [...stored.slice(-31), notice.id].join(' '))
            } catch (_error) { /* In-memory deduplication still covers reconnects. */ }
            notices.set([...notices.getSnapshot(), { ...notice, kind: 'snippet' }])
          }
        } catch (error) { if (stream === current) scope.logger.debug(`Cozy notice stream: ${String(error)}`) }
      })()
    }
    scope.effect(() => { start(); return () => { const current = stream; stream = undefined; current?.dispose() } })
    scope.on('connection/reset', start)
    scope.effect(() => scope.slots.inject('shell.overlay', () => scope.slots.register({
      name: 'shell.overlay', id: `${bundleName}.notices`, locale,
      inject: () => ({ hooks: { cozyNotices: notices, cozyModeNames: modeNames },
        dismissNotice: (id: string) => notices.set(notices.getSnapshot().filter(notice => notice.id !== id)) }),
    }, CozyNotice)))
    scope.effect(() => scope.configForms.whileServed([bundleName], () => scope.slots.inject('plugins.bundle.config', () => scope.slots.register({
      name: 'plugins.bundle.config', key: bundleName, locale,
      inject: () => ({
        hooks: { cozyModeForm: mode.store, cozyCatalog: catalog },
        mode: mode.actions,
        readConfig: () => form.getSnapshot(),
        mutate: (operations: Parameters<typeof form.mutate>[0], revision: number | undefined) => form.mutate(operations, revision),
        refreshCatalog,
        listPresets: () => library.list(),
        copyPreset: (source: string, name: string) => library.copy(source, name),
        savePreset: (...args: Parameters<typeof library.save>) => library.save(...args),
        removePreset: (id: string) => library.deleteCopy(id),
      }),
    }, Settings))))
  })
}
