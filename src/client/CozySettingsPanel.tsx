import { useEffect, useId, useState } from 'react'
import { Button, IconChevronDownOutlineRegular, Input, Menu, Modal, SegmentedControl, SegmentedTabs, SettingsForm, SettingsValueField, Switch, Tag, type SettingsFieldState } from '@deepseek-ai/dsh-client-ui-primitives'
import type { ModelProviderGroup } from '@deepseek-ai/dsh-api-remotes/client'
import type { ConfigFormSnapshot } from '@deepseek-ai/dsh-client-ui-settings/client'
import type { InjectFace, PropsLocale } from '@deepseek-ai/dsh-client-ui-slots'
import type { SnapshotStore } from '@deepseek-ai/dsh-client-store'
import { builtinPromptPresets } from '../prompt.ts'
import type { PresetCopy, PresetInput, PresetRemote } from '../presets-contract.ts'
import { decodeModel, type CozyModeFormActions, type CozyModeFormState } from './mode-form.ts'
import { modeDefaults, modeFields, modeLabels, referencedBy, removeCopy, type ModeField, type Mutate, type SettingsValue } from './settings.ts'
import css from './CozySettingsPanel.module.css'

export interface CatalogState { groups: readonly ModelProviderGroup[]; unavailable: boolean }
interface Face {
  hooks: { cozyModeForm: SnapshotStore<CozyModeFormState>; cozyCatalog: SnapshotStore<CatalogState> }
  mode: CozyModeFormActions
  readConfig(): ConfigFormSnapshot<SettingsValue>
  mutate: Mutate
  refreshCatalog(): Promise<void>
  listPresets: PresetRemote['list']
  copyPreset: PresetRemote['copy']
  savePreset: PresetRemote['save']
  removePreset: PresetRemote['deleteCopy']
}
type Locale = PropsLocale<'error0function.cozyPreset'>
export type CozySettingsProps = InjectFace<Face> & Locale
type Preset = { id: string; name: string; sections: PresetInput['sections']; builtin?: true }
type Option = { id: string; label: string }
const agentFields = {
  main: ['workingStyleMain', 'collaborationMain', 'delegationPolicy', 'notesInstructionMain', 'speakUpPrompt'],
  child: ['workingStyleSubagent', 'collaborationSubagent', 'notesInstructionSubagent'],
} as const satisfies Record<string, readonly (keyof PresetInput['sections'])[]>
type AgentKind = keyof typeof agentFields
type PromptSection = keyof PresetInput['sections']

function Choice({ label, options, value, placeholder, disabled, describedBy, onChange }: {
  label: string; options: readonly Option[]; value: string; placeholder: string; disabled?: boolean
  describedBy?: string; onChange(value: string): void
}) {
  const [open, setOpen] = useState(false)
  const text = options.find(option => option.id === value)?.label ?? placeholder
  return <Menu open={open && !disabled} onClose={() => setOpen(false)} selectedId={value} items={options}
    onSelect={id => { onChange(id); setOpen(false) }} minWidthFromAnchor align="start"
    anchor={<button type="button" className={css.selector} disabled={disabled} aria-label={`${label}: ${text}`}
      aria-describedby={describedBy} aria-haspopup="menu" aria-expanded={open && !disabled} onClick={() => setOpen(!open)}>
      <span className={css.choiceText}>{text}</span><IconChevronDownOutlineRegular aria-hidden="true" className={css.choiceIcon} size={16} />
    </button>} />
}

function ChoiceField({ label, hint, ...choice }: Omit<Parameters<typeof Choice>[0], 'describedBy'> & { hint: string }) {
  const id = useId()
  return <div className={css.modeField}>
    <span className={css.modeFieldTitle}>{label}</span>
    <Choice {...choice} label={label} describedBy={id} />
    <p className={css.modeHint} id={id}>{hint}</p>
  </div>
}

