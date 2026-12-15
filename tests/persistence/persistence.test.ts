import { mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { createRequire } from "node:module"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { fileURLToPath, pathToFileURL } from "node:url"
import { Context } from "@deepseek-ai/cordis"
import yaml from "js-yaml"
import { parse } from "smol-toml"
import { describe, expect, test } from "vitest"
import { creatorDomain, openCreatorStore } from "../../src/creator-store.ts"
import type { CozySettings } from "../../src/index.ts"
import { modes } from "../../src/mode-names.ts"
import { notesDomain, openNotesStore } from "../../src/notes-store.ts"
import { builtinPromptPresets } from "../../src/prompt.ts"
import { bundleName, presetFields, presetRecord } from "../../src/presets-contract.ts"
import { openPresets, presetDomain } from "../../src/presets-store.ts"
import { cozyConfig } from "../../src/schema.ts"
import { checkPersistence, compareFormat, formatSnapshot } from "./persistence-checks.ts"

const requireDomain = createRequire(import.meta.resolve("@deepseek-ai/dsh-storage-domain/package.json"))
const requireBase = createRequire(import.meta.resolve("@deepseek-ai/dsh-base/package.json"))
const storageModule = await import(pathToFileURL(requireDomain.resolve("@deepseek-ai/dsh-storage")).href) as {
  Storage: new (ctx: Context) => unknown
}
const storageJsonModule = await import(pathToFileURL(requireBase.resolve("@deepseek-ai/dsh-storage-json")).href) as Parameters<Context["plugin"]>[0]
const storageDomainModule = await import("@deepseek-ai/dsh-storage-domain") as Parameters<Context["plugin"]>[0]

function parseYamlConfigRow(sample: Buffer | string): Record<string, unknown> {
  const rows = yaml.load(typeof sample === "string" ? sample : sample.toString("utf8"))
  if (!Array.isArray(rows)) throw new Error("Expected YAML patch row list for Cozy config sample")
  const match = rows.find((entry): entry is { id?: unknown; config?: unknown } =>
    typeof entry === "object" && entry !== null && (entry as { id?: unknown }).id === bundleName)
  if (!match || typeof match.config !== "object" || match.config === null || Array.isArray(match.config)) {
    throw new Error(`Missing ${bundleName} config row in YAML sample`)
  }
  return match.config as Record<string, unknown>
}

async function withStorageDomain<T>(
  unitFileName: string,
  sampleBytes: Buffer,
  run: (ctx: Context, storageRoot: string) => Promise<T>,
): Promise<T> {
  const scratch = mkdtempSync(join(tmpdir(), "cozy-persistence-"))
  const ctx = new Context()
  try {
    await ctx.plugin(storageModule.Storage as Parameters<Context["plugin"]>[0])
    await ctx.plugin(storageJsonModule, { root: scratch })
    await ctx.plugin(storageDomainModule, { backend: "json" })
    writeFileSync(join(scratch, unitFileName), sampleBytes)
    return await run(ctx, scratch)
  } finally {
    await ctx.fiber.dispose()
    rmSync(scratch, { recursive: true, force: true, maxRetries: 3 })
  }
}

function stubSettings(): CozySettings {
  return {
    notes: { read: () => "", change: async () => "" },
    reportSnippetFailure: () => {},
    currentPrompt: mode => builtinPromptPresets[`cozy-${mode}-default`],
    currentSubagentModel: () => undefined,
    currentWebTools: () => ({ webSearch: true, webFetch: true }),
    currentSpeakUp: () => ({ enabled: true, steps: 16 }),
    currentNotesWordLimit: () => 6000,
    setPromptPresetResolver: () => () => {},
    refreshPromptPresets: () => {},
  }
}

async function validateLibrarySample(sample: Buffer) {
  return withStorageDomain(`${presetDomain.name}.json`, sample, async ctx => {
    const store = await openPresets(ctx, stubSettings(), () => false)
    try {
      const copies = store.list()
      expect(copies.length).toBeGreaterThan(0)
      for (const item of copies) {
        expect(presetFields.every(field => typeof item.sections[field] === "string")).toBe(true)
      }
      return copies
    } finally {
      await store.close()
    }
  })
}

async function validateNotesSample(sample: Buffer) {
  return withStorageDomain(`${notesDomain.name}.json`, sample, async ctx => {
    const opened = await openNotesStore(ctx, () => true)
    try {
      const parsed = JSON.parse(sample.toString("utf8")) as { tables: { notes: Record<string, { text: string }> } }
      for (const [sessionId, record] of Object.entries(parsed.tables.notes)) {
        expect(opened.store.read(sessionId as Parameters<typeof opened.store.read>[0])).toBe(record.text)
      }
      return Object.keys(parsed.tables.notes).length
    } finally {
      await opened.close()
    }
  })
}

async function validateCreatorSample(sample: Buffer) {
  return withStorageDomain(`${creatorDomain.name}.json`, sample, async ctx => {
    const opened = await openCreatorStore(ctx)
    try {
      const parsed = JSON.parse(sample.toString("utf8")) as { tables: { state: Record<string, { enabled: boolean }> } }
      for (const [sessionId, record] of Object.entries(parsed.tables.state)) {
        expect(opened.read(sessionId as Parameters<typeof opened.read>[0])).toBe(record.enabled)
      }
      return Object.keys(parsed.tables.state).length
    } finally {
      await opened.close()
    }
  })
}

checkPersistence({
  config: {
    schema: cozyConfig,
    migrateAndValidate: sample => {
      const parsed = cozyConfig(parseYamlConfigRow(sample))
      expect(parsed.soloDisplayName.get()).toBe(modes.solo.name)
      expect(parsed.leadDisplayName.get()).toBe(modes.lead.name)
      expect(parsed.soloPromptPreset.get()).toBe("cozy-solo-default")
      expect(parsed.leadPromptPreset.get()).toBe("cozy-lead-default")
      expect(parsed.notesWordLimit.get()).toBeGreaterThan(0)
      expect(typeof parsed.speakUp.get()).toBe("boolean")
      expect(parsed.speakUpSteps.get()).toBeGreaterThan(0)
      return parsed
    },
  },
  library: {
    zodSchema: presetRecord,
    migrateAndValidate: validateLibrarySample,
  },
  notes: {
    zodSchema: notesDomain.tables.notes.valueSchema,
    migrateAndValidate: validateNotesSample,
  },
  creator: {
    zodSchema: creatorDomain.tables.state.valueSchema,
    migrateAndValidate: validateCreatorSample,
  },
})

describe("Cozy persistence guarantees against tag 0.1.0 and legacy fixtures", () => {
  test("cozyConfig 0.2.0 remains backward-compatible with published tag 0.1.0", () => {
    const baseline = JSON.parse(readFileSync(new URL("./snapshots/config-0.1.0.json", import.meta.url), "utf8")) as {
      config: { dict: Record<string, unknown> }
    }
    expect(Object.keys(baseline.config.dict)).toEqual([
      "subagentModel",
      "soloPromptPreset",
      "leadPromptPreset",
      "notesWordLimit",
      "webSearch",
      "webFetch",
      "speakUp",
      "speakUpSteps",
    ])
    const current = formatSnapshot(cozyConfig)
    const merged = compareFormat(current, baseline.config)
    expect(Object.keys((merged as { dict: Record<string, unknown> }).dict)).toEqual([
      "subagentModel",
      "soloPromptPreset",
      "leadPromptPreset",
      "notesWordLimit",
      "webSearch",
      "webFetch",
      "speakUp",
      "speakUpSteps",
      "soloDisplayName",
      "leadDisplayName",
    ])
  })

  test("reuses all real fixtures under tests/fixtures/legacy/ through Cozy schemas and stores", async () => {
    const legacyRoot = fileURLToPath(new URL("../fixtures/legacy/", import.meta.url))
    const dirs = readdirSync(legacyRoot, { withFileTypes: true }).filter(entry => entry.isDirectory()).map(entry => entry.name).sort()
    expect(dirs).toEqual(["cozy-0.1.0-dsh-0.2.2-rc.5", "cozy-0.2.0-dsh-0.3.0-rc.2"])

    for (const dir of dirs) {
      const baseDir = join(legacyRoot, dir)
      const expected = JSON.parse(readFileSync(join(baseDir, "expected.json"), "utf8")) as {
        notesWordLimit: number
        soloNotes: { sessionId: string; text: string }
        copy: { id: string; name: string; workingStyleMain: string }
      }
      const parsedConfig = cozyConfig(parseYamlConfigRow(readFileSync(join(baseDir, "cozy.patch.yml"))))
      expect(parsedConfig.notesWordLimit.get()).toBe(expected.notesWordLimit)
      expect(parsedConfig.soloDisplayName.get().length).toBeGreaterThan(0)
      expect(parsedConfig.leadDisplayName.get().length).toBeGreaterThan(0)

      const copies = await validateLibrarySample(readFileSync(join(baseDir, "home", "storages", `${presetDomain.name}.json`)))
      const copy = copies.find(row => row.id === expected.copy.id)
      expect(copy?.name).toBe(expected.copy.name)
      expect(copy?.sections.workingStyleMain).toBe(expected.copy.workingStyleMain)

      const noteCount = await validateNotesSample(readFileSync(join(baseDir, "home", "storages", `${notesDomain.name}.json`)))
      expect(noteCount).toBeGreaterThan(0)
    }
  })

  test("openPresets migrates copies missing speakUpPrompt without losing user fields", async () => {
    const id = "c6813b85-d5dd-4b9b-a5e6-40a25d26b21a"
    const { speakUpPrompt, ...legacySections } = builtinPromptPresets["cozy-lead-default"]
    const sample = Buffer.from(JSON.stringify({
      unit: { name: presetDomain.name, version: 1 },
      global: null,
      tables: {
        copies: {
          [id]: {
            schemaVersion: 1,
            name: "Legacy without speakUpPrompt",
            sections: { ...legacySections, workingStyleMain: "User custom style" },
          },
        },
      },
    }))
    const copies = await validateLibrarySample(sample)
    expect(copies).toEqual([
      {
        id,
        name: "Legacy without speakUpPrompt",
        sections: {
          ...legacySections,
          workingStyleMain: "User custom style",
          speakUpPrompt: builtinPromptPresets["cozy-solo-default"].speakUpPrompt,
        },
      },
    ])
  })

  test("rejects future unit and record versions without modifying stored files", async () => {
    const futureCases = [
      {
        file: `${presetDomain.name}.json`,
        raw: JSON.stringify({ unit: { name: presetDomain.name, version: 2 }, global: null, tables: { copies: {} } }),
        open: (ctx: Context) => openPresets(ctx, stubSettings(), () => false),
      },
      {
        file: `${presetDomain.name}.json`,
        raw: JSON.stringify({
          unit: { name: presetDomain.name, version: 1 },
          global: null,
          tables: {
            copies: {
              "47313d60-b0c9-4404-82d6-d458ff110cfa": {
                schemaVersion: 2,
                name: "Future copy",
                sections: builtinPromptPresets["cozy-solo-default"],
              },
            },
          },
        }),
        open: (ctx: Context) => openPresets(ctx, stubSettings(), () => false),
      },
      {
        file: `${notesDomain.name}.json`,
        raw: JSON.stringify({ unit: { name: notesDomain.name, version: 2 }, global: null, tables: { notes: {} } }),
        open: (ctx: Context) => openNotesStore(ctx, () => true),
      },
      {
        file: `${notesDomain.name}.json`,
        raw: JSON.stringify({
          unit: { name: notesDomain.name, version: 1 },
          global: null,
          tables: { notes: { "session-1": { version: 2, text: "future" } } },
        }),
        open: (ctx: Context) => openNotesStore(ctx, () => true),
      },
      {
        file: `${creatorDomain.name}.json`,
        raw: JSON.stringify({ unit: { name: creatorDomain.name, version: 2 }, global: null, tables: { state: {} } }),
        open: (ctx: Context) => openCreatorStore(ctx),
      },
      {
        file: `${creatorDomain.name}.json`,
        raw: JSON.stringify({
          unit: { name: creatorDomain.name, version: 1 },
          global: null,
          tables: { state: { "session-1": { version: 2, enabled: true } } },
        }),
        open: (ctx: Context) => openCreatorStore(ctx),
      },
    ]

    for (const item of futureCases) {
      await withStorageDomain(item.file, Buffer.from(item.raw, "utf8"), async (ctx, scratch) => {
        await expect(item.open(ctx)).rejects.toThrow()
        expect(readFileSync(join(scratch, item.file), "utf8")).toBe(item.raw)
      })
    }
  })

  test("manifest.toml identifiers match Cozy runtime constants", () => {
    const manifest = parse(readFileSync(new URL("./manifest.toml", import.meta.url), "utf8")) as {
      identifiers: Array<{ kind: string; value: string }>
    }
    const has = (kind: string, value: string) => manifest.identifiers.some(row => row.kind === kind && row.value === value)
    expect(has("package", bundleName)).toBe(true)
    expect(has("loader-row", bundleName)).toBe(true)
    expect(has("mode", modes.solo.id)).toBe(true)
    expect(has("mode", modes.lead.id)).toBe(true)
    expect(has("tool", "cozy_notes")).toBe(true)
    expect(has("storage-domain", presetDomain.name)).toBe(true)
    expect(has("storage-domain", notesDomain.name)).toBe(true)
    expect(has("storage-domain", creatorDomain.name)).toBe(true)
    expect(has("browser-storage-key", "cozy.snippet-notices")).toBe(true)
  })
})
