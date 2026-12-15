// Deterministic route-aware LLM adapter for packaged Host native and Web probes.
export const fixtureProvider = 'cozy-native-probe'
export const fixtureModel = 'deterministic'
export const secondaryProvider = 'cozy-native-secondary'
export const secondaryModel = 'secondary-child'

const defaultProviders = {
  [fixtureProvider]: {
    displayName: 'Cozy test primary',
    models: {
      [fixtureModel]: {
        provider: fixtureProvider,
        id: fixtureModel,
        name: 'Deterministic main',
        systemPromptUpdate: 'in-history',
        context: { contextWindow: 128000 },
        defaultMaxTokens: 8192,
        reasoning: {
          efforts: [
            { id: 'low', name: 'Low', description: 'Fast responses' },
            { id: 'high', name: 'High', description: 'Deep reasoning' },
          ],
          defaultEffort: 'high',
        },
      },
      'deterministic-child': {
        provider: fixtureProvider,
        id: 'deterministic-child',
        name: 'Deterministic child',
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
  [secondaryProvider]: {
    displayName: 'Cozy test secondary',
    models: {
      [secondaryModel]: {
        provider: secondaryProvider,
        id: secondaryModel,
        name: 'Secondary child',
        systemPromptUpdate: 'in-history',
        context: { contextWindow: 128000 },
        defaultMaxTokens: 8192,
        reasoning: {
          efforts: [
            { id: 'low', name: 'Low' },
            { id: 'medium', name: 'Medium' },
            { id: 'high', name: 'High' },
          ],
          defaultEffort: 'medium',
        },
      },
    },
  },
}

export const inject = ['llm']
export function apply(ctx) {
  ctx.effect(() => ctx.llm.registerAdapter([fixtureProvider, secondaryProvider], createAdapter()))
}

export function createAdapter(requests = [], toolSteps = new Map(), { providers = defaultProviders, onTurn, listModelsOverride } = {}) {
  const resolveExact = (provider, modelId) => {
    const entry = Object.hasOwn(providers, provider) ? providers[provider] : undefined
    if (!entry) throw new Error(`Unknown fixture provider route: ${provider}`)
    const model = Object.hasOwn(entry.models, modelId) ? entry.models[modelId] : undefined
    if (!model) throw new Error(`Unknown fixture model "${modelId}" on provider "${provider}"`)
    return {
      ...model,
      reasoning: model.reasoning ? { ...model.reasoning, efforts: model.reasoning.efforts.map(e => ({ ...e })) } : undefined,
      context: model.context ? { ...model.context } : undefined,
    }
  }

  return {
    providerInfo: id => ({
      id,
      name: Object.hasOwn(providers, id) ? providers[id].displayName : id,
    }),
    providerRetryPolicy: () => undefined,
    imageRequestPricing: () => undefined,
    imageRequestTarget: (_provider, _model, image) => ({
      width: image.width,
      height: image.height,
      maxImageBytes: image.bytes,
      imageTargetBytes: image.bytes,
    }),
    async listModels(provider) {
      if (listModelsOverride) {
        const overridden = await listModelsOverride(provider)
        if (overridden !== undefined) return overridden
      }
      const entry = Object.hasOwn(providers, provider) ? providers[provider] : undefined
      if (!entry) throw new Error(`Unknown fixture provider route: ${provider}`)
      return Object.values(entry.models).map(model => ({
        provider: model.provider,
        id: model.id,
        name: model.name,
      }))
    },
    async resolveModel(provider, modelId) {
      return resolveExact(provider, modelId)
    },
    async prepareCall(provider, modelId) {
      const model = resolveExact(provider, modelId)
      return {
        model,
        stream: options => this.stream(options, { provider, model: model.id }),
      }
    },
    async *stream(options, prepared) {
      const targetProvider = prepared?.provider ?? options.provider
      const targetModel = prepared?.model ?? options.model
      if (options.provider !== undefined && options.provider !== targetProvider) {
        throw new Error(`Provider route mismatch: prepared=${targetProvider} request=${options.provider}`)
      }
      if (options.model !== undefined && options.model !== targetModel) {
        throw new Error(`Model route mismatch: prepared=${targetModel} request=${options.model}`)
      }
      const resolved = resolveExact(targetProvider, targetModel)
      const recorded = {
        ...options,
        provider: targetProvider,
        model: resolved.id,
        reasoningEffort: options.reasoningEffort,
      }
      requests.push(recorded)

      if (options.purpose !== undefined) {
        const text = 'Auxiliary fixture response.'
        yield { type: 'block-start', index: 0, blockType: 'text' }
        yield { type: 'text-delta', index: 0, text }
        yield { type: 'block-end', index: 0, block: { type: 'text', text } }
        yield { type: 'usage', usage: { inputTokens: 10, outputTokens: 2 } }
        yield { type: 'finish', reason: { kind: 'stop' } }
        return
      }

      const remaining = toolSteps.get(options.sessionId)
      if (remaining > 0) {
        toolSteps.set(options.sessionId, remaining - 1)
        yield { type: 'block-start', index: 0, blockType: 'tool-call' }
        yield {
          type: 'block-end',
          index: 0,
          block: {
            type: 'tool-call',
            id: `tool-${requests.length}`,
            name: 'run_code',
            arguments: JSON.stringify({ code: 'inspect(1)', description: 'Report the fixture value' }),
          },
        }
        yield { type: 'usage', usage: { inputTokens: 10, outputTokens: 2 } }
        yield { type: 'finish', reason: { kind: 'tool-calls' } }
        return
      }

      const scripted = onTurn ? await onTurn(recorded) : undefined
      if (scripted?.toolCall) {
        yield { type: 'block-start', index: 0, blockType: 'tool-call' }
        yield {
          type: 'block-end',
          index: 0,
          block: {
            type: 'tool-call',
            id: `tool-${requests.length}`,
            name: scripted.toolCall.name,
            arguments: typeof scripted.toolCall.arguments === 'string'
              ? scripted.toolCall.arguments
              : JSON.stringify(scripted.toolCall.arguments),
          },
        }
        yield { type: 'usage', usage: { inputTokens: 10, outputTokens: 2 } }
        yield { type: 'finish', reason: { kind: 'tool-calls' } }
        return
      }

      const text = scripted?.text ?? 'Deterministic fixture response.'
      yield { type: 'block-start', index: 0, blockType: 'text' }
      yield { type: 'text-delta', index: 0, text }
      yield { type: 'block-end', index: 0, block: { type: 'text', text } }
      yield { type: 'usage', usage: { inputTokens: 10, outputTokens: 2 } }
      yield { type: 'finish', reason: { kind: 'stop' } }
    },
  }
}
