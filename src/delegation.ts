import type { Context } from '@deepseek-ai/cordis'
import type {} from '@deepseek-ai/dsh-subagent'
import { assertSupportedJsonSchema, validateJsonSchemaValue, type ToolDefinition } from '@deepseek-ai/dsh-tools'
import { returnsSubagentId } from './prompt.ts'
import type { SubagentModel } from './schema.ts'

type ActivationSpec = Parameters<Context['subagents']['startActivation']>[0]
type LegacyActivationSpec = Pick<ActivationSpec, 'provider' | 'label' | 'signal' | 'delivery'> & {
  request: Pick<ActivationSpec, 'parent' | 'agentOptions' | 'prompt' | 'maxDepth'> & { cwd?: string }
}

/** Run the official call unless the current turn captured a child route. */
export function delegationExecute(
  ctx: Pick<Context, 'get' | 'subagents'>,
  source: ToolDefinition,
  provider: 'spawn' | 'fork',
  modelFor: (exec: Parameters<ToolDefinition['execute']>[1]) => SubagentModel | undefined,
): ToolDefinition['execute'] {
  const legacy = returnsSubagentId(source.description)
  const parameters = source.parameters
  assertSupportedJsonSchema(parameters)
  return async (args, exec) => {
    const model = modelFor(exec)
    const parent = exec.agent
    if (model === undefined || parent === undefined || validateJsonSchemaValue(parameters, args, '').length > 0) {
      return source.execute(args, exec)
    }
    const agentOptions = {
      provider: model.provider, model: model.model,
      ...model.reasoningEffort === undefined ? {} : { reasoningEffort: model.reasoningEffort },
    }
    const { description, prompt, cwd, name } = args as { description: string; prompt: string; cwd?: string; name?: string }
    const backend = ctx.subagents.getProvider(provider)
    if (!backend?.capabilities.agentOptions) throw new Error(`subagent provider "${provider}" does not support child agentOptions`)
    // Local continuation validates the resolved child route during activation on alpha.3.
    if (backend.prepareContinuable === undefined) {
      const llm = ctx.get('llm')
      if (llm === undefined) {
        throw new Error('cannot resolve the selected child LLM route because the `llm` service is unavailable')
      }
      const parentRoute = parent.session.requestHeader()?.config ?? parent.options
      const reasoningEffort = agentOptions.reasoningEffort ?? (agentOptions.provider === parentRoute.provider
        && agentOptions.model === parentRoute.model ? parentRoute.reasoningEffort : undefined)
      await llm.resolveCallConfig({
        ...agentOptions,
        ...reasoningEffort === undefined ? {} : { reasoningEffort },
      }, exec.signal)
      if (ctx.subagents.getProvider(provider) !== backend) {
        throw new Error(`subagent provider "${provider}" changed while resolving the child LLM route; retry the delegation`)
      }
    }
    exec.signal.throwIfAborted()
    const activation = { provider, label: description, signal: exec.signal, delivery: 'parent' as const }
    const maxDepth = ctx.subagents.resolveMaxDepth(1)
    const request = {
      parent, agentOptions, prompt: [{ type: 'text' as const, text: prompt }],
      ...maxDepth === undefined ? {} : { maxDepth },
      ...cwd === undefined ? {} : { cwd },
    }
    if (legacy) {
      const spec: LegacyActivationSpec = { ...activation, request }
      const started = await Reflect.apply(ctx.subagents.startActivation, ctx.subagents, [spec]) as { childId: string }
      return { kind: 'activation', subagentId: started.childId }
    }
    const started = await ctx.subagents.startActivation({ ...activation, ...request, ...name === undefined ? {} : { name } })
    return { kind: 'activation', name: started.name }
  }
}
