export const stepBudgetMs: number
export function run(
  name: string,
  command: string,
  args?: readonly string[],
  options?: {
    cwd?: string
    env?: Record<string, string | undefined>
    capture?: boolean
    echo?: boolean
    allowFailure?: boolean
    quiet?: boolean
    timeoutMs?: number
    enforceProcessBudget?: boolean
  },
): Promise<{ code?: number; lines: string[]; stdout: string }>
export function sanitizeDiagnosticText(text: unknown, secrets?: readonly unknown[]): string
export function sanitizeDiagnosticError(error: unknown, secrets?: readonly unknown[]): Error
export function assertCozyEnabledInConfigDump(
  yamlText: string,
  options?: {
    bin?: string
    profile?: string
    expectedName?: string
    parseEntries?: (yaml: string) => unknown[]
  },
): Promise<{
  profile: string | null
  entryId: string | null
  entryName: string
  disabled: boolean
  entryCount: number
  hasCozyLayerHeader: boolean
}>
