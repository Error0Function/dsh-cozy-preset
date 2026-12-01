// Deterministic model for the packaged Host probe and isolated Web checks.
export const fixtureProvider = 'cozy-native-probe'
export const fixtureModel = 'deterministic'

export const inject = ['llm']
export function apply(ctx) { ctx.effect(() => ctx.llm.registerAdapter([fixtureProvider], createAdapter())) }

export function createAdapter(requests = [], toolSteps = new Map()) {
  const model = provider => ({ provider, id: fixtureModel, name: 'Deterministic fixture', systemPromptUpdate: 'in-history' })
  return {
    providerInfo: id => ({ id, name: 'Cozy test provider' }),
    providerRetryPolicy: () => undefined,
    listModels: async provider => [model(provider)],
    resolveModel: async provider => model(provider),
    async prepareCall(provider) { return { model: model(provider), stream: options => this.stream(options) } },
    async *stream(options) {
      requests.push(options)
      const remaining = options.purpose === undefined ? toolSteps.get(options.sessionId) : undefined
      if (remaining > 0) {
        toolSteps.set(options.sessionId, remaining - 1)
        yield { type: 'block-start', index: 0, blockType: 'tool-call' }
        yield { type: 'block-end', index: 0, block: { type: 'tool-call', id: `tool-${requests.length}`, name: 'run_code',
          arguments: JSON.stringify({ code: 'inspect(1)', description: 'Report the fixture value' }) } }
        yield { type: 'usage', usage: { inputTokens: 10, outputTokens: 2 } }
        yield { type: 'finish', reason: { kind: 'tool-calls' } }
        return
      }
      const text = 'Deterministic fixture response.'
      yield { type: 'block-start', index: 0, blockType: 'text' }
      yield { type: 'text-delta', index: 0, text }
      yield { type: 'block-end', index: 0, block: { type: 'text', text } }
      yield { type: 'usage', usage: { inputTokens: 10, outputTokens: 2 } }
      yield { type: 'finish', reason: { kind: 'stop' } }
    },
  }
}
