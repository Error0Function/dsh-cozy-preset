// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react"
import { afterEach, describe, expect, it, vi } from "vitest"
import { useSyncExternalStore } from "react"
import { createSnapshotStore, type SnapshotStore } from "@deepseek-ai/dsh-client-store"
import type { ConfigFormSnapshot } from "@deepseek-ai/dsh-client-ui-settings/client"
import en from "../locale/en.json" with { type: "json" }
import zh from "../locale/zh.json" with { type: "json" }
import { Settings, type CozySettingsProps } from "../src/client/CozySettingsPanel.tsx"
import { CozyNotice, type CozyNoticeItem, type CozyNoticeProps } from "../src/client/CozyNotice.tsx"
import { createModeForm } from "../src/client/mode-form.ts"
import { modeDefaults, type SettingsValue } from "../src/client/settings.ts"
import { builtinPromptPresets } from "../src/prompt.ts"
import type { PresetCopy } from "../src/presets-contract.ts"

afterEach(cleanup)

const translate = (locale: typeof en): CozySettingsProps["t"] => (key, values) => {
  const text = locale[key as keyof typeof locale]
  return (typeof text === "string" ? text : key)
    .replace(/{([^}]+)}/g, (_, name: string) => String(values?.[name] ?? `{${name}}`))
}
const t = translate(en)
const useSelector = <T,>(store: SnapshotStore<T>) => <S,>(select: (snapshot: T) => S) =>
  select(useSyncExternalStore(store.subscribe, store.getSnapshot))
const ok = <T,>(value: T) => ({ ok: true as const, value })
const copy: PresetCopy = { id: "70fd4e90-8495-4a05-9add-6c0b78daf993", name: "My prompt", sections: builtinPromptPresets[modeDefaults.soloPromptPreset] }

function mount({ copies = [], value = {}, user = {}, defaults = {}, locale = en }: {
  copies?: PresetCopy[]; value?: Partial<SettingsValue>; user?: Partial<SettingsValue>;
  defaults?: Partial<SettingsValue>; locale?: typeof en;
} = {}) {
  const base: SettingsValue = { ...modeDefaults, subagentModel: null, notesWordLimit: 800, speakUp: true, speakUpSteps: 16, ...defaults }
  const form = createSnapshotStore<ConfigFormSnapshot<SettingsValue>>({
    status: "ready", value: { ...base, ...value, ...user }, base, user, revision: 3, writable: true,
  })
  const mutate = vi.fn<CozySettingsProps["mutate"]>(async operations => {
    const snapshot = form.getSnapshot()
    const nextUser = { ...snapshot.user as Record<string, unknown> }
    for (const operation of operations) {
      const [field] = operation.path
      if (field === undefined || operation.path.length !== 1) throw new Error("Expected a top-level settings edit")
      if (operation.op === "set") nextUser[field] = operation.value
      else delete nextUser[field]
    }
    form.set({ ...snapshot, value: { ...base, ...value, ...nextUser }, user: nextUser, revision: (snapshot.revision ?? 0) + 1 })
    return true
  })
  const controller = createModeForm({ getSnapshot: form.getSnapshot, subscribe: form.subscribe, mutate })
  const catalog = createSnapshotStore({ groups: [], unavailable: false })
  const props: CozySettingsProps = {
    t: translate(locale), mode: controller.actions, useCozyModeForm: useSelector(controller.store), useCozyCatalog: useSelector(catalog),
    readConfig: form.getSnapshot, mutate, refreshCatalog: vi.fn(async () => {}),
    listPresets: vi.fn(async () => ok(copies)), copyPreset: vi.fn(async () => ok(copy)),
    savePreset: vi.fn(async (id, input) => ok({ id, ...input })), removePreset: vi.fn(async () => ok(true)),
  }
  render(<Settings {...props} />)
  return { props, mutate }
}

const button = (name: string | RegExp) => screen.getByRole("button", { name })
const showLibrary = () => fireEvent.click(screen.getByRole("tab", { name: en.library }))

