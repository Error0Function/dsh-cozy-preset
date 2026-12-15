// In-process Web runtime observer and deterministic multi-provider LLM adapter for Web E2E.
import { appendFileSync, existsSync } from 'node:fs'
import { join } from 'node:path'
import { extractSdkTools } from '../delegation-assertions.mjs'
import { createAdapter } from '../native/model.mjs'

export const mainProvider = 'cozy-web-main'
export const mainModel = 'main-alpha'
export const subProvider = 'cozy-web-sub'
export const subModel = 'sub-beta'
export const flakyProvider = 'cozy-web-flaky'
export const flakyModel = 'flaky-model'

const webProviders = {
  [mainProvider]: {
    displayName: 'Cozy Web Main',
    models: {
      [mainModel]: {
        provider: mainProvider,
        id: mainModel,
        name: 'Main Alpha',
        systemPromptUpdate: 'in-history',
        context: { contextWindow: 128000 },
        defaultMaxTokens: 8192,
        reasoning: {
          efforts: [
            { id: 'low', name: 'Low' },
            { id: 'high', name: 'High' },
          ],
          defaultEffort: 'high',
        },
      },
    },
  },
  [subProvider]: {
    displayName: 'Cozy Web Sub',
    models: {
      [subModel]: {
        provider: subProvider,
        id: subModel,
        name: 'Sub Beta',
        systemPromptUpdate: 'in-history',
        context: { contextWindow: 128000 },
        defaultMaxTokens: 8192,
        reasoning: {
          efforts: [
            { id: 'low', name: 'Low' },
            { id: 'medium', name: 'Medium' },
            { id: 'high', name: 'High' },
          ],
          defaultEffort: 'high',
        },
      },
    },
  },
  [flakyProvider]: {
    displayName: 'Cozy Web Flaky',
    models: {
      [flakyModel]: {
        provider: flakyProvider,
        id: flakyModel,
        name: 'Flaky Model',
        systemPromptUpdate: 'in-history',
        context: { contextWindow: 128000 },
        defaultMaxTokens: 8192,
      },
    },
  },
}

const textOf = message => (message?.content ?? [])
  .filter(block => block.type === 'text')
  .map(block => block.text)
  .join('\n')

const defaultSystemMarkerPattern = /\bWEB_CUSTOM_PRESET_MARKER_[A-Z0-9_]+\b/g
const ignoredUserSources = new Set(['runtime-context', 'skill-catalog', 'time-context', 'cozy-creator'])

export function summarizeObservedRequest(req, { systemMarkerPattern = defaultSystemMarkerPattern } = {}) {
  const messages = req.messages ?? []
  const systemMsgs = messages.filter(m => m.role === 'system')
  const lastSystemText = textOf(systemMsgs.at(-1))
  const sdkTools = extractSdkTools(lastSystemText)
  const systemMarkers = Array.from(new Set(lastSystemText.match(systemMarkerPattern) ?? []))
  const userMsgs = messages.filter(m => m.role === 'user')
  const lastUserIdx = messages.findLastIndex(m => m.role === 'user' && !ignoredUserSources.has(m.source?.kind ?? ''))
  const lastUser = lastUserIdx >= 0 ? messages[lastUserIdx] : undefined
  const afterUser = lastUserIdx >= 0 ? messages.slice(lastUserIdx + 1) : messages
  const toolResults = afterUser.filter(m => m.role === 'tool')
  const userPrompts = userMsgs.filter(m => m.source?.kind === 'user').map(textOf)
  const settledNotices = userMsgs
    .filter(m => m.source?.kind === 'subagent-settled')
    .map(m => ({
      senderSessionId: m.source?.senderSessionId ?? null,
      stopReason: m.source?.stopReason ?? null,
      text: textOf(m),
    }))
  const creatorNotices = userMsgs.filter(m => m.source?.kind === 'cozy-creator').map(textOf)
  const speakUpNotices = userMsgs.filter(m => m.source?.kind === 'cozy-speak-up').map(textOf)

  return {
    entry: {
      type: 'llm-request',
      sessionId: req.sessionId,
      purpose: req.purpose ?? null,
      provider: req.provider,
      model: req.model,
      reasoningEffort: req.reasoningEffort ?? null,
      lastRole: messages.at(-1)?.role ?? null,
      lastSourceKind: lastUser?.source?.kind ?? null,
      userPrompts,
      settledNotices,
      creatorNotices,
      speakUpNotices,
      sdkTools,
      systemMarkers,
    },
    lastUser,
    lastUserText: textOf(lastUser),
    afterUser,
    lastToolResult: toolResults.at(-1),
    userMsgs,
    speakUpNotices,
  }
}

export const inject = ['llm', 'agents']

