import { Toast } from '@deepseek-ai/dsh-client-ui-primitives'
import type { SnapshotStore } from '@deepseek-ai/dsh-client-store'
import type { InjectFace, PropsLocale } from '@deepseek-ai/dsh-client-ui-slots'
import type { CozyMode } from '../mode-names.ts'
import type { SnippetNotice } from '../presets-contract.ts'

export type CozyNoticeItem = (SnippetNotice & { kind: 'snippet' }) | {
  kind: 'command'
  id: string
  text: string
  success: boolean
}

interface NoticeFace {
  hooks: {
    cozyNotices: SnapshotStore<readonly CozyNoticeItem[]>
    cozyModeNames: SnapshotStore<Record<CozyMode, string>>
  }
  dismissNotice(id: string): void
}
export type CozyNoticeProps = InjectFace<NoticeFace> & PropsLocale<'error0function.cozyPreset'>

export function CozyNotice({ t, useCozyNotices, useCozyModeNames, dismissNotice }: CozyNoticeProps) {
  const notice = useCozyNotices(items => items[0])
  const modeNames = useCozyModeNames(names => names)
  if (!notice) return null
  const dismiss = () => dismissNotice(notice.id)
  const text = notice.kind === 'command' ? notice.text : t('snippetFallback', { mode: modeNames[notice.mode], tool: notice.tool })
  return <Toast key={notice.id} text={text} tone={notice.kind === 'command' && notice.success ? 'success' : undefined}
    actions={[{ label: t('close'), prefix: ' ', onClick: dismiss }]}
    holdMs={notice.kind === 'snippet' ? 12000 : undefined} onDone={dismiss} />
}