describe("Cozy settings", () => {
  it("shows the live selections and opens model menus only when specified", async () => {
    mount()
    const prompts = screen.getByRole("region", { name: en.preset })
    const model = screen.getByRole("region", { name: en.model })
    const notes = screen.getByRole("region", { name: en.sessionNotes })
    expect(within(prompts).getByRole("button", { name: /Cozy Solo: Cozy Solo default/, description: en.soloHint })).toBeTruthy()
    expect(within(prompts).getByRole("button", { name: /Cozy Lead: Cozy Lead default/, description: en.leadHint })).toBeTruthy()
    expect(within(model).getByText(en.modelHint)).toBeTruthy()
    expect(within(notes).getByRole("textbox", { name: en.wordLimit, description: en.wordLimitHint })).toHaveProperty("value", "800")
    expect(screen.queryByRole("button", { name: /Provider:/ })).toBeNull()
    fireEvent.click(screen.getByRole("tab", { name: en.specify }))
    expect(within(model).getByRole("button", { name: /Provider:/, description: en.providerHint })).toBeTruthy()
    expect(within(model).getByText(en.modelNameHint)).toBeTruthy()
    expect(within(model).getByText(en.effortHint)).toBeTruthy()
    expect(button(/^Model:/)).toHaveProperty("disabled", true)
    expect(button(/^Reasoning effort:/)).toHaveProperty("disabled", true)
    await waitFor(() => expect(button(en.save)).toHaveProperty("disabled", true))
  })

  it.each([
    { path: "webSearch", label: en.fieldWebSearch, other: en.fieldWebFetch, hint: en.hintWebSearch },
    { path: "webFetch", label: en.fieldWebFetch, other: en.fieldWebSearch, hint: en.hintWebFetch },
  ])("saves $path independently", async ({ path, label, other, hint }) => {
    const { mutate } = mount()
    const tools = within(screen.getByRole("region", { name: en.sectionWebTools, description: en.webToolsHint }))
    const toggle = tools.getByRole("switch", { name: label, description: hint })
    const otherToggle = tools.getByRole("switch", { name: other })
    expect(toggle.getAttribute("aria-checked")).toBe("true")
    expect(otherToggle.getAttribute("aria-checked")).toBe("true")
    expect(button(en.save)).toHaveProperty("disabled", true)

    fireEvent.click(toggle)
    expect(toggle.getAttribute("aria-checked")).toBe("false")
    expect(otherToggle.getAttribute("aria-checked")).toBe("true")
    expect(button(en.save)).toHaveProperty("disabled", false)
    expect(mutate).not.toHaveBeenCalled()

    fireEvent.click(button(en.save))
    await waitFor(() => expect(button(en.save)).toHaveProperty("disabled", true))
    expect(toggle.getAttribute("aria-checked")).toBe("false")
    expect(mutate).toHaveBeenCalledExactlyOnceWith([{ op: "set", path: [path], value: false }], 3)
  })

  it.each([
    { path: "webSearch" as const, locale: en, label: en.fieldWebSearch, base: true },
    { path: "webFetch" as const, locale: zh, label: zh.fieldWebFetch, base: false },
  ])("resets a stored $path override to the inherited value", async ({ path, locale, label, base }) => {
    const { mutate } = mount({ locale, user: { [path]: !base }, defaults: { [path]: base } })
    const row = within(screen.getByRole("group", { name: label }))
    const toggle = row.getByRole("switch", { name: label })
    expect(toggle.getAttribute("aria-checked")).toBe(String(!base))
    expect(row.getByText(locale.overridden)).toBeTruthy()

    fireEvent.click(row.getByRole("button", { name: locale.reset }))
    expect(toggle.getAttribute("aria-checked")).toBe(String(base))
    expect(row.queryByText(locale.overridden)).toBeNull()
    expect(mutate).not.toHaveBeenCalled()

    fireEvent.click(button(locale.save))
    await waitFor(() => expect(button(locale.save)).toHaveProperty("disabled", true))
    expect(toggle.getAttribute("aria-checked")).toBe(String(base))
    expect(row.queryByRole("button", { name: locale.reset })).toBeNull()
    expect(mutate).toHaveBeenCalledExactlyOnceWith([{ op: "unset", path: [path] }], 3)
  })

  it("drops the override preview when an unstored switch returns to its default", async () => {
    const { mutate } = mount()
    const search = within(screen.getByRole("group", { name: en.fieldWebSearch }))
    const toggle = search.getByRole("switch", { name: en.fieldWebSearch })
    fireEvent.click(toggle)
    expect(search.getByText(en.overridden)).toBeTruthy()
    fireEvent.click(toggle)
    expect(toggle.getAttribute("aria-checked")).toBe("true")
    expect(search.queryByText(en.overridden)).toBeNull()
    expect(search.queryByRole("button", { name: en.reset })).toBeNull()
    expect(button(en.save)).toHaveProperty("disabled", true)

    fireEvent.click(screen.getByRole("switch", { name: en.fieldWebFetch }))
    fireEvent.click(toggle)
    fireEvent.click(toggle)
    fireEvent.click(button(en.save))
    await waitFor(() => expect(button(en.save)).toHaveProperty("disabled", true))
    expect(mutate).toHaveBeenCalledExactlyOnceWith([{ op: "set", path: ["webFetch"], value: false }], 3)
  })

  it("stages edits and shows a save failure without losing the draft", async () => {
    const { mutate } = mount()
    mutate.mockResolvedValueOnce(false)
    const limit = screen.getByLabelText(en.wordLimit)
    fireEvent.change(limit, { target: { value: "1200" } })
    expect(mutate).not.toHaveBeenCalled()
    fireEvent.click(button(en.save))
    expect(await screen.findByText(en.modeSaveFailed)).toBeTruthy()
    expect(limit).toHaveProperty("value", "1200")
    expect(mutate.mock.calls[0]?.[0]).toEqual([{ op: "set", path: ["notesWordLimit"], value: 1200 }])
    showLibrary()
    await screen.findByText(en.emptyLibrary)
    fireEvent.click(screen.getByRole("tab", { name: en.modeSettings }))
    expect(screen.getByLabelText(en.wordLimit)).toHaveProperty("value", "800")
  })

  it.each([en, zh])("validates and saves the Speak up setting and step count", async locale => {
    const { mutate } = mount({ locale })
    const toggle = screen.getByRole("switch", { name: locale.speakUp, description: locale.speakUpHint })
    const count = screen.getByRole("textbox", { name: locale.speakUpSteps, description: locale.speakUpStepsHint })
    expect(toggle.getAttribute("aria-checked")).toBe("true")
    expect(count).toHaveProperty("value", "16")
    fireEvent.click(toggle)
    expect(toggle.getAttribute("aria-checked")).toBe("false")
    fireEvent.change(count, { target: { value: "0" } })
    expect(button(locale.save)).toHaveProperty("disabled", true)
    fireEvent.change(count, { target: { value: "3" } })
    expect(mutate).not.toHaveBeenCalled()
    fireEvent.click(button(locale.save))
    await waitFor(() => expect(button(locale.save)).toHaveProperty("disabled", true))
    expect(mutate).toHaveBeenCalledExactlyOnceWith([
      { op: "set", path: ["speakUp"], value: false },
      { op: "set", path: ["speakUpSteps"], value: 3 },
    ], 3)
  })

  it("shows one read-only built-in section at a time and preserves custom edits across sections", async () => {
    const { props } = mount()
    showLibrary()
    expect(await screen.findByText(en.emptyLibrary)).toBeTruthy()
    expect(screen.getByText(en.readOnlyPreset)).toBeTruthy()
    expect(screen.queryByText(en.promptTrustHint)).toBeNull()
    expect(screen.getByRole("heading", { name: en.soloDefault })).toBeTruthy()
    expect(screen.queryByRole("textbox", { name: en.name })).toBeNull()
    const index = () => screen.getByRole("group", { name: en.agentEditor })
    const section = (name: string) => within(index()).getByRole("button", { name })
    const editor = (name: string) => screen.getByRole("textbox", { name })
    expect(within(index()).getAllByRole("button")).toHaveLength(5)
    expect(editor(en.workingStyleMain)).toHaveProperty("readOnly", true)
    fireEvent.click(section(en.speakUpPrompt))
    expect(screen.getByRole("textbox", { name: en.speakUpPrompt, description: en.speakUpPromptHint })).toHaveProperty("readOnly", true)
    expect(editor(en.speakUpPrompt)).toHaveProperty("value", copy.sections.speakUpPrompt)
    fireEvent.click(section(en.delegationPolicy))
    expect(section(en.delegationPolicy).getAttribute("aria-pressed")).toBe("true")
    expect(screen.getAllByRole("textbox")).toHaveLength(1)
    expect(editor(en.delegationPolicy)).toHaveProperty("readOnly", true)
    fireEvent.click(screen.getByRole("tab", { name: en.childAgent }))
    expect(within(index()).getAllByRole("button")).toHaveLength(3)
    expect(screen.queryByRole("textbox", { name: en.delegationPolicy })).toBeNull()
    expect(editor(en.workingStyleSubagent)).toHaveProperty("readOnly", true)
    fireEvent.click(button(en.copy))
    await screen.findByRole("button", { name: /Prompt preset: My prompt/ })
    expect(editor(en.name)).toHaveProperty("value", copy.name)
    expect(screen.queryByRole("button", { name: en.save })).toBeNull()
    fireEvent.click(section(en.collaborationSubagent))
    expect(screen.getByRole("textbox", {
      name: en.collaborationSubagent, description: `${en.collaborationSubagentHint} ${en.promptTrustHint}`,
    })).toHaveProperty("readOnly", false)
    fireEvent.change(editor(en.collaborationSubagent), { target: { value: "Updated prompt" } })
    const draftBar = () => screen.getByRole("group", { name: en.presetDraft })
    expect(within(draftBar()).getByText(en.presetDraft)).toBeTruthy()
    expect(within(draftBar()).getByRole("button", { name: en.discard })).toBeTruthy()
    fireEvent.click(screen.getByRole("tab", { name: en.mainAgent }))
    expect(editor(en.delegationPolicy)).toHaveProperty("value", copy.sections.delegationPolicy)
    fireEvent.click(section(en.speakUpPrompt))
    fireEvent.change(editor(en.speakUpPrompt), { target: { value: "Updated {{steps}}" } })
    fireEvent.click(screen.getByRole("tab", { name: en.childAgent }))
    expect(editor(en.collaborationSubagent)).toHaveProperty("value", "Updated prompt")
    fireEvent.click(within(draftBar()).getByRole("button", { name: en.save }))
    await waitFor(() => expect(screen.queryByRole("group", { name: en.presetDraft })).toBeNull())
    expect(props.savePreset).toHaveBeenCalledWith(copy.id, {
      name: copy.name, sections: { ...copy.sections, collaborationSubagent: "Updated prompt", speakUpPrompt: "Updated {{steps}}" },
    })
    fireEvent.change(editor(en.collaborationSubagent), { target: { value: "Unsaved" } })
    fireEvent.click(within(draftBar()).getByRole("button", { name: en.discard }))
    expect(editor(en.collaborationSubagent)).toHaveProperty("value", "Updated prompt")
    expect(screen.queryByRole("group", { name: en.presetDraft })).toBeNull()
  })

  it("lists affected modes before deleting a referenced copy", async () => {
    const { props, mutate } = mount({ copies: [copy], value: { soloPromptPreset: copy.id, leadPromptPreset: copy.id } })
    showLibrary()
    fireEvent.click(button(/Prompt preset:/))
    fireEvent.click(await screen.findByText(copy.name, { exact: true }))
    fireEvent.click(button(en.remove))
    const dialog = await screen.findByRole("dialog", { name: en.confirm })
    expect(within(dialog).getByText(en.solo)).toBeTruthy()
    expect(within(dialog).getByText(en.lead)).toBeTruthy()
    expect(props.removePreset).not.toHaveBeenCalled()
    fireEvent.click(within(dialog).getByRole("button", { name: en.remove }))
    await waitFor(() => expect(props.removePreset).toHaveBeenCalledWith(copy.id))
    expect(mutate).toHaveBeenCalledWith([
      { op: "set", path: ["soloPromptPreset"], value: modeDefaults.soloPromptPreset },
      { op: "set", path: ["leadPromptPreset"], value: modeDefaults.leadPromptPreset },
    ], 3)
  })
})

