import { readFileSync, readdirSync, writeFileSync } from "node:fs"
import { isDeepStrictEqual } from "node:util"
import { parse } from "smol-toml"
import { expect, test } from "vitest"
import { z } from "zod"

type Unit = {
  id: string
  schemaVersion?: number
  sampleExtension?: string
  schemaFormat?: "schemastery" | "zod"
}
type Adapter = {
  schema?: { toJSON(): unknown }
  zodSchema?: z.ZodType
  migrateAndValidate: (sample: Buffer, version: number) => unknown | Promise<unknown>
}

type Row = Record<string, unknown>
const childrenByType = new Map<string, string[]>([
  ["any", []], ["never", []], ["const", ["value"]], ["string", []],
  ["number", []], ["boolean", []], ["bitset", ["bits"]], ["function", []],
  ["is", ["constructor"]], ["lazy", ["inner"]], ["array", ["inner"]],
  ["dict", ["sKey", "inner"]], ["object", ["dict"]], ["tuple", ["list"]],
  ["union", ["list"]], ["intersect", ["list"]],
  ["transform", ["inner", "callback", "preserve"]],
])
const fail = () => new Error("Unsupported or changed persistence format: bump schemaVersion, add a migration, and create a new snapshot")

function row(value: unknown): Row {
  if (typeof value !== "object" || value === null || Array.isArray(value)) throw fail()
  return value as Row
}

function fields(node: Row): string[] {
  const keys = typeof node.type === "string" ? childrenByType.get(node.type) : undefined
  if (!keys || Object.keys(node).some(key => key !== "type" && key !== "meta" && !keys.includes(key))) {
    throw fail()
  }
  const meta = row(node.meta)
  if (meta.required !== undefined && typeof meta.required !== "boolean") throw fail()
  return keys
}

// Expand references so process-wide IDs cannot shift existing snapshot fields.
export function formatSnapshot(schema: { toJSON(): unknown }): Row {
  const { uid, refs } = row(schema.toJSON())
  const nodes = row(refs)
  const visiting = new Set<number>()
  function visit(id: unknown): Row {
    if (typeof id !== "number" || !Number.isSafeInteger(id) || visiting.has(id) || !Object.hasOwn(nodes, id)) {
      throw fail()
    }
    const node = row(nodes[String(id)])
    fields(node)
    visiting.add(id)
    const output: Row = { ...node }
    for (const key of ["sKey", "inner"]) {
      if (Object.hasOwn(node, key)) output[key] = visit(node[key])
    }
    if (Object.hasOwn(node, "list")) {
      if (!Array.isArray(node.list)) throw fail()
      output.list = node.list.map(visit)
    }
    if (Object.hasOwn(node, "dict")) {
      output.dict = Object.fromEntries(Object.entries(row(node.dict)).map(([key, ref]) => [key, visit(ref)]))
    }
    visiting.delete(id)
    return output
  }
  return visit(uid)
}

// Return the frozen format plus approved additions, preserving existing fields.
export function compareFormat(actual: unknown, frozen: unknown): Row {
  const current = row(actual)
  const previous = row(frozen)
  const keys = fields(previous)
  fields(current)
  if (current.type !== previous.type || !isDeepStrictEqual(current.meta, previous.meta)) throw fail()
  const output: Row = { ...previous }
  for (const key of keys) {
    const now = current[key]
    const then = previous[key]
    if (key === "dict") {
      const existing = row(then)
      const incoming = row(now)
      const entries = Object.entries(existing).map(([name, node]) => {
        if (!Object.hasOwn(incoming, name)) throw fail()
        return [name, compareFormat(incoming[name], node)] as const
      })
      for (const [name, value] of Object.entries(incoming)) {
        if (Object.hasOwn(existing, name)) continue
        const node = row(value)
        fields(node)
        // Required is checked before defaults; lazy nodes delegate missing values.
        if (row(node.meta).required === true || node.type === "lazy") throw fail()
        entries.push([name, compareFormat(node, node)] as const)
      }
      output.dict = Object.fromEntries(entries)
    } else if (key === "list") {
      if (!Array.isArray(now) || !Array.isArray(then) || now.length !== then.length) throw fail()
      output.list = then.map((node, index) => compareFormat(now[index], node))
    } else if (key === "inner" || key === "sKey") {
      output[key] = compareFormat(now, then)
    } else if (Object.hasOwn(current, key) !== Object.hasOwn(previous, key) || !isDeepStrictEqual(now, then)) {
      throw fail()
    }
  }
  return output
}

