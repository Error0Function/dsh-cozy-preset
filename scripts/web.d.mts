export function parseWebCliArgs(argv?: string[]): {
  tgz: string | undefined
  version: string | undefined
  installBrowser: boolean
}

export function runWebSuite(options?: {
  tgz?: string
  version?: string
  installBrowser?: boolean
}): Promise<Record<string, unknown>>
