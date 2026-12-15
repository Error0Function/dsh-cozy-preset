// Patch overlay for isolated real-browser Web E2E checks. Only Node built-ins may be imported.
import { realpathSync } from 'node:fs'
import { createRequire } from 'node:module'
import { dirname, join } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

const observerFile = join(dirname(fileURLToPath(import.meta.url)), 'observer.mjs')

export async function patches(bin) {
  const require = createRequire(realpathSync(bin))
  const base = require.resolve('@deepseek-ai/dsh-base/cordis.patch.yml')
  const { loadOptionalPatches } = await import(pathToFileURL(require.resolve('@deepseek-ai/dsh-app-boot')).href)
  const installed = loadOptionalPatches('web', base) ?? []
  const rows = [
    { id: 'agent-default-model', name: '@deepseek-ai/dsh-agent-default-model', disabled: false, config: { provider: 'cozy-web-main', model: 'main-alpha' } },
    { id: 'deepseek-account', disabled: true },
    { id: 'llm-deepseek', disabled: true },
    { id: 'llm-deepseek-account', disabled: true },
    { id: 'web', config: { searchProvider: 'cozy-web-search-stub', fetchProvider: 'http' } },
  ]
  const out = []
  for (const row of rows) {
    if (installed.some(patch => patch.insert?.some(entry => entry.id === row.id))) out.push(row)
    else out.push({ insert: [row] })
  }
  out.push({ id: 'connection', config: { trustedHosts: ['directory-picker.preview.invalid'] } })
  out.push({ insert: [{ id: 'cozy-web-observer', name: pathToFileURL(realpathSync(observerFile)).href }] })
  return out
}
