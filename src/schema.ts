import z from '@deepseek-ai/schemastery'

import type { ReasoningEffortId } from '@deepseek-ai/dsh-llm'
import { modes } from './mode-names.ts'

export interface SubagentModel {
  readonly provider: string
  readonly model: string
  readonly reasoningEffort?: ReasoningEffortId
}

export const cozyConfig = z.object({
  subagentModel: (z.union([z.object({
    provider: z.string().min(1).required(),
    model: z.string().min(1).required(),
    reasoningEffort: z.string().min(1) as z<ReasoningEffortId | undefined>,
  }), z.const(null)]) as z<SubagentModel | null>).default(null).volatile(),
  soloDisplayName: z.string().default(modes.solo.name).volatile(),
  leadDisplayName: z.string().default(modes.lead.name).volatile(),
  soloPromptPreset: z.string().min(1).default('cozy-solo-default').volatile(),
  leadPromptPreset: z.string().min(1).default('cozy-lead-default').volatile(),
  notesWordLimit: z.natural().min(1).default(6000).volatile(),
  webSearch: z.boolean().default(true).volatile(),
  webFetch: z.boolean().default(true).volatile(),
  speakUp: z.boolean().default(true).volatile(),
  speakUpSteps: z.natural().min(1).default(16).volatile(),
})

export type CozyConfig = ReturnType<typeof cozyConfig>