export function compareZodFormat(actual: unknown, frozen: unknown): Row {
  const current = row(actual)
  const previous = row(frozen)
  const prevKeys = Object.keys(previous)
  const currKeys = Object.keys(current)
  if (prevKeys.some(key => !Object.hasOwn(current, key)) || currKeys.some(key => !Object.hasOwn(previous, key))) {
    throw fail()
  }
  const output: Row = { ...previous }
  if (current.type === "object" && previous.type === "object" && Object.hasOwn(previous, "properties")) {
    const existingProps = row(previous.properties)
    const incomingProps = row(current.properties)
    const prevRequired = Array.isArray(previous.required) ? previous.required : []
    const currRequired = Array.isArray(current.required) ? current.required : []
    if (!isDeepStrictEqual(prevRequired, currRequired)) throw fail()
    for (const key of prevKeys) {
      if (key === "properties" || key === "required") continue
      if (!isDeepStrictEqual(current[key], previous[key])) throw fail()
    }
    const entries = Object.entries(existingProps).map(([name, schema]) => {
      if (!Object.hasOwn(incomingProps, name)) throw fail()
      return [name, compareZodFormat(incomingProps[name], schema)] as const
    })
    for (const [name, schema] of Object.entries(incomingProps)) {
      if (Object.hasOwn(existingProps, name)) continue
      if (currRequired.includes(name)) throw fail()
      entries.push([name, compareZodFormat(schema, schema)] as const)
    }
    output.properties = Object.fromEntries(entries)
    return output
  }
  if (!isDeepStrictEqual(current, previous)) throw fail()
  return output
}

export function checkPersistence(adapters: Readonly<Record<string, Adapter>>): void {
  const read = (file: string) => readFileSync(new URL(file, import.meta.url))
  const { storage: units } = parse(read("./manifest.toml").toString("utf8")) as { storage: Unit[] }
  for (const { id, schemaVersion, sampleExtension, schemaFormat } of units) {
    if (schemaVersion === undefined) continue
    const adapter = adapters[id]
    if (!adapter || !sampleExtension) throw new Error(`Missing persistence test inputs for ${id}`)

    test(`${id}: matches the format for its version`, () => {
      const update = process.env.UPDATE_PERSISTENCE_SNAPSHOTS === "1"
      const isZod = schemaFormat === "zod"
      const file = isZod ? `./snapshots/zod-v${schemaVersion}.json` : `./snapshots/v${schemaVersion}.json`
      const url = new URL(file, import.meta.url)
      const actual = isZod
        ? (() => {
            if (!adapter.zodSchema) throw new Error(`Missing zodSchema for ${id}`)
            return z.toJSONSchema(adapter.zodSchema)
          })()
        : (() => {
            if (!adapter.schema) throw new Error(`Missing Schemastery schema for ${id}`)
            return formatSnapshot(adapter.schema)
          })()
      let frozen: Row
      try {
        frozen = row(JSON.parse(read(file).toString("utf8")))
      } catch (error) {
        if (!update || !(error instanceof Error && "code" in error && error.code === "ENOENT")) throw error
        writeFileSync(url, "{}\n", { flag: "wx" })
        frozen = {}
      }
      if (!Object.hasOwn(frozen, id) && !update) throw new Error(`Missing snapshot for ${id}`)
      const merged = isZod
        ? (Object.hasOwn(frozen, id) ? compareZodFormat(actual, frozen[id]) : compareZodFormat(actual, actual))
        : (Object.hasOwn(frozen, id) ? compareFormat(actual, frozen[id]) : compareFormat(actual, actual))
      if (update && !isDeepStrictEqual(merged, frozen[id])) {
        writeFileSync(url, JSON.stringify({ ...frozen, [id]: merged }, null, 2) + "\n")
      }
    })

    test(`${id}: historical samples reach the current format`, async () => {
      const dir = `./samples/${id}/`
      const samples = readdirSync(new URL(dir, import.meta.url))
        .map(file => ({ file, v: Number(/^v([1-9]\d*)\./.exec(file)?.[1]) }))
        .filter(({ file, v }) => Number.isSafeInteger(v) && file === `v${v}.${sampleExtension}`)
      expect(samples.map(({ v }) => v)).toContain(schemaVersion)
      for (const { file, v } of samples) await adapter.migrateAndValidate(read(dir + file), v)
    })
  }
}
