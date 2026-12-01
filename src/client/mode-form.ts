import { SettingsFormModel, settingsNumberField, settingsTextField, type SettingsFieldSpec, type SettingsFormScope } from '@deepseek-ai/dsh-client-ui-primitives'
import { z } from 'zod'
import { modeFields, type SettingsValue } from './settings.ts'

const modelChoice = z.object({ provider: z.string(), model: z.string(), reasoningEffort: z.string().optional() }).nullable()
export function decodeModel(text: string): SettingsValue['subagentModel'] {
  try { return modelChoice.parse(JSON.parse(text)) }
  catch (_error) { return null }
}

type SwitchField = 'webSearch' | 'webFetch' | 'speakUp'
const formatSwitch = (value: unknown) => value === false ? 'false' : 'true'
function switchField(field: SwitchField): SettingsFieldSpec {
  return {
    field,
    format: formatSwitch,
    parse: text => text === 'true' || text === 'false' ? { kind: 'set', value: text === 'true' } : undefined,
  }
}

function positiveNumberField(field: 'notesWordLimit' | 'speakUpSteps'): SettingsFieldSpec {
  const spec = settingsNumberField(field)
  return { ...spec, parse: text => /^[0-9]+$/.test(text) && Number.isSafeInteger(Number(text)) && Number(text) > 0 ? spec.parse(text) : undefined }
}

export function createModeForm(scope: SettingsFormScope<SettingsValue>) {
  const model = new SettingsFormModel(scope, [
    ...modeFields.map(settingsTextField),
    switchField('webSearch'),
    switchField('webFetch'),
    switchField('speakUp'),
    positiveNumberField('speakUpSteps'),
    positiveNumberField('notesWordLimit'),
    { field: 'subagentModel', format: value => JSON.stringify(value ?? null), parse: text => {
      const choice = decodeModel(text)
      if (text === 'null' || (choice?.provider && choice.model)) return { kind: 'set', value: choice }
      return undefined
    } },
  ])
  const actions = model.actions()
  return {
    store: model.bind(() => ({
      shell: model.shell(),
      soloPromptPreset: model.field(modeFields[0]),
      leadPromptPreset: model.field(modeFields[1]),
      notesWordLimit: model.field('notesWordLimit'),
      subagentModel: model.field('subagentModel'),
      webSearch: model.field('webSearch'),
      webFetch: model.field('webFetch'),
      speakUp: model.field('speakUp'),
      speakUpSteps: model.field('speakUpSteps'),
    })),
    actions: {
      ...actions,
      setSwitch(field: SwitchField, enabled: boolean) {
        const { base, user } = scope.getSnapshot()
        const stored = user != null && Object.hasOwn(user, field)
        const text = formatSwitch(enabled)
        if (!stored && text === formatSwitch((base as Partial<SettingsValue> | undefined)?.[field])) {
          // Re-inheriting an unchanged field must not stage an override.
          actions.resetField(field)
          if (!model.shell().dirty) actions.discard()
        } else {
          actions.edit(field, text)
        }
      },
    },
    dispose: () => model.dispose(),
  }
}

export type CozyModeFormState = ReturnType<ReturnType<typeof createModeForm>['store']['getSnapshot']>
export type CozyModeFormActions = ReturnType<typeof createModeForm>['actions']
