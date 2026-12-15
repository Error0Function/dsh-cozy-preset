import { SettingsFormModel, settingsNumberField, settingsTextField, type SettingsFieldSpec, type SettingsFormScope } from '@deepseek-ai/dsh-client-ui-primitives'
import { z } from 'zod'
import {
  effectiveModeDisplayNames, hasDuplicateModeDisplayNames, modeDisplayNameDefaults, modeDisplayNameFields, modeFields,
  type ModeDisplayNameField, type SettingsValue,
} from './settings.ts'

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

function modeDisplayNameField(field: ModeDisplayNameField): SettingsFieldSpec {
  const fallback = modeDisplayNameDefaults[field]
  return {
    field,
    format: value => typeof value === 'string' && value.trim() !== '' ? value.trim() : fallback,
    parse: text => {
      const trimmed = text.trim()
      return trimmed === '' ? { kind: 'clear' } : { kind: 'set', value: trimmed }
    },
  }
}

export function createModeForm(scope: SettingsFormScope<SettingsValue>) {
  const model = new SettingsFormModel(scope, [
    ...modeDisplayNameFields.map(modeDisplayNameField),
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
    store: model.bind(() => {
      const soloDisplayName = model.field(modeDisplayNameFields[0])
      const leadDisplayName = model.field(modeDisplayNameFields[1])
      const duplicateNames = hasDuplicateModeDisplayNames(soloDisplayName.text, leadDisplayName.text)
      const shell = model.shell()
      return {
        shell: duplicateNames ? { ...shell, invalid: true } : shell,
        modeNames: effectiveModeDisplayNames(scope.getSnapshot().value),
        soloDisplayName: duplicateNames ? { ...soloDisplayName, invalid: true } : soloDisplayName,
        leadDisplayName: duplicateNames ? { ...leadDisplayName, invalid: true } : leadDisplayName,
        soloPromptPreset: model.field(modeFields[0]),
        leadPromptPreset: model.field(modeFields[1]),
        notesWordLimit: model.field('notesWordLimit'),
        subagentModel: model.field('subagentModel'),
        webSearch: model.field('webSearch'),
        webFetch: model.field('webFetch'),
        speakUp: model.field('speakUp'),
        speakUpSteps: model.field('speakUpSteps'),
      }
    }),
    actions: {
      ...actions,
      save() {
        if (hasDuplicateModeDisplayNames(
          model.field(modeDisplayNameFields[0]).text,
          model.field(modeDisplayNameFields[1]).text,
        )) return
        actions.save()
      },
      setSwitch(field: SwitchField, enabled: boolean) {
        const { base, user, value } = scope.getSnapshot()
        if (field === 'speakUp' && !enabled && model.field('speakUpSteps').invalid) {
          // A disabled input cannot be corrected. Keep valid drafts and revert only invalid ones.
          if (value) actions.edit('speakUpSteps', String(value.speakUpSteps))
          else actions.resetField('speakUpSteps')
        }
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
