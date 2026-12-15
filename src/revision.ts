/**
 * How a policy row learns which preset revision it runs in.
 *
 * An installed plugin gets its own module instances of the packages that ship
 * with DSH, so `scopeOf` from `@deepseek-ai/dsh-scope` reads nothing here. The
 * registry hands a revision's scope key to the plugin that registered the
 * preset, and that plugin passes the key to the policy row by event. A policy
 * row recognises its agents through a service that only its revision provides.
 */
import type { Context } from '@deepseek-ai/cordis'
import type { ToolDefinition } from '@deepseek-ai/dsh-tools'
import type { Agent } from '@deepseek-ai/dsh-agent'
import type { CozySettings } from './index.ts'
import type { PromptPreset } from './prompt.ts'

export interface CozyPolicy {
  /** @param agent Agent to check. @returns Whether it is bound to this revision. */
  owns(agent: Agent): boolean
  /** @param agent Agent owned by this revision. @returns Its current turn snapshot. */
  promptFor(agent: Agent): PromptPreset
  /** Lookup the definitions that bind into PTC, not the root's model-direct entries. */
  registeredTool(name: string, scope?: object): ToolDefinition | undefined
}

export const settingsService = 'error0functionCozyPresetSettings'
export const policyService = 'error0functionCozyPresetPolicy'
export const revisionService = 'cozyPresetRevision'
export const revisionServiceLabel = (revision: string) => `cozy-preset:${revision}`
export const settingsChangedEvent = 'error0function-cozy-preset/settings-changed'
export const locateEvent = 'error0function-cozy-preset/locate'
export const scopeEvent = 'error0function-cozy-preset/scope'

/** Resolve an Agent's registered binding, including on hosts with a PTC root. */
export function registeredTool(ctx: Context, name: string, agent: Agent): ToolDefinition | undefined {
  const policy = ctx.agentPresets.serviceFor(agent, policyService)
  return policy === undefined ? ctx.tools.get(name, agent) : policy.registeredTool(name, agent)
}

declare module '@deepseek-ai/cordis' {
  interface Context {
    [policyService]: CozyPolicy
  }
  interface Events {
    /** Settings have been read from their committed volatile values. */
    [settingsChangedEvent](settings: CozySettings): void
    /** A policy row asks for the scope key of the revision named in its configuration. */
    [locateEvent](revision: string): void
    /** The plugin that registered that revision answers with its scope key. */
    [scopeEvent](revision: string, key: object, settings?: CozySettings): void
  }
}
