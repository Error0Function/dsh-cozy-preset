// @vitest-environment jsdom
import { readFileSync } from "node:fs"
import { resolve } from "node:path"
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
import { loadCatalog } from "../src/client/compatibility.ts"
import { modeDefaults, modeDisplayNameDefaults, type SettingsValue } from "../src/client/settings.ts"
import type { CozyMode } from "../src/mode-names.ts"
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

function mount({ copies = [], value = {}, user = {}, defaults = {}, locale = en, initialCatalog, onRefreshCatalog, snapshot: snapshotOverrides }: {
  copies?: PresetCopy[]; value?: Partial<SettingsValue>; user?: Partial<SettingsValue>;
  defaults?: Partial<SettingsValue>; locale?: typeof en;
  initialCatalog?: { groups: { id: string; name: string; models: { id: string; name: string; reasoning?: { efforts: { id: string; name: string }[] } }[] }[]; unavailable: boolean; failed?: boolean };
  onRefreshCatalog?: (catalog: SnapshotStore<{ groups: { id: string; name: string; models: { id: string; name: string; reasoning?: { efforts: { id: string; name: string }[] } }[] }[]; unavailable: boolean; failed?: boolean }>) => Promise<void>;
  snapshot?: Partial<ConfigFormSnapshot<SettingsValue>>;
} = {}) {
  const base: SettingsValue = {
    ...modeDisplayNameDefaults, ...modeDefaults, subagentModel: null, notesWordLimit: 800, speakUp: true, speakUpSteps: 16, ...defaults,
  }
  const form = createSnapshotStore<ConfigFormSnapshot<SettingsValue>>({
    status: "ready", value: { ...base, ...value, ...user }, base, user, revision: 3, writable: true,
    ...snapshotOverrides,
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
  const catalog = createSnapshotStore(initialCatalog ?? { groups: [], unavailable: false })
  const refreshCatalog = vi.fn(async () => {
    if (onRefreshCatalog) await onRefreshCatalog(catalog)
  })
  const props: CozySettingsProps = {
    t: translate(locale), mode: controller.actions, useCozyModeForm: useSelector(controller.store), useCozyCatalog: useSelector(catalog),
    readConfig: form.getSnapshot, mutate, refreshCatalog,
    listPresets: vi.fn(async () => ok(copies)), copyPreset: vi.fn(async () => ok(copy)),
    savePreset: vi.fn(async (id, input) => ok({ id, ...input })), removePreset: vi.fn(async () => ok(true)),
  }
  const view = render(<Settings {...props} />)
  return { props, mutate, catalog, store: controller.store, unmount: view.unmount }
}

const button = (name: string | RegExp) => screen.getByRole("button", { name })
const showLibrary = () => fireEvent.click(screen.getByRole("tab", { name: en.library }))
const expectNoSaveBar = (locale = en) => {
  expect(screen.queryByRole("group", { name: locale.presetDraft })).toBeNull()
  expect(screen.queryByRole("button", { name: locale.save })).toBeNull()
}
const saveBar = (locale = en) => screen.getByRole("group", { name: locale.presetDraft })

describe("Cozy settings", () => {
  it("keeps en and zh locale keys synchronized", () => {
    expect(Object.keys(zh).sort()).toEqual(Object.keys(en).sort())
  })

  it("shows paired mode controls, live selections, and opens model menus only when specified", async () => {
    mount()
    const modes = screen.getByRole("region", { name: en.sectionModes, description: en.modesHint })
    const model = screen.getByRole("region", { name: en.model })
    const notes = screen.getByRole("region", { name: en.sessionNotes })
    const soloInput = within(modes).getByRole("textbox", { name: en.soloDisplayName, description: en.soloDisplayNameHint })
    const leadInput = within(modes).getByRole("textbox", { name: en.leadDisplayName, description: en.leadDisplayNameHint })
    const soloChoice = within(modes).getByRole("button", { name: new RegExp(`^${t("modePreset", { mode: "Cozy Solo" })}: ${en.soloDefault}$`) })
    const leadChoice = within(modes).getByRole("button", { name: new RegExp(`^${t("modePreset", { mode: "Cozy Lead" })}: ${en.leadDefault}$`) })
    expect(soloInput.closest("div[class*='modeRow']")).toBe(soloChoice.closest("div[class*='modeRow']"))
    expect(leadInput.closest("div[class*='modeRow']")).toBe(leadChoice.closest("div[class*='modeRow']"))
    expect(soloInput.closest("div[class*='modeRow']")).not.toBe(leadInput.closest("div[class*='modeRow']"))
    expect(within(model).getByText(en.modelHint)).toBeTruthy()
    expect(within(notes).getByRole("textbox", { name: en.wordLimit, description: en.wordLimitHint })).toHaveProperty("value", "800")
    expect(screen.queryByRole("button", { name: /Provider:/ })).toBeNull()
    expectNoSaveBar()
    fireEvent.click(screen.getByRole("tab", { name: en.specify }))
    const details = screen.getByRole("tabpanel", { name: en.specify })
    expect(within(details).getByRole("button", { name: /Provider:/ })).toBeTruthy()
    expect(within(details).getByRole("button", { name: /Model:/ })).toHaveProperty("disabled", true)
    expect(within(details).getByRole("button", { name: /Reasoning effort:/, description: en.effortHint })).toHaveProperty("disabled", true)
    expect(within(saveBar()).getByRole("button", { name: en.save })).toHaveProperty("disabled", true)
    expect(within(saveBar()).getByRole("button", { name: en.discard })).toHaveProperty("disabled", false)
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
    expectNoSaveBar()

    fireEvent.click(toggle)
    expect(toggle.getAttribute("aria-checked")).toBe("false")
    expect(otherToggle.getAttribute("aria-checked")).toBe("true")
    expect(within(saveBar()).getByRole("button", { name: en.save })).toHaveProperty("disabled", false)
    expect(mutate).not.toHaveBeenCalled()

    fireEvent.click(button(en.save))
    await waitFor(() => expectNoSaveBar())
    expect(toggle.getAttribute("aria-checked")).toBe("false")
    expect(mutate).toHaveBeenCalledExactlyOnceWith([{ op: "set", path: [path], value: false }], 3)
  })

  it.each([
    { path: "webSearch" as const, locale: en, label: en.fieldWebSearch, base: true },
    { path: "webFetch" as const, locale: zh, label: zh.fieldWebFetch, base: false },
  ])("shows no Overridden badge on any field and resets a stored $path override", async ({ path, locale, label, base }) => {
    const { mutate } = mount({ locale, user: { [path]: !base }, defaults: { [path]: base } })
    expect(screen.queryByText(/overridden|已覆盖/i)).toBeNull()
    const row = within(screen.getByRole("group", { name: label }))
    const toggle = row.getByRole("switch", { name: label })
    expect(toggle.getAttribute("aria-checked")).toBe(String(!base))
    expect(row.getByRole("button", { name: locale.reset })).toBeTruthy()
    expectNoSaveBar(locale)

    fireEvent.click(row.getByRole("button", { name: locale.reset }))
    expect(toggle.getAttribute("aria-checked")).toBe(String(base))
    expect(screen.queryByText(/overridden|已覆盖/i)).toBeNull()
    expect(within(saveBar(locale)).getByText(locale.presetDraft)).toBeTruthy()
    expect(mutate).not.toHaveBeenCalled()

    fireEvent.click(button(locale.save))
    await waitFor(() => expectNoSaveBar(locale))
    expect(toggle.getAttribute("aria-checked")).toBe(String(base))
    expect(row.queryByRole("button", { name: locale.reset })).toBeNull()
    expect(screen.queryByText(/overridden|已覆盖/i)).toBeNull()
    expect(mutate).toHaveBeenCalledExactlyOnceWith([{ op: "unset", path: [path] }], 3)
  })

  it("drops the Reset button when an unstored switch returns to its default", async () => {
    const { mutate } = mount()
    const search = within(screen.getByRole("group", { name: en.fieldWebSearch }))
    const toggle = search.getByRole("switch", { name: en.fieldWebSearch })
    fireEvent.click(toggle)
    expect(search.getByRole("button", { name: en.reset })).toBeTruthy()
    expect(screen.queryByText(/overridden|已覆盖/i)).toBeNull()
    fireEvent.click(toggle)
    expect(toggle.getAttribute("aria-checked")).toBe("true")
    expect(search.queryByRole("button", { name: en.reset })).toBeNull()
    expectNoSaveBar()

    fireEvent.click(screen.getByRole("switch", { name: en.fieldWebFetch }))
    fireEvent.click(toggle)
    fireEvent.click(toggle)
    fireEvent.click(button(en.save))
    await waitFor(() => expectNoSaveBar())
    expect(mutate).toHaveBeenCalledExactlyOnceWith([{ op: "set", path: ["webFetch"], value: false }], 3)
  })

  it("never renders Overridden tags across custom switches, numeric inputs, and display names and keeps module CSS scoped", () => {
    mount({
      locale: en,
      user: { soloDisplayName: "Solo X", webSearch: false, speakUpSteps: 7, notesWordLimit: 500 },
    })
    expect(screen.queryByText(/overridden|已覆盖/i)).toBeNull()
    expect(screen.getAllByRole("button", { name: en.reset })).toHaveLength(4)
    expect(within(screen.getByRole("group", { name: en.fieldWebFetch })).queryByRole("button", { name: en.reset })).toBeNull()
    const cssText = readFileSync(resolve(process.cwd(), "src/client/CozySettingsPanel.module.css"), "utf8")
    expect(cssText).not.toMatch(/:global\b/)
  })

  it("stages edits, shows saving/failed states, supports discard, and preserves drafts across tab switches", async () => {
    let resolveSave!: (value: boolean) => void
    const { mutate, store, unmount } = mount()
    mutate.mockImplementationOnce(() => new Promise(resolve => { resolveSave = resolve }))
    const limit = screen.getByLabelText(en.wordLimit)
    fireEvent.change(limit, { target: { value: "1200" } })
    expect(mutate).not.toHaveBeenCalled()
    expect(within(saveBar()).getByRole("button", { name: en.discard })).toBeTruthy()

    fireEvent.click(button(en.save))
    expect(button(en.saving)).toHaveProperty("disabled", true)
    expect(button(en.discard)).toHaveProperty("disabled", true)
    expect(limit).toHaveProperty("disabled", true)

    resolveSave(false)
    expect(await within(saveBar()).findByRole("alert")).toHaveProperty("textContent", en.modeSaveFailed)
    expect(limit).toHaveProperty("value", "1200")
    expect(mutate.mock.calls[0]?.[0]).toEqual([{ op: "set", path: ["notesWordLimit"], value: 1200 }])

    fireEvent.click(button(en.discard))
    expectNoSaveBar()
    expect(limit).toHaveProperty("value", "800")

    fireEvent.change(limit, { target: { value: "900" } })
    expect(saveBar()).toBeTruthy()
    showLibrary()
    const libraryPanel = within(screen.getByRole("tabpanel", { name: en.library }))
    expect(await libraryPanel.findByText(en.emptyLibrary)).toBeTruthy()
    expectNoSaveBar()
    fireEvent.click(screen.getByRole("tab", { name: en.modeSettings }))
    expect(screen.getByLabelText(en.wordLimit)).toHaveProperty("value", "900")
    expect(saveBar()).toBeTruthy()
    unmount()
    expect(store.getSnapshot().shell.dirty).toBe(false)
  })

  it.each([en, zh])("validates and saves the Speak up setting and disables step input when off without losing the value", async locale => {
    const { mutate } = mount({ locale })
    const toggle = screen.getByRole("switch", { name: locale.speakUp, description: locale.speakUpHint })
    const count = screen.getByRole("textbox", { name: locale.speakUpSteps, description: locale.speakUpStepsHint })
    expect(toggle.getAttribute("aria-checked")).toBe("true")
    expect(count).toHaveProperty("value", "16")
    expect(count).toHaveProperty("disabled", false)
    fireEvent.change(count, { target: { value: "0" } })
    expect(screen.getByText(locale.invalidLimit)).toBeTruthy()
    expect(within(saveBar(locale)).getByRole("button", { name: locale.save })).toHaveProperty("disabled", true)
    fireEvent.change(count, { target: { value: "3" } })
    fireEvent.click(toggle)
    expect(toggle.getAttribute("aria-checked")).toBe("false")
    expect(count).toHaveProperty("disabled", true)
    expect(count).toHaveProperty("value", "3")
    expect(mutate).not.toHaveBeenCalled()
    fireEvent.click(button(locale.save))
    await waitFor(() => expectNoSaveBar(locale))
    expect(count).toHaveProperty("disabled", true)
    expect(count).toHaveProperty("value", "3")
    expect(mutate).toHaveBeenCalledExactlyOnceWith([
      { op: "set", path: ["speakUpSteps"], value: 3 },
      { op: "set", path: ["speakUp"], value: false },
    ], 3)
  })

  it.each([7, undefined])("can save other edits after disabling Speak up with an invalid interval (stored: %s)", async steps => {
    const { mutate } = mount({ user: steps ? { speakUpSteps: steps } : {} })
    const count = screen.getByRole("textbox", { name: en.speakUpSteps })
    fireEvent.change(screen.getByLabelText(en.wordLimit), { target: { value: "900" } })
    fireEvent.change(count, { target: { value: "0" } })
    expect(button(en.save)).toHaveProperty("disabled", true)
    fireEvent.click(screen.getByRole("switch", { name: en.speakUp }))
    expect(count).toHaveProperty("value", String(steps ?? 16))
    expect(count).toHaveProperty("disabled", true)
    fireEvent.click(button(en.save))
    await waitFor(() => expectNoSaveBar())
    expect(mutate).toHaveBeenCalledExactlyOnceWith([
      { op: "set", path: ["notesWordLimit"], value: 900 },
      { op: "set", path: ["speakUp"], value: false },
    ], 3)
  })

  it("preserves stored speakUpSteps when toggling Speak up off and re-enables it when turned back on", async () => {
    const { mutate } = mount({ user: { speakUp: true, speakUpSteps: 7 } })
    const toggle = screen.getByRole("switch", { name: en.speakUp })
    const count = screen.getByRole("textbox", { name: en.speakUpSteps })
    expect(count).toHaveProperty("value", "7")
    fireEvent.click(toggle)
    expect(count).toHaveProperty("disabled", true)
    expect(count).toHaveProperty("value", "7")
    expect(screen.queryByText(/overridden|已覆盖/i)).toBeNull()
    fireEvent.click(button(en.save))
    await waitFor(() => expectNoSaveBar())
    expect(mutate).toHaveBeenCalledExactlyOnceWith([{ op: "set", path: ["speakUp"], value: false }], 3)

    fireEvent.click(toggle)
    expect(count).toHaveProperty("disabled", false)
    expect(count).toHaveProperty("value", "7")
  })

  it.each([en, zh])("customizes mode display names independently, updates paired preset labels dynamically, and rejects identical names", async locale => {
    const { mutate } = mount({ locale })
    const tl = translate(locale)
    const modes = screen.getByRole("region", { name: locale.sectionModes, description: locale.modesHint })
    const soloInput = within(modes).getByRole("textbox", { name: locale.soloDisplayName })
    const leadInput = within(modes).getByRole("textbox", { name: locale.leadDisplayName })
    expect(soloInput).toHaveProperty("value", "Cozy Solo")
    expect(leadInput).toHaveProperty("value", "Cozy Lead")

    fireEvent.change(soloInput, { target: { value: "Cozy Lead" } })
    expect(soloInput.getAttribute("aria-invalid")).toBe("true")
    expect(leadInput.getAttribute("aria-invalid")).toBe("true")
    expect(within(modes).getAllByText(locale.duplicateDisplayName)).toHaveLength(2)
    expect(within(saveBar(locale)).getByRole("button", { name: locale.save })).toHaveProperty("disabled", true)
    fireEvent.click(button(locale.save))
    expect(mutate).not.toHaveBeenCalled()

    fireEvent.change(soloInput, { target: { value: "  Solo Custom  " } })
    fireEvent.change(leadInput, { target: { value: "Lead Custom" } })
    expect(soloInput.getAttribute("aria-invalid")).toBeNull()
    expect(within(saveBar(locale)).getByRole("button", { name: locale.save })).toHaveProperty("disabled", false)
    fireEvent.click(button(locale.save))
    await waitFor(() => expectNoSaveBar(locale))
    expect(mutate).toHaveBeenLastCalledWith([
      { op: "set", path: ["soloDisplayName"], value: "Solo Custom" },
      { op: "set", path: ["leadDisplayName"], value: "Lead Custom" },
    ], 3)

    expect(within(modes).getByRole("button", { name: new RegExp(`^${tl("modePreset", { mode: "Solo Custom" })}:`) })).toBeTruthy()
    expect(within(modes).getByRole("button", { name: new RegExp(`^${tl("modePreset", { mode: "Lead Custom" })}:`) })).toBeTruthy()

    fireEvent.change(soloInput, { target: { value: "   " } })
    fireEvent.click(button(locale.save))
    await waitFor(() => expectNoSaveBar(locale))
    expect(mutate).toHaveBeenLastCalledWith([{ op: "unset", path: ["soloDisplayName"] }], 4)
    expect(soloInput).toHaveProperty("value", "Cozy Solo")
    expect(leadInput).toHaveProperty("value", "Lead Custom")
  })

  it("shows read-only built-in sections, pairs preset selector with agent tabs, preserves cross-tab drafts, and surfaces save failures", async () => {
    const { props } = mount()
    showLibrary()
    expect(await screen.findByText(en.emptyLibrary)).toBeTruthy()
    expect(screen.getByText(en.readOnlyPreset)).toBeTruthy()
    expect(screen.queryByText(en.promptTrustHint)).toBeNull()
    expect(screen.getByRole("heading", { name: en.soloDefault })).toBeTruthy()
    expect(screen.queryByRole("textbox", { name: en.name })).toBeNull()
    const presetChoice = screen.getByRole("button", { name: new RegExp(`^${en.preset}:`) })
    const agentTablist = screen.getByRole("tablist", { name: en.agentEditor })
    const copyButton = button(en.copy)
    const controlsContainer = presetChoice.closest("div[class*='libraryControls']")
    expect(controlsContainer).toBeTruthy()
    expect(controlsContainer?.contains(agentTablist)).toBe(true)
    expect(controlsContainer?.contains(copyButton)).toBe(false)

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
    expectNoSaveBar()
    fireEvent.click(section(en.collaborationSubagent))
    expect(screen.getByRole("textbox", {
      name: en.collaborationSubagent, description: `${en.collaborationSubagentHint} ${en.promptTrustHint}`,
    })).toHaveProperty("readOnly", false)
    fireEvent.change(editor(en.collaborationSubagent), { target: { value: "Updated prompt" } })
    expect(within(saveBar()).getByText(en.presetDraft)).toBeTruthy()
    expect(within(saveBar()).getByRole("button", { name: en.discard })).toBeTruthy()
    fireEvent.click(screen.getByRole("tab", { name: en.mainAgent }))
    expect(editor(en.delegationPolicy)).toHaveProperty("value", copy.sections.delegationPolicy)
    fireEvent.click(section(en.speakUpPrompt))
    fireEvent.change(editor(en.speakUpPrompt), { target: { value: "Updated {{steps}}" } })
    fireEvent.click(screen.getByRole("tab", { name: en.childAgent }))
    expect(editor(en.collaborationSubagent)).toHaveProperty("value", "Updated prompt")

    vi.mocked(props.savePreset).mockResolvedValueOnce({ ok: false, error: new Error("disk full") as never })
    fireEvent.click(within(saveBar()).getByRole("button", { name: en.save }))
    expect(await within(saveBar()).findByRole("alert")).toHaveProperty("textContent", en.saveFailed)
    expect(editor(en.collaborationSubagent)).toHaveProperty("value", "Updated prompt")

    fireEvent.click(within(saveBar()).getByRole("button", { name: en.save }))
    await waitFor(() => expectNoSaveBar())
    expect(props.savePreset).toHaveBeenLastCalledWith(copy.id, {
      name: copy.name, sections: { ...copy.sections, collaborationSubagent: "Updated prompt", speakUpPrompt: "Updated {{steps}}" },
    })

    fireEvent.change(editor(en.collaborationSubagent), { target: { value: "Unsaved" } })
    expect(saveBar()).toBeTruthy()
    fireEvent.click(screen.getByRole("tab", { name: en.modeSettings }))
    expectNoSaveBar()
    showLibrary()
    await screen.findByRole("button", { name: new RegExp(`^${en.preset}:`) })
    expect(editor(en.collaborationSubagent)).toHaveProperty("value", "Unsaved")
    expect(saveBar()).toBeTruthy()

    fireEvent.click(within(saveBar()).getByRole("button", { name: en.discard }))
    expect(editor(en.collaborationSubagent)).toHaveProperty("value", "Updated prompt")
    expectNoSaveBar()
  })

  it("lists affected customized mode names before deleting a referenced copy", async () => {
    const { props, mutate } = mount({
      copies: [copy],
      value: { soloPromptPreset: copy.id, leadPromptPreset: copy.id, soloDisplayName: "Solo Alpha", leadDisplayName: "Lead Beta" },
    })
    showLibrary()
    fireEvent.click(button(/Prompt preset:/))
    fireEvent.click(await screen.findByRole("menuitem", { name: copy.name }))
    fireEvent.click(button(en.remove))
    const dialog = await screen.findByRole("dialog", { name: en.confirm })
    expect(within(dialog).getByText("Solo Alpha")).toBeTruthy()
    expect(within(dialog).getByText("Lead Beta")).toBeTruthy()
    expect(props.removePreset).not.toHaveBeenCalled()
    fireEvent.click(within(dialog).getByRole("button", { name: en.remove }))
    await waitFor(() => expect(props.removePreset).toHaveBeenCalledWith(copy.id))
    expect(mutate).toHaveBeenCalledWith([
      { op: "set", path: ["soloPromptPreset"], value: modeDefaults.soloPromptPreset },
      { op: "set", path: ["leadPromptPreset"], value: modeDefaults.leadPromptPreset },
    ], 3)
  })

  it("shows status notices and hides the SaveBar when unavailable or read-only", () => {
    mount({ snapshot: { status: "loading", value: undefined, writable: false } })
    expect(screen.getByRole("status").textContent).toBe(en.loading)
    expectNoSaveBar()
    cleanup()

    mount({ snapshot: { writable: false } })
    expect(screen.getByRole("status").textContent).toBe(en.unavailable)
    expect(screen.getByRole("textbox", { name: en.soloDisplayName })).toHaveProperty("disabled", true)
    expect(screen.getByRole("switch", { name: en.fieldWebSearch })).toHaveProperty("disabled", true)
    expectNoSaveBar()
  })
})

it.each([
  { text: en.creatorOn, success: true },
  { text: en.creatorOff, success: true },
  { text: en.creatorSaveFailed, success: false },
])("shows the exact creator command result: $text", async ({ text, success }) => {
  const notices = createSnapshotStore<readonly CozyNoticeItem[]>([{ kind: "command", id: "creator:1", text, success }])
  const modeNames = createSnapshotStore<Record<CozyMode, string>>({ solo: "Cozy Solo", lead: "Cozy Lead" })
  const dismissNotice = vi.fn(() => notices.set([]))
  render(<CozyNotice t={t} useCozyNotices={useSelector(notices)} useCozyModeNames={useSelector(modeNames)} dismissNotice={dismissNotice} />)
  expect(await screen.findByText(text, { exact: true })).toBeTruthy()
  fireEvent.click(button(en.close))
  expect(dismissNotice).toHaveBeenCalledWith("creator:1")
})

it("shows the fallback, customized affected mode and close-only action in the global notice", async () => {
  const notices = createSnapshotStore<readonly CozyNoticeItem[]>([{ kind: "snippet", id: "1", mode: "lead", tool: "subagent_fork" }])
  const modeNames = createSnapshotStore<Record<CozyMode, string>>({ solo: "Solo Alpha", lead: "Lead Beta" })
  const props: CozyNoticeProps = {
    t, useCozyNotices: useSelector(notices), useCozyModeNames: useSelector(modeNames), dismissNotice: vi.fn(() => notices.set([])),
  }
  render(<CozyNotice {...props} />)
  expect(await screen.findByText("Lead Beta kept the original subagent_fork description because the wording changed. Check for a Cozy update")).toBeTruthy()
  expect(screen.getAllByRole("button")).toHaveLength(1)
  fireEvent.click(button(en.close))
  expect(props.dismissNotice).toHaveBeenCalledWith("1")
})

it("reads the remote model catalog and maps partial or missing services", async () => {
  const catalog = vi.fn().mockResolvedValueOnce({ ok: false, error: new Error("offline") })
    .mockResolvedValueOnce({ ok: true, value: { groups: [], failures: [{}] } })
    .mockResolvedValueOnce({ ok: true, value: { groups: [{ models: [{}] }], failures: [{}] } })
    .mockResolvedValueOnce({ ok: true, value: { groups: [{ models: [{}] }], failures: [] } })
  await expect(loadCatalog({ catalog })).rejects.toThrow("offline")
  expect(await loadCatalog({ catalog })).toMatchObject({ failed: true })
  expect(await loadCatalog({ catalog })).toMatchObject({ unavailable: true, failed: false })
  expect(await loadCatalog({ catalog })).toMatchObject({ unavailable: false, failed: false })
  await expect(loadCatalog(undefined)).rejects.toThrow("Missing model catalog service")
})

it("keeps healthy models selectable on partial catalog failure and clears warning after retry recovers", async () => {
  const healthyGroup = {
    id: "healthy-provider",
    name: "Healthy Provider",
    models: [{
      id: "healthy-alpha",
      name: "Healthy Alpha",
      reasoning: { efforts: [{ id: "low", name: "Low" }, { id: "high", name: "High" }] },
    }],
  }
  const recoveredGroup = {
    id: "recovered-provider",
    name: "Recovered Provider",
    models: [{ id: "recovered-beta", name: "Recovered Beta" }],
  }
  let recovered = false
  const { props, mutate } = mount({
    initialCatalog: { groups: [healthyGroup], unavailable: true, failed: false },
    onRefreshCatalog: async (catalog) => {
      if (!recovered) return
      catalog.set({ groups: [healthyGroup, recoveredGroup], unavailable: false, failed: false })
    },
  })

  fireEvent.click(screen.getByRole("tab", { name: en.specify }))
  expect(screen.getByRole("status").textContent).toBe(en.catalogPartial)
  expect(button(en.retry)).toBeTruthy()

  fireEvent.click(button(/^Provider:/))
  fireEvent.click(await screen.findByText("Healthy Provider", { exact: true }))
  fireEvent.click(button(/^Model:/))
  fireEvent.click(await screen.findByText("Healthy Alpha", { exact: true }))
  fireEvent.click(button(/^Reasoning effort:/))
  fireEvent.click(await screen.findByText("High", { exact: true }))

  recovered = true
  fireEvent.click(button(en.retry))
  await waitFor(() => expect(screen.queryByRole("status")).toBeNull())
  expect(props.refreshCatalog).toHaveBeenCalled()
  expect(button(/^Provider: Healthy Provider/)).toBeTruthy()
  expect(button(/^Model: Healthy Alpha/)).toBeTruthy()

  fireEvent.click(button(en.save))
  await waitFor(() => expectNoSaveBar())
  expect(mutate).toHaveBeenCalledWith([{
    op: "set",
    path: ["subagentModel"],
    value: { provider: "healthy-provider", model: "healthy-alpha", reasoningEffort: "high" },
  }], 3)
})