function SwitchField({ label, hint, field, disabled, overriddenLabel, resetLabel, onChange, onReset }: {
  label: string; hint: string; field: SettingsFieldState; disabled: boolean; overriddenLabel: string; resetLabel: string
  onChange(checked: boolean): void; onReset(): void
}) {
  const id = useId()
  return <div className={css.switchField} role="group" aria-labelledby={`${id}-label`}>
    <div className={css.switchCopy}>
      <span className={css.modeFieldTitle} id={`${id}-label`}>{label}</span>
      <p className={css.modeHint} id={id}>{hint}</p>
    </div>
    <div className={css.switchActions}>
      {field.overridden && <>
        <Tag tone="neutral">{overriddenLabel}</Tag>
        <Button variant="ghost" size="sm" disabled={disabled} onClick={onReset}>{resetLabel}</Button>
      </>}
      <Switch checked={field.text !== 'false'} label={label} describedBy={id} disabled={disabled} onChange={onChange} />
    </div>
  </div>
}

function ModeSettings({ props, presets }: { props: CozySettingsProps; presets: readonly Preset[] }) {
  const { t, mode } = props
  const fields = props.useCozyModeForm(value => value)
  const catalog = props.useCozyCatalog(value => value)
  const id = useId()
  const disabled = !fields.shell.writable || fields.shell.saving
  const choice = decodeModel(fields.subagentModel.text)
  const selected = choice === null ? 'follow' : 'override'
  const provider = catalog.groups.find(group => group.id === choice?.provider)
  const efforts = provider?.models.find(entry => entry.id === choice?.model)?.reasoning?.efforts ?? []
  const edit = (next: SettingsValue['subagentModel']) => mode.edit('subagentModel', JSON.stringify(next))
  const preserve = (options: Option[], value: string) => !value || options.some(item => item.id === value)
    ? options : [{ id: value, label: value }, ...options]
  const presetOptions = presets.map(({ id, name }) => ({ id, label: name }))
  return <div className={css.modeForm}>
    <SettingsForm state={fields.shell} onSave={mode.save} onDiscard={mode.discard} labels={{
      unavailable: t('loading'), readOnly: t('unavailable'), saveFailed: t('modeSaveFailed'), save: t('save'), saving: t('saving'),
    }}>
      <section className={css.modeSection} aria-labelledby={`${id}-presets`}>
        <h3 id={`${id}-presets`} className={css.sectionTitle}>{t('preset')}</h3>
        {modeFields.map(field => <ChoiceField key={field} label={t(modeLabels[field])} hint={t(`${modeLabels[field]}Hint`)}
          options={presetOptions} value={presetOptions.some(preset => preset.id === fields[field].text) ? fields[field].text : modeDefaults[field]}
          placeholder={t('preset')} disabled={disabled} onChange={value => mode.edit(field, value)} />)}
      </section>
      <section className={css.modeSection} aria-labelledby={`${id}-model`}>
        <h3 id={`${id}-model`} className={css.sectionTitle}>{t('model')}</h3>
        <div className={css.modeField}>
          <SegmentedControl id={id} value={selected} label={t('model')} disabled={disabled}
            options={[{ value: 'follow', label: t('follow') }, { value: 'override', label: t('specify') }]}
            onChange={value => edit(value === 'follow' ? null : { provider: '', model: '' })} />
          <p className={css.modeHint} id={`${id}-model-hint`}>{t('modelHint')}</p>
        </div>
        <div id={`${id}-${selected}-panel`} role="tabpanel" aria-labelledby={`${id}-${selected}`} aria-describedby={`${id}-model-hint`}
          className={choice ? css.modelFields : undefined}>
          {choice && <>
            {catalog.unavailable && <div className={css.actions}><span role="status">{t('catalogFailed')}</span>
              <Button variant="ghost" onClick={() => void props.refreshCatalog()}>{t('retry')}</Button></div>}
            <ChoiceField label={t('provider')} hint={t('providerHint')} placeholder={t('chooseProvider')} value={choice.provider} disabled={disabled}
              options={preserve(catalog.groups.map(group => ({ id: group.id, label: group.name })), choice.provider)}
              onChange={id => edit({ provider: id, model: '' })} />
            <ChoiceField label={t('modelName')} hint={t('modelNameHint')} placeholder={t('chooseModel')} value={choice.model}
              disabled={disabled || !choice.provider} options={preserve(provider?.models.map(model => ({ id: model.id, label: model.name })) ?? [], choice.model)}
              onChange={id => edit({ provider: choice.provider, model: id })} />
            <ChoiceField label={t('effort')} hint={t('effortHint')} placeholder={t('defaultEffort')} value={choice.reasoningEffort ?? ''}
              options={[{ id: 'default', label: t('defaultEffort') }, ...preserve(efforts.map(effort => ({ id: effort.id, label: effort.name })), choice.reasoningEffort ?? '')]}
              disabled={disabled || (!efforts.length && !choice.reasoningEffort)}
              onChange={id => edit({ provider: choice.provider, model: choice.model, ...(id === 'default' ? {} : { reasoningEffort: id }) })} />
          </>}
        </div>
      </section>
      <section className={css.modeSection} aria-labelledby={`${id}-web-tools`} aria-describedby={`${id}-web-tools-hint`}>
        <h3 id={`${id}-web-tools`} className={css.sectionTitle}>{t('sectionWebTools')}</h3>
        <p className={`${css.modeHint} ${css.sectionHint}`} id={`${id}-web-tools-hint`}>{t('webToolsHint')}</p>
        <SwitchField label={t('fieldWebSearch')} hint={t('hintWebSearch')} field={fields.webSearch} disabled={disabled}
          overriddenLabel={t('overridden')} resetLabel={t('reset')}
          onChange={checked => mode.setSwitch('webSearch', checked)} onReset={() => mode.resetField('webSearch')} />
        <SwitchField label={t('fieldWebFetch')} hint={t('hintWebFetch')} field={fields.webFetch} disabled={disabled}
          overriddenLabel={t('overridden')} resetLabel={t('reset')}
          onChange={checked => mode.setSwitch('webFetch', checked)} onReset={() => mode.resetField('webFetch')} />
      </section>
      <section className={css.modeSection}>
        <SwitchField label={t('speakUp')} hint={t('speakUpHint')} field={fields.speakUp} disabled={disabled}
          overriddenLabel={t('overridden')} resetLabel={t('reset')}
          onChange={checked => mode.setSwitch('speakUp', checked)} onReset={() => mode.resetField('speakUp')} />
        <SettingsValueField id={`${id}-speak-up-steps`} label={t('speakUpSteps')} hint={t('speakUpStepsHint')} numeric {...fields.speakUpSteps}
          overriddenLabel={t('overridden')} resetLabel={t('reset')} invalidLabel={t('invalidLimit')} disabled={disabled}
          onEdit={value => mode.edit('speakUpSteps', value)} onReset={() => mode.resetField('speakUpSteps')} />
      </section>
      <section className={`${css.modeSection} ${css.modeNotes}`} aria-labelledby={`${id}-notes`}>
        <h3 id={`${id}-notes`} className={css.sectionTitle}>{t('sessionNotes')}</h3>
        <SettingsValueField id={`${id}-word-limit`} label={t('wordLimit')} hint={t('wordLimitHint')} numeric {...fields.notesWordLimit}
          overriddenLabel={t('overridden')} resetLabel={t('reset')} invalidLabel={t('invalidLimit')} disabled={disabled}
          onEdit={value => mode.edit('notesWordLimit', value)} onReset={() => mode.resetField('notesWordLimit')} />
      </section>
    </SettingsForm>
  </div>
}

