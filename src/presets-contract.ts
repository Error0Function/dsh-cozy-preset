import { z } from 'zod'
import type { InvocationDescriptor, RemoteResult, RemoteStreamHandle, TypertRemoteContribution } from '@deepseek-ai/dsh-typert-protocol'
import type { PromptPreset } from './prompt.ts'

export const presetNamespace = 'error0functionCozyPresetLibrary'
export const bundleName = 'dsh-cozy-preset'
export const presetFields = [
  'workingStyleMain', 'workingStyleSubagent', 'collaborationMain', 'collaborationSubagent',
  'delegationPolicy', 'notesInstructionMain', 'notesInstructionSubagent',
  'speakUpPrompt',
] as const satisfies readonly (keyof PromptPreset)[]
const sections = {
  workingStyleMain: z.string(), workingStyleSubagent: z.string(), collaborationMain: z.string(),
  collaborationSubagent: z.string(), delegationPolicy: z.string(),
  notesInstructionMain: z.string(), notesInstructionSubagent: z.string(),
  speakUpPrompt: z.string(),
} satisfies Record<keyof PromptPreset, z.ZodString>
export const presetName = z.string().trim().min(1)
export const copyId = z.uuid()
export const presetInput = z.object({ name: presetName, sections: z.object(sections) })
export const presetRecord = presetInput.extend({ schemaVersion: z.literal(1) })
const copy = presetInput.extend({ id: copyId })
const library = z.array(copy)
export type PresetInput = z.infer<typeof presetInput>
export type PresetCopy = z.infer<typeof copy>
const snippetNotice = z.object({ id: z.string(), mode: z.enum(['solo', 'lead']), tool: z.enum(['subagent', 'subagent_fork']) })
export type SnippetNotice = z.infer<typeof snippetNotice>

export interface PresetRemote {
  watchSnippetNotices(): RemoteStreamHandle<SnippetNotice, never>
  list(): Promise<RemoteResult<PresetCopy[]>>
  copy(source: string, name: string): Promise<RemoteResult<PresetCopy>>
  save(id: string, value: PresetInput): Promise<RemoteResult<PresetCopy>>
  deleteCopy(id: string): Promise<RemoteResult<boolean>>
}
declare module '@deepseek-ai/dsh-typert-protocol' {
  interface TypertRemoteNamespaceMap { [presetNamespace]: PresetRemote }
}
const codec = (typeSymbol: string, schema: z.ZodType) => ({ mode: 'strict' as const, typeSymbol, create: () => schema })
const param = (name: string, schema: z.ZodType) => ({ name, wire: name, source: 'json' as const, codec: codec(name, schema) })
const method = (name: string, parameters: InvocationDescriptor['parameters'], output: z.ZodType): InvocationDescriptor => ({
  id: `${bundleName}#${presetNamespace}/${name}`, service: presetNamespace, namespace: presetNamespace,
  method: name, invocation: { kind: 'direct' }, parameters, result: codec(name, output),
})
export const presetRemote: TypertRemoteContribution = { package: bundleName, descriptors: [
  { ...method('watchSnippetNotices', [], snippetNotice), mode: 'stream', cancellation: { parameter: 'signal' } },
  method('list', [], library),
  method('copy', [param('source', z.string().min(1)), param('name', presetName)], copy),
  method('save', [param('id', copyId), param('value', presetInput)], copy),
  method('deleteCopy', [param('id', copyId)], z.boolean()),
] }
