import { realpathSync } from 'node:fs'
import { registerHooks } from 'node:module'
import { fileURLToPath, pathToFileURL } from 'node:url'

// Some pnpm-created Windows junctions resolve only through the native realpath API.
if (process.platform === 'win32') {
  registerHooks({
    resolve(specifier, context, next) {
      const resolved = next(specifier, context)
      if (!resolved.url.startsWith('file:')) return resolved
      const url = new URL(resolved.url)
      const canonical = pathToFileURL(realpathSync.native(fileURLToPath(url)))
      canonical.search = url.search
      canonical.hash = url.hash
      return { ...resolved, url: canonical.href }
    },
  })
}