export function apply(ctx) {
  const traceFile = process.env.COZY_WEB_TRACE_FILE
  const controlDir = process.env.COZY_WEB_CONTROL_DIR
  const record = (entry) => {
    if (!traceFile) return
    appendFileSync(traceFile, JSON.stringify({ ts: Date.now(), ...entry }) + '\n')
  }

  ctx.inject(['web'], (webCtx) => {
    webCtx.web.registerSearchProvider({
      id: 'cozy-web-search-stub',
      available: () => true,
      ready: async () => true,
      search: async () => ({ sources: [], truncated: false }),
    })
  })

  const childSessions = new Map()
  ctx.effect(() => ctx.on('subagent/start', (info) => {
    const childAgent = ctx.agents.get(info.id)
    const delegationDepth = childAgent?.session.header.delegationDepth ?? null
    childSessions.set(info.id, info)
    record({
      type: 'subagent-start',
      runId: info.runId,
      provider: info.provider,
      parentSessionId: info.parentSessionId,
      childId: info.id,
      delegationDepth,
    })
  }, { global: true }))

  ctx.effect(() => ctx.on('subagent/end', (info) => {
    const text = (info.lastAssistantMessage ?? []).filter(b => b.type === 'text').map(b => b.text).join('\n')
    record({
      type: 'subagent-end',
      runId: info.runId,
      provider: info.provider,
      parentSessionId: info.parentSessionId,
      childId: info.id,
      stopReason: info.stopReason,
      lastAssistantText: text,
    })
  }, { global: true }))

  const requests = []
  const toolSteps = new Map()
  const speakUpTurnDone = new Set()

  ctx.effect(() => ctx.llm.registerAdapter(
    [mainProvider, subProvider, flakyProvider],
    createAdapter(requests, toolSteps, {
      providers: webProviders,
      async listModelsOverride(provider) {
        if (provider === flakyProvider && controlDir && existsSync(join(controlDir, 'catalog-fail.flag'))) {
          throw new Error('Simulated partial provider outage')
        }
        return undefined
      },
      onTurn(req) {
        const {
          entry,
          lastUser,
          lastUserText,
          afterUser,
          lastToolResult,
          userMsgs,
          speakUpNotices,
        } = summarizeObservedRequest(req)

        record(entry)

        if (childSessions.has(req.sessionId)) {
          return {
            text: `WEB_CHILD_OK:${req.provider}/${req.model}/${req.reasoningEffort ?? 'default'}`,
          }
        }

        if (speakUpNotices.length > 0 && lastUser?.source?.kind === 'cozy-speak-up') {
          return { text: 'WEB_SPEAK_UP_ACK' }
        }

        if (lastToolResult) {
          return { text: `WEB_TOOL_DONE:${textOf(lastToolResult)}` }
        }

        if (lastUser?.source?.kind === 'user' && !afterUser.some(m => m.role === 'assistant')) {
          const speakMatch = lastUserText.match(/^WEB_PROBE_SPEAK_UP:(\d+)$/)
          if (speakMatch && !speakUpTurnDone.has(`${req.sessionId}:${userMsgs.length}`)) {
            speakUpTurnDone.add(`${req.sessionId}:${userMsgs.length}`)
            const steps = Number(speakMatch[1])
            toolSteps.set(req.sessionId, steps - 1)
            return {
              toolCall: {
                name: 'run_code',
                arguments: { code: 'inspect(1)', description: 'Speak up step 1' },
              },
            }
          }

          if (lastUserText.startsWith('WEB_PROBE_NOTES:')) {
            const limit = Number(lastUserText.split(':')[1] || '5')
            const words = (n) => Array.from({ length: n }, (_, i) => `word${String.fromCharCode(97 + (i % 26))}${String.fromCharCode(97 + Math.floor(i / 26))}`).join(' ')
            const firstOverWords = words(limit + 1)
            const secondOverWords = `${firstOverWords} extra`
            const code = [
              `const ok = await tools.cozy_notes({ action: 'write', content: ${JSON.stringify(firstOverWords)} });`,
              `let err = '';`,
              `try { await tools.cozy_notes({ action: 'write', content: ${JSON.stringify(secondOverWords)} }); } catch (e) { err = String(e?.message ?? e); }`,
              `inspect(JSON.stringify({ ok, err }));`,
            ].join(' ')
            return { toolCall: { name: 'run_code', arguments: { code, description: 'Verify cozy_notes limit' } } }
          }

          const delegateMatch = lastUserText.match(/^WEB_PROBE_(SPAWN|FORK)_([A-Z0-9_]+)$/)
          if (delegateMatch) {
            const tool = delegateMatch[1] === 'FORK' ? 'subagent_fork' : 'subagent'
            const childName = `web-${delegateMatch[1].toLowerCase()}-${delegateMatch[2].toLowerCase()}`
            const code = `const res = await tools.${tool}({ description: ${JSON.stringify(`Web ${tool}`)}, name: ${JSON.stringify(childName)}, prompt: ${JSON.stringify(`Child task for ${childName}`)} }); inspect(res);`
            return { toolCall: { name: 'run_code', arguments: { code, description: `Web delegate ${tool}` } } }
          }

          return { text: `WEB_ACK:${lastUserText}` }
        }

        return { text: 'WEB_SETTLED' }
      },
    }),
  ))
}
