// Extra patch rows for the native probe. Only Node built-ins may be imported here.
import { realpathSync } from 'node:fs'
import { createRequire } from 'node:module'
import { pathToFileURL } from 'node:url'

export async function patches(bin) {
  // With pnpm's isolated layout the CLI's dependencies sit next to its real path, not the node_modules link.
  const require = createRequire(realpathSync(bin))
  const base = require.resolve('@deepseek-ai/dsh-base/cordis.patch.yml')
  const { loadOptionalPatches } = await import(pathToFileURL(require.resolve('@deepseek-ai/dsh-app-boot')).href)
  const installed = loadOptionalPatches('headless', base) ?? []
  const row = { id: 'agent-preset-registry', name: '@deepseek-ai/dsh-agent-preset-registry', disabled: false, config: { default: 'cozy-solo' } }
  return installed.some(patch => patch.insert?.some(entry => entry.id === row.id)) ? [row] : [{ insert: [row] }]
}
