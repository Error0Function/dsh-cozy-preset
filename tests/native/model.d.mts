export interface FixtureProviderModel {
  provider: string
  id: string
  name: string
  systemPromptUpdate?: string
  context?: { contextWindow: number }
  defaultMaxTokens?: number
  reasoning?: {
    efforts: Array<{ id: string; name?: string; description?: string }>
    defaultEffort?: string
  }
}

export interface FixtureProviderEntry {
  displayName: string
  models: Record<string, FixtureProviderModel>
}

export function createAdapter(
  requests?: unknown[],
  toolSteps?: Map<string, unknown>,
  options?: {
    providers?: Record<string, FixtureProviderEntry>
    onTurn?: (req: unknown) => unknown
    listModelsOverride?: (provider: string) => Promise<unknown> | unknown
  },
): {
  providerInfo(id: string): { id: string; name: string }
  providerRetryPolicy(): undefined
  listModels(provider: string): Promise<unknown[]>
  resolveModel(provider: string, model: string): Promise<unknown>
  prepareCall(provider: string, model: string): Promise<unknown>
}
