import type { Context } from '@deepseek-ai/cordis'
import type {} from '@deepseek-ai/dsh-subagent'

type ActivationSpec = Parameters<Context['subagents']['startActivation']>[0]
type Subagents = Context['subagents']

const completionAnchor = ' This tool starts an independently managed subagent and immediately returns its name.'

/** Extract the official completion mechanics suffix when the host matches the 0.3.0-rc.1+ protocol. */
export function completionMechanics(officialDescription: string): string | undefined {
  const at = officialDescription.indexOf(completionAnchor)
  return at < 0 ? undefined : officialDescription.slice(at)
}

export function supportsContinuation(backend: NonNullable<ReturnType<Subagents['getProvider']>>) {
  return 'continuable' in backend && backend.continuable === true
}

export async function startChild(subagents: Subagents, spec: ActivationSpec) {
  const started = await subagents.startActivation(spec)
  return { kind: 'activation' as const, name: started.name }
}
