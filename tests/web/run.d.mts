export function assertChromiumAvailable(): string

export function openTrackedPage(
  browser: unknown,
  url: string,
  options?: {
    goto?: (page: unknown, targetUrl: string) => Promise<unknown>
    locale?: string
    viewport?: { width: number; height: number }
  },
): Promise<{
  context: unknown
  page: unknown
  errorSummary(): {
    pageErrorCount: number
    consoleErrorCount: number
    lastPageError: string | null
    lastConsoleError: string | null
  }
  assertClean(): void
}>

export function runWebE2E(options: {
  bin: string
  tgz: string
  version: string
}): Promise<Record<string, unknown>>
