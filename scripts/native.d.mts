export interface NativeRuntimeLoadEvidence {
  cozyEntryFound: boolean
  cozySettingsRegistered: boolean
  presetLibraryRegistered: boolean
  modesLoaded: string[]
  rosterPresetCount?: number
}

export interface NativeFunctionalEvidence {
  results: unknown[]
  delegation: unknown[]
  presetLibrary: boolean
}

export interface NativeProbeResult {
  actualCliVersion: string
  configurationExport: {
    profile: string | null
    entryId: string | null
    entryName: string
    disabled: boolean
    entryCount: number
    hasCozyLayerHeader: boolean
  }
  runtimeLoad: NativeRuntimeLoadEvidence
  functional: NativeFunctionalEvidence
}

export function assertNativeProbeEvidence(summary: unknown): {
  runtimeLoad: NativeRuntimeLoadEvidence
  functional: NativeFunctionalEvidence
}

export function parseNativeProbeSummary(
  probeRun: { stdout?: string; lines?: readonly string[] } | readonly string[],
): {
  runtimeLoad: NativeRuntimeLoadEvidence
  functional: NativeFunctionalEvidence
}

export function nativeProbe(
  version: string,
  install: (cli: (name: string, args: string[], overrides?: Record<string, unknown>) => Promise<unknown>, options: { cwd: string; env: Record<string, string | undefined> }) => Promise<unknown>,
  deps?: {
    probeFilePath?: string
    scratchDir?: (prefix: string) => string
    fetchDsh?: (version: string) => Promise<string>
    run?: (name: string, command: string, args: string[], options?: Record<string, unknown>) => Promise<{ code?: number; stdout?: string; lines?: string[] }>
    assertCozyEnabledInConfigDump?: (yaml: string, options?: Record<string, unknown>) => Promise<NativeProbeResult['configurationExport']>
    reportHome?: (home: string) => void
    loadPatches?: (bin: string) => Promise<unknown[]>
  },
): Promise<NativeProbeResult>

export function probeArchive(input?: string, version?: string, deps?: Parameters<typeof nativeProbe>[2]): Promise<NativeProbeResult>

export function parseNativeCliArgs(argv?: readonly string[]): {
  input: string | undefined
  version: string
}
