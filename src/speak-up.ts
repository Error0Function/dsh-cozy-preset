import type { Context } from '@deepseek-ai/cordis'
import { createUserMessage, type ContentBlock } from '@deepseek-ai/dsh-llm'
import { speakUpSummary } from './host-locale.ts'

const speakUpSource = 'cozy-speak-up'

declare module '@deepseek-ai/dsh-llm' {
  interface MessageSourceMap {
    [speakUpSource]: { kind: typeof speakUpSource; version: 1; form: 'notice'; summary: string }
  }
}

// Match hasAssistantReplyContent in the DSH chat UI, using Host block types.
export function hasReplyContent(content: readonly ContentBlock[]): boolean {
  return content.some(block => {
    if (block.type === 'reasoning' || block.type === 'tool-call') return false
    if (block.type === 'text') return block.text.trim() !== ''
    return true
  })
}

export function speakUpMessage(ctx: Context, notice: string, steps: number) {
  return createUserMessage({
    content: [{ type: 'text', text: notice.replaceAll('{{steps}}', String(steps)) }],
    source: { kind: speakUpSource, version: 1, form: 'notice', summary: speakUpSummary(ctx, steps) },
  })
}
