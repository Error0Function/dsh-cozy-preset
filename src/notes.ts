import type { Agent } from '@deepseek-ai/dsh-agent'
import { defineTool } from '@deepseek-ai/dsh-tools'
import { settingsService } from './revision.ts'

const thresholdRule = 'When the notes are over the word-count threshold, an edit must lower the count and a write must not raise it.'
const overLimit = 'The notes are over the word-count threshold. An edit must lower the count; a write must not raise it.'

/** Count East Asian characters individually, Latin words and decimal digit runs once each. */
export function countNotesWords(text: string): number {
  // East Asian script characters, Latin words (including apostrophes and hyphens), decimal runs.
  const words = /[[\p{sc=Han}\p{scx=Hiragana}\p{scx=Katakana}\p{sc=Hangul}]&&[\p{Letter}\p{Ideographic}]]|[\p{sc=Latin}&&\p{Letter}][[\p{sc=Latin}&&\p{Letter}]\p{Mark}]*(?:['\u2019\-][\p{sc=Latin}&&\p{Letter}][[\p{sc=Latin}&&\p{Letter}]\p{Mark}]*)*|\p{Decimal_Number}+/gv
  return Array.from(text.matchAll(words)).length
}

/** Apply the official literal-edit rules to an LF-normalized basis. */
export function editNotes(content: string, oldString: string, newString: string, replaceAll: boolean): { content: string; replacements: number } {
  const oldNorm = oldString.replaceAll('\r\n', '\n')
  if (oldNorm.length === 0) throw new Error('old_string must be a non-empty string')
  const newNorm = newString.replaceAll('\r\n', '\n')
  const pieces = content.split(oldNorm)
  const replacements = pieces.length - 1
  if (replacements === 0) throw new Error('old_string was not found in "session notes"')
  if (!replaceAll && replacements > 1) {
    throw new Error(`old_string matched ${replacements} times in "session notes"; provide a more specific old_string or set replace_all to true`)
  }
  return { content: pieces.join(newNorm), replacements }
}

function withLimit(message: string, count: number, limit: number): string {
  return count > limit ? `${message}\n\n${overLimit}` : message
}

/** Define the notes tool for one Agent's current turn description. */
export function notesTool(description: string, agent: Agent, owns: (agent: Agent) => boolean) {
  return defineTool({
    name: 'cozy_notes',
    description: description ? `${description}\n\n${thresholdRule}` : thresholdRule,
    parameters: {
      action: { type: 'string', enum: ['read', 'write', 'edit'], required: true, description: '`read` returns the notes with their word count; `write` replaces the whole notes with `content`; `edit` replaces `old_string` with `new_string`.' },
      content: { type: 'string', description: 'Full new text of the notes. Required for write.' },
      old_string: { type: 'string', description: 'Exact text to replace. Required for edit; must match once unless replace_all is true.' },
      new_string: { type: 'string', description: 'Replacement text. Required for edit; may be empty to delete.' },
      replace_all: { type: 'boolean', description: 'Replace every match instead of exactly one. Defaults to false.' },
    },
    output: {
      schema: { type: 'string' },
      render: (_args, text) => [{ type: 'text', text }],
    },
    async execute(args, exec) {
      if (exec.agent !== agent || !owns(agent)) throw new Error('cozy_notes requires its owning Cozy Agent')
      exec.signal.throwIfAborted()
      // Sessions retain their tools across reloads. The live plugin owns the notes domain.
      const settings = agent.ctx.get(settingsService)
      if (!settings) throw new Error('Cozy notes are unavailable while the plugin is unloaded')
      const store = settings.notes
      const limit = settings.currentNotesWordLimit()
      const id = agent.session.id
      if (args.action === 'read') {
        const text = store.read(id)
        if (text === '') return `Session notes are empty (0/${limit} words).`
        const count = countNotesWords(text)
        return withLimit(`Session notes (${count}/${limit} words):\n${text}`, count, limit)
      }
      const text = await store.change(id, current => {
        exec.signal.throwIfAborted()
        const isWrite = args.action === 'write'
        let next: string
        if (isWrite) {
          if (args.content === undefined) throw new Error('content is required for write')
          next = args.content
        } else {
          if (args.old_string === undefined) throw new Error('old_string is required for edit')
          if (args.new_string === undefined) throw new Error('new_string is required for edit')
          next = editNotes(current.replaceAll('\r\n', '\n'), args.old_string, args.new_string, args.replace_all ?? false).content
        }
        const count = countNotesWords(current)
        if (count > limit) {
          const nextCount = countNotesWords(next)
          if (isWrite ? nextCount > count : nextCount >= count) {
            const action = isWrite ? 'Write' : 'Edit'
            const rule = isWrite ? 'a write must not raise' : 'an edit must lower'
            throw new Error(`${action} rejected: the notes are over the word-count threshold (${count}/${limit} words); ${rule} the count.`)
          }
        }
        return next
      })
      const count = countNotesWords(text)
      return withLimit(`Notes saved (${count}/${limit} words).`, count, limit)
    },
  })
}
