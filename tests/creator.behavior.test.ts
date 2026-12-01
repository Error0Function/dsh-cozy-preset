import assert from "node:assert/strict"
import { randomUUID } from "node:crypto"
import { mkdtemp, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { test } from "node:test"
import { type Agent, type CreateAgentOptions } from "@deepseek-ai/dsh-agent"
import { createUserMessage, LlmAdapter, ToolCallId, type GenerateOptions } from "@deepseek-ai/dsh-llm"
import type { ToolExecutionToken } from "@deepseek-ai/dsh-tools"
import type {} from "../src/creator.ts"
import { mainCreatorPrompt, mainCreatorRetirement, childCreatorPrompt, childCreatorRetirement } from "../src/creator-prompt.ts"
import en from "../locale/en.json" with { type: "json" }
import zh from "../locale/zh.json" with { type: "json" }
import { startHost } from "./cozy-host.ts"

const localeRows = (preference: string) => [
  { id: "locale", name: import.meta.resolve("@deepseek-ai/dsh-client-locale"), config: { preference } },
  { id: "locale-settings-fixture", name: new URL("./fixtures/locale-settings.mjs", import.meta.url).href },
]
const names = ["cordis_inspect", "plugin_manager", "plugin_market"]
const available = ["cordis_inspect"]
const skillNames = ["dsh-doc", "official-plugins", "personalized-pages", "cozy-test-skill"]
const signal = new AbortController().signal
const route = { provider: "cozy-creator-test", model: "deterministic" }
const user = (text: string) => createUserMessage({ content: [{ type: "text", text }], source: { kind: "user" } })
const sessionId = () => randomUUID() as CreateAgentOptions["sessionId"]
const text = (message: GenerateOptions["messages"][number]) => message.content.flatMap(block => block.type === "text" ? [block.text] : []).join("\n")

class Adapter extends LlmAdapter {
  readonly requests: GenerateOptions[] = []
  failOn?: string
  override async resolveModel(provider: string, model: string) {
    return { provider, id: model, name: model, systemPromptUpdate: "in-history" as const }
  }
  async *stream(options: GenerateOptions) {
    this.requests.push(options)
    if (this.failOn && options.messages.some(message => message.role === "user" && text(message) === this.failOn)) {
      this.failOn = undefined
      yield { type: "finish", reason: { kind: "error", failure: { code: "SERVER", message: "retry", status: 503 } } } as const
      return
    }
    yield { type: "block-start", index: 0, blockType: "text" } as const
    yield { type: "text-delta", index: 0, text: "Checked" } as const
    yield { type: "block-end", index: 0, block: { type: "text", text: "Checked" } } as const
    yield { type: "usage", usage: { inputTokens: 10, outputTokens: 2 } } as const
    yield { type: "finish", reason: { kind: "stop" } } as const
  }
}

test("creator prompt uses the approved main-agent inheritance wording", () => {
  assert.equal(mainCreatorPrompt.split("\n\n").at(-1), "Subagents you create from now on start with creator mode on. Subagents already running keep the mode they started with, and it cannot be switched. If a running subagent needs creator mode, start a new one.")
  assert.equal(mainCreatorRetirement, "DSH creator mode is off. The creator mode instructions no longer apply. Subagents you create from now on start with creator mode off; subagents already running keep their current mode.")
  assert.ok(!childCreatorPrompt.includes("Subagents you create"))
  assert.equal(childCreatorRetirement, "DSH creator mode is off. The creator mode instructions no longer apply.")
})

const ownNotices = (agent: Agent) => agent.session.ownEvents().flatMap(event =>
  event.type === "user/message" && event.data.source.kind === "cozy-creator" ? [event.data] : [])
const system = (request: GenerateOptions) => request.messages.filter(message => message.role === "system").map(text)
const assertNoCreatorSystemText = (request: GenerateOptions) => {
  for (const message of system(request)) {
    assert.doesNotMatch(message, /DSH creator mode is (?:on|off)\./)
  }
}
const systemSectionChanges = (agent: Agent, after: number) => agent.session.snapshotEvents().flatMap(event => {
  if (event.seq < after || event.type !== "system/message") return []
  const { source } = event.data.message
  if (source.kind !== "system-prompt") return []
  return source.sections?.map(section => section.name) ?? []
})
const command = async (host: Awaited<ReturnType<typeof startHost>>["host"], agent: Agent) =>
  (await host.commands.execute(agent, "/creator", [], signal))?.result
const send = async (agent: Agent, marker: string) => { agent.followup(user(marker)); await agent.whenIdle() }

for (const mode of ["cozy-solo", "cozy-lead"] as const) {
  test(`${mode} changes creator capabilities and context without changing the system prompt`, async t => {
    const { host, tool } = await startHost(t, true, true, localeRows("en"))
    const modeDescription = mode === "cozy-solo" ? en.soloDescription : en.leadDescription
    assert.equal((await host.agentPresets.list()).find(row => row.id === mode)?.description, modeDescription)
    const adapter = new Adapter()
    host.effect(() => host.llm.registerAdapter([route.provider], adapter))
    for (const name of skillNames.slice(1)) host.skills.register({ name, description: name, content: name, source: "user-agents" })
    const create = (parent?: Agent, seed?: CreateAgentOptions["seed"], id = sessionId(), inherited?: CreateAgentOptions["inheritedEventCount"]) => host.agents.create({
      sessionId: id, meta: { cwd: process.cwd(), delegationDepth: parent ? 1 : 0, ...(parent && { origin: "subagent", parentSession: parent.id }),
        ...(inherited !== undefined && { isSeeded: true }) }, seed, inheritedEventCount: inherited,
      agentOptions: route, setup: async ctx => { await host.agentPresets.mount(ctx, mode) },
    })
    const root = await create()
    t.after(() => root.dispose())
    const visible = (agent: Agent) => names.filter(name => tool(name, agent) !== undefined)
    const catalog = async (agent: Agent) => (await host.skills.list({ scope: agent, cwd: process.cwd() })).filter(s => s.invocation.modelInvocable && skillNames.includes(s.name)).map(s => s.name).sort()
    const turn = async (agent: Agent, marker: string) => {
      const at = adapter.requests.length
      await send(agent, marker)
      const request = adapter.requests.slice(at).findLast(r => r.sessionId === agent.id && r.messages.some(message => message.role === "user" && text(message) === marker))
      assert.ok(request, `Missing model request for ${marker}`)
      return request
    }
    const hidden = ["cozy-test-skill", "official-plugins", "personalized-pages"]
    const exposed = ["cozy-test-skill", "dsh-doc"]
    const first = await turn(root.agent, "First")
    assert.ok(system(first).length)
    assert.deepEqual(ownNotices(root.agent), [])
    assert.deepEqual(visible(root.agent), [])
    assert.deepEqual(await catalog(root.agent), hidden)
    assert.deepEqual(await command(host, root.agent), { kind: "success", text: en.creatorOn })
    assert.deepEqual(visible(root.agent), [])
    assert.deepEqual(ownNotices(root.agent), [])
    const beforeEnable = root.agent.session.seq
    const second = await turn(root.agent, "Second")
    assert.deepEqual(visible(root.agent), available)
    assert.deepEqual(await catalog(root.agent), exposed)
    assert.equal(system(second)[0], system(first)[0])
    assert.deepEqual(systemSectionChanges(root.agent, beforeEnable), ["tools:sdk"])
    assertNoCreatorSystemText(second)
    assert.deepEqual(ownNotices(root.agent).map(text), [mainCreatorPrompt])
    assert.deepEqual(ownNotices(root.agent)[0]?.source, { kind: "cozy-creator", version: 1, enabled: true, form: "notice", summary: en.creatorAppliedOn })
    assert.equal(second.messages.at(-1)?.role, "user")
    assert.equal(text(second.messages.at(-1)!), mainCreatorPrompt)
    const child = await create(root.agent)
    t.after(() => child.dispose())
    assert.deepEqual(await catalog(child.agent), exposed)
    const childOn = await turn(child.agent, "Child starts")
    assert.deepEqual(ownNotices(child.agent).map(text), [childCreatorPrompt])
    assert.deepEqual(await command(host, child.agent), { kind: "success", text: en.creatorOff })
    const beforeChildOff = child.agent.session.seq
    const childOff = await turn(child.agent, "Child independent")
    assert.equal(system(childOff)[0], system(childOn)[0])
    assert.deepEqual(systemSectionChanges(child.agent, beforeChildOff), ["tools:sdk"])
    assertNoCreatorSystemText(childOn)
    assertNoCreatorSystemText(childOff)
    assert.deepEqual(ownNotices(child.agent).map(text), [childCreatorPrompt, childCreatorRetirement])
    assert.deepEqual(await catalog(child.agent), hidden)
    assert.deepEqual(await catalog(root.agent), exposed)
    const inherited = root.agent.session.snapshotEvents()
    const fork = await create(root.agent, inherited, sessionId(), root.agent.session.seq)
    t.after(() => fork.dispose())
    assert.ok(fork.agent.session.snapshotEvents().some(event => event.type === "user/message" && text(event.data) === mainCreatorPrompt))
    await turn(fork.agent, "Fork starts")
    assert.deepEqual(ownNotices(fork.agent).map(text), [childCreatorPrompt])
    await turn(fork.agent, "Fork stays on")
    assert.deepEqual(ownNotices(fork.agent).map(text), [childCreatorPrompt])
    const rootId = root.agent.id
    const seed = root.agent.session.snapshotEvents()
    await root.dispose()
    const reopened = await create(undefined, seed, rootId)
    t.after(() => reopened.dispose())
    await turn(reopened.agent, "Reopened stays on")
    assert.deepEqual(ownNotices(reopened.agent).map(text), [mainCreatorPrompt])
    assert.deepEqual(await command(host, reopened.agent), { kind: "success", text: en.creatorOff })
    assert.deepEqual(visible(reopened.agent), available)
    const beforeDisable = reopened.agent.session.seq
    const third = await turn(reopened.agent, "Third")
    assert.deepEqual(visible(reopened.agent), [])
    assert.deepEqual(await catalog(reopened.agent), hidden)
    assert.deepEqual(await catalog(fork.agent), exposed)
    const createdWhileOff = await create(reopened.agent)
    t.after(() => createdWhileOff.dispose())
    assert.deepEqual(await catalog(createdWhileOff.agent), hidden)
    await turn(createdWhileOff.agent, "Child starts off")
    assert.deepEqual(ownNotices(createdWhileOff.agent), [])
    assert.equal(system(third)[0], system(first)[0])
    assert.deepEqual(systemSectionChanges(reopened.agent, beforeDisable), ["tools:sdk"])
    assertNoCreatorSystemText(third)
    assert.equal(text(third.messages.at(-1)!), mainCreatorRetirement)
    await turn(reopened.agent, "Stays off")
    assert.deepEqual(ownNotices(reopened.agent).map(text), [mainCreatorPrompt, mainCreatorRetirement])
  })
}

test("subagent_fork commits its own child notice instead of reusing the parent notice", { timeout: 15000 }, async t => {
  const home = await mkdtemp(join(tmpdir(), "cozy-creator-fork-"))
  const { host, create, tool } = await startHost(t, true, true, localeRows("en"), home)
  t.after(() => rm(home, { recursive: true, force: true }))
  const adapter = new Adapter()
  host.effect(() => host.llm.registerAdapter([route.provider], adapter))
  const root = await create(0, "cozy-solo", route)
  t.after(() => root.dispose())
  const agent = root.agent
  await command(host, agent)
  await send(agent, "Parent already enabled creator mode")
  assert.deepEqual(ownNotices(agent).map(text), [mainCreatorPrompt])
  const name = "subagent_fork"
  const fork = tool(name, agent)
  assert.ok(fork)
  const args = { name: "creator-fork", description: "Check creator context", prompt: "Check the existing creator context." }
  const callId = ToolCallId("creator-fork")
  await fork.execute(args, { agent, name, arguments: args, callId, rootCallId: callId,
    token: Symbol() as ToolExecutionToken, signal, deferContext() {}, concludeTurn() {} })
  await host.subagents.waitForTreeWork(agent)
  const request = adapter.requests.find(row => row.sessionId !== agent.id && row.messages.some(message => text(message) === childCreatorPrompt))
  assert.ok(request, "the real fork must send its child-specific creator notice")
  const messages = request.messages.filter(message => message.role === "user").map(text)
  assert.deepEqual(messages.filter(value => [mainCreatorPrompt, childCreatorPrompt].includes(value)), [mainCreatorPrompt, childCreatorPrompt])
  assertNoCreatorSystemText(request)
})

test("creator admission survives rejection, an empty decision, cancellation and a provider retry", async t => {
  const { host, create } = await startHost(t, true, true, localeRows("en"))
  const adapter = new Adapter()
  host.effect(() => host.llm.registerAdapter([route.provider], adapter))
  const root = await create(0, "cozy-solo", route)
  t.after(() => root.dispose())
  const agent = root.agent
  await send(agent, "Prime the host context")
  const initialSteps = agent.session.ownEvents().filter(e => e.type === "step/start").length
  await command(host, agent)
  const initialCalls = adapter.requests.length
  const reject = agent.ctx.on("agent/pre-step", async () => ({ kind: "reject" } as const))
  await send(agent, "Rejected")
  assert.deepEqual(ownNotices(agent).map(text), [], "rejection must not admit the notice")
  reject()
  const empty = agent.ctx.on("agent/pre-step", async () => ({ kind: "enter", messages: [] } as const), { prepend: true })
  await send(agent, "Empty")
  assert.deepEqual(ownNotices(agent).map(text), [], "empty accepted decision must not admit the notice")
  empty()
  const cancel = agent.ctx.on("agent/request", async (_input, next) => {
    const config = await next()
    agent.cancel({ kind: "user" })
    return config
  })
  await send(agent, "Cancelled during request preparation")
  cancel()
  assert.ok(!adapter.requests.slice(initialCalls).some(r => r.messages.some(m => m.role === "user" && ["Rejected", "Empty", "Cancelled during request preparation"].includes(text(m)))))
  assert.deepEqual(ownNotices(agent).map(text), [], "cancellation before request admission must not commit the notice")
  assert.equal(agent.session.ownEvents().filter(e => e.type === "step/start").length, initialSteps + 1)
  const retry = agent.ctx.on("agent/request-error", async () => ({ kind: "retry" } as const))
  adapter.failOn = "Accepted and retried"
  await send(agent, "Accepted and retried")
  retry()
  const attempts = adapter.requests.slice(initialCalls).filter(r => r.sessionId === agent.id && r.messages.some(m => text(m) === "Accepted and retried"))
  assert.equal(attempts.length, 2)
  for (const attempt of attempts) assert.deepEqual(attempt.messages.filter(m => m.role === "user" && text(m) === mainCreatorPrompt).map(text), [mainCreatorPrompt])
  assert.deepEqual(ownNotices(agent).map(text), [mainCreatorPrompt])
})

test("mode descriptions use the startup language and /creator follows live changes", async t => {
  const { host, create, loader } = await startHost(t, true, false, localeRows("zh-CN"))
  const descriptions = async () => (await host.agentPresets.list()).filter(row => row.id.startsWith("cozy-")).map(({ id, name, order, description }) => ({ id, name, order, description }))
  const startupDescriptions = [
    { id: "cozy-solo", name: "Cozy Solo", order: 5, description: zh.soloDescription },
    { id: "cozy-lead", name: "Cozy Lead", order: 6, description: zh.leadDescription },
  ]
  assert.deepEqual(await descriptions(), startupDescriptions)
  const root = await create()
  t.after(() => root.dispose())
  const description = () => host.commands.list(root.agent).find(c => c.name === "creator")?.description
  assert.equal(description(), zh.creatorDescription)
  const entry = [...loader.entries()].find(row => row.options.id === "locale")!
  await entry.update({ config: { preference: "en" } })
  await new Promise(resolve => setImmediate(resolve))
  assert.equal(description(), en.creatorDescription)
  assert.deepEqual(await descriptions(), startupDescriptions)
  await entry.update({ config: { preference: "zh-CN" } })
  await new Promise(resolve => setImmediate(resolve))
  assert.equal(description(), zh.creatorDescription)
})