function unwrap<T>(result: { ok: true; value: T } | { ok: false; error: unknown }): T {
  if (!result.ok) throw result.error
  return result.value
}

export function Settings(props: CozySettingsProps) {
  const { t, listPresets, refreshCatalog } = props
  const id = useId()
  const [tab, setTab] = useState<'mode' | 'library'>('mode')
  const [copies, setCopies] = useState<PresetCopy[]>()
  const [loadFailed, setLoadFailed] = useState(false)
  const [retry, setRetry] = useState(0)
  useEffect(() => {
    let active = true
    void listPresets().then(unwrap).then(value => { if (active) setCopies(value) }, () => { if (active) setLoadFailed(true) })
    return () => { active = false }
  }, [listPresets, retry])
  useEffect(() => { void refreshCatalog() }, [refreshCatalog])
  const presets: Preset[] = [
    { id: modeDefaults.soloPromptPreset, name: t('soloDefault'), sections: builtinPromptPresets[modeDefaults.soloPromptPreset], builtin: true },
    { id: modeDefaults.leadPromptPreset, name: t('leadDefault'), sections: builtinPromptPresets[modeDefaults.leadPromptPreset], builtin: true },
    ...copies ?? [],
  ]
  return <div className={css.panel}>
    <SegmentedTabs label={t('settings')} value={tab} onChange={setTab} items={[
      { value: 'mode', label: t('modeSettings'), id: `${id}-mode`, panelId: `${id}-mode-panel` },
      { value: 'library', label: t('library'), id: `${id}-library`, panelId: `${id}-library-panel` },
    ]} />
    <div role="tabpanel" id={`${id}-mode-panel`} aria-labelledby={`${id}-mode`} hidden={tab !== 'mode'}>
      {tab === 'mode' && <ModeSettings props={props} presets={presets} />}
    </div>
    <div role="tabpanel" id={`${id}-library-panel`} aria-labelledby={`${id}-library`} hidden={tab !== 'library'}>
      {tab === 'library' && <Library props={props} presets={presets} copies={copies} setCopies={setCopies} loadFailed={loadFailed}
        retry={() => { setLoadFailed(false); setRetry(value => value + 1) }} />}
    </div>
  </div>
}