it.each([
  { text: en.creatorOn, success: true },
  { text: en.creatorOff, success: true },
  { text: en.creatorSaveFailed, success: false },
])("shows the exact creator command result: $text", async ({ text, success }) => {
  const notices = createSnapshotStore<readonly CozyNoticeItem[]>([{ kind: "command", id: "creator:1", text, success }])
  const dismissNotice = vi.fn(() => notices.set([]))
  render(<CozyNotice t={t} useCozyNotices={useSelector(notices)} dismissNotice={dismissNotice} />)
  expect(await screen.findByText(text, { exact: true })).toBeTruthy()
  fireEvent.click(button(en.close))
  expect(dismissNotice).toHaveBeenCalledWith("creator:1")
})

it("shows the fallback, affected mode and close-only action in the global notice", async () => {
  const notices = createSnapshotStore<readonly CozyNoticeItem[]>([{ kind: "snippet", id: "1", mode: "lead", tool: "subagent_fork" }])
  const props: CozyNoticeProps = { t, useCozyNotices: useSelector(notices), dismissNotice: vi.fn(() => notices.set([])) }
  render(<CozyNotice {...props} />)
  expect(await screen.findByText(/Cozy Lead:.*subagent_fork.*official tool description unchanged.*If a compatible Cozy update is available/)).toBeTruthy()
  expect(screen.getAllByRole("button")).toHaveLength(1)
  fireEvent.click(button(en.close))
  expect(props.dismissNotice).toHaveBeenCalledWith("1")
})
