import type { Context } from '@deepseek-ai/cordis'
import type {} from '@deepseek-ai/dsh-subagent'
import { assertSupportedJsonSchema, validateJsonSchemaValue, type ToolDefinition } from '@deepseek-ai/dsh-tools'
import { startChild, supportsContinuation } from './delegation-compat.ts'
import type { SubagentModel } from './schema.ts'

/** Run the official call unless the current turn captured a child route. */
export function delegationExecute(
  ctx: Pick<Context, 'get' | 'subagents'>,
  source: ToolDefinition,
  provider: 'spawn' | 'fork',
  modelFor: (exec: Parameters<ToolDefinition['execute']>[1]) => SubagentModel | undefined,
): ToolDefinition['execute'] {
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
    if (!supportsContinuation(backend)) {
      const llm = ctx.get('llm')
      if (llm === undefined) {
        throw new Error('cannot resolve the selected child LLM route because the `llm` service is unavailable')
      }
      const parentRoute = parent.model.current() ?? parent.options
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
    return startChild(ctx.subagents, { ...activation, ...request, ...name === undefined ? {} : { name } })
  }
}