function Library({ props, presets, copies, setCopies, loadFailed, retry }: {
  props: CozySettingsProps; presets: readonly Preset[]; copies?: PresetCopy[];
  setCopies: React.Dispatch<React.SetStateAction<PresetCopy[] | undefined>>; loadFailed: boolean; retry(): void
}) {
  const { t } = props
  const id = useId()
  const [kind, setKind] = useState<AgentKind>('main')
  const [sections, setSections] = useState<Record<AgentKind, PromptSection>>({ main: agentFields.main[0], child: agentFields.child[0] })
  const [selected, setSelected] = useState<string>(modeDefaults.soloPromptPreset)
  const [draft, setDraft] = useState<PresetInput>()
  const [confirmation, setConfirmation] = useState<readonly ModeField[]>()
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<'saveFailed' | 'removeFailed'>()
  const current = presets.find(preset => preset.id === selected) ?? presets[0]!
  const editor = draft ?? current
  const section = sections[kind]
  const updateCopy = (copy: PresetCopy) => {
    setCopies(previous => [...(previous ?? []).filter(entry => entry.id !== copy.id), copy])
    setSelected(copy.id)
    setDraft(undefined)
  }
  const run = async (operation: () => Promise<void>, failure: 'saveFailed' | 'removeFailed' = 'saveFailed') => {
    setBusy(true); setError(undefined)
    try { await operation() } catch (_error) { setError(failure) } finally { setBusy(false) }
  }
  const copy = () => void run(async () => updateCopy(unwrap(await props.copyPreset(current.id, t('copyName', { name: current.name })))))
  const remove = () => {
    if (!confirmation) return
    void run(async () => {
      await removeCopy(current.id, confirmation, props.readConfig(), props.mutate, props.removePreset)
      setCopies(previous => previous?.filter(preset => preset.id !== current.id))
      setSelected(modeDefaults.soloPromptPreset); setConfirmation(undefined); setDraft(undefined)
    }, 'removeFailed')
  }
  return <div className={css.library}>
    {!copies && (loadFailed ? <div className={css.actions}><span role="alert">{t('loadFailed')}</span>
      <Button variant="ghost" onClick={retry}>{t('retry')}</Button></div> : <span role="status">{t('loading')}</span>)}
    <div className={css.libraryBar}>
      <Choice label={t('preset')} value={current.id} placeholder={t('preset')} disabled={busy || !!draft}
        options={presets.map(preset => ({ id: preset.id, label: preset.name }))} onChange={value => {
          setSelected(value); setError(undefined); setKind('main')
          setSections({ main: agentFields.main[0], child: agentFields.child[0] })
        }} />
      <div className={css.actions}>
        <Button variant="outline" disabled={busy || !copies || !!draft} onClick={copy}>{t('copy')}</Button>
        {!current.builtin && <Button variant="outline" disabled={busy || !!draft} onClick={() => {
          setError(undefined); setConfirmation(referencedBy(props.readConfig().value, current.id))
        }}>{t('remove')}</Button>}
      </div>
    </div>
    {current.builtin && <p className={css.hint}>{t('readOnlyPreset')}</p>}
    {copies?.length === 0 && <p className={css.hint}>{t('emptyLibrary')}</p>}
    {error && confirmation === undefined && !draft && <p className={css.error} role="alert">{t(error)}</p>}
    {current.builtin ? <h3 className={css.sectionTitle}>{current.name}</h3> : (
      <label className={css.editorField}><span className={css.fieldTitle}>{t('name')}</span>
        <Input value={editor.name} disabled={busy}
          onChange={event => setDraft({ name: event.target.value, sections: editor.sections })} />
      </label>
    )}
    <SegmentedControl id={id} value={kind} label={t('agentEditor')} onChange={setKind} className={css.agentTabs}
      options={[{ value: 'main', label: t('mainAgent') }, { value: 'child', label: t('childAgent') }]} />
    <div className={css.libraryGrid} role="tabpanel" id={`${id}-${kind}-panel`} aria-labelledby={`${id}-${kind}`}>
      <div className={css.sectionIndex} role="group" aria-label={t('agentEditor')}>
        {agentFields[kind].map(field => <button type="button" className={css.sectionButton} key={field}
          aria-pressed={section === field} onClick={() => setSections(previous => ({ ...previous, [kind]: field }))}>
          {t(field)}
        </button>)}
      </div>
      <div className={current.builtin ? `${css.editorField} ${css.readOnlyEditor}` : css.editorField}>
        <label className={css.fieldTitle} htmlFor={`${id}-text`}>{t(section)}</label>
        <p className={css.hint} id={`${id}-section-hint`}>{t(`${section}Hint`)}</p>
        {!current.builtin && <p className={css.hint} id={`${id}-prompt-trust`}>{t('promptTrustHint')}</p>}
        <textarea id={`${id}-text`} aria-describedby={current.builtin ? `${id}-section-hint` : `${id}-section-hint ${id}-prompt-trust`}
          className={css.prompt} key={section} lang="en" rows={3}
          value={editor.sections[section]} readOnly={current.builtin === true} disabled={busy}
          onChange={event => setDraft({ name: editor.name, sections: { ...editor.sections, [section]: event.target.value } })} />
      </div>
    </div>
    {draft && <div className={css.libraryFooter} role="group" aria-labelledby={`${id}-draft`}>
      <div className={css.footerCopy}>
        <p className={css.hint} id={`${id}-draft`}>{t('presetDraft')}</p>
        {error && <p className={css.error} role="alert">{t(error)}</p>}
      </div>
      <div className={css.actions}>
        <Button variant="primary" disabled={!draft.name.trim() || busy} onClick={() => {
          void run(async () => updateCopy(unwrap(await props.savePreset(current.id, draft))))
        }}>{t(busy ? 'saving' : 'save')}</Button>
        <Button variant="ghost" disabled={busy} onClick={() => { setDraft(undefined); setError(undefined) }}>{t('discard')}</Button>
      </div>
    </div>}
    <Modal open={confirmation !== undefined} title={t('confirm')} closeLabel={t('close')} tone="warning"
      onClose={() => { if (!busy) setConfirmation(undefined) }} footer={<>
        <Button variant="outline" disabled={busy} data-modal-autofocus onClick={() => setConfirmation(undefined)}>{t('cancel')}</Button>
        <Button variant="primary" disabled={busy} onClick={remove}>{t('remove')}</Button>
      </>}>
      {!!confirmation?.length && <><p>{t('fallback')}</p><ul>{confirmation.map(mode => <li key={mode}>{t(modeLabels[mode])}</li>)}</ul></>}
      {error && <p className={css.error} role="alert">{t(error)}</p>}
    </Modal>
  </div>
}
