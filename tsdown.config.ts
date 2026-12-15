import { readFile } from 'node:fs/promises'
import { dirname, relative, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { transform } from 'lightningcss'
import { defineConfig, Rolldown } from 'tsdown'
import manifest from './package.json' with { type: 'json' }

const root = dirname(fileURLToPath(import.meta.url))
const prefix = '\0cozy-css:'
const suffix = '.js'
const marker = '/*__COZY_STYLES__*/'
const styles = new Map<string, { path: string; css: string }>()

export default defineConfig({
  entry: { client: 'src/client/index.ts' },
  outDir: 'lib', clean: false, platform: 'browser', format: 'cjs', dts: false,
  fixedExtension: false, sourcemap: true,
  deps: { neverBundle: [
    'react', 'react/jsx-runtime', 'zod', '@deepseek-ai/dsh-client-store', '@deepseek-ai/dsh-client-ui-primitives',
  ] },
  plugins: [{
    name: 'cozy-css-modules',
    resolveId(source, importer) {
      if (!source.endsWith('.module.css') || !importer) return null
      // Rolldown includes virtual module IDs in the distributed bundle.
      const path = relative(root, resolve(dirname(importer), source)).replaceAll('\\', '/')
      return prefix + path + suffix
    },
    async load(id) {
      if (!id.startsWith(prefix)) return null
      const path = id.slice(prefix.length, -suffix.length)
      const filename = resolve(root, path)
      this.addWatchFile(filename)
      const result = transform({ filename: path, code: await readFile(filename), cssModules: { pattern: '[hash]_[local]' }, minify: true })
      const classes = Object.fromEntries(Object.entries(result.exports ?? {}).map(([key, entry]) => [key, entry.name]))
      styles.set(id, { path, css: result.code.toString() })
      return { code: `export default ${JSON.stringify(classes)}`, moduleSideEffects: 'no-treeshake' }
    },
    renderChunk(code, chunk) {
      if (!chunk.isEntry) return null
      const start = code.indexOf(marker)
      if (start === -1 || code.indexOf(marker, start + marker.length) !== -1) {
        throw new Error('Cozy client bundle must contain one CSS metadata marker')
      }
      const resources = Object.keys(chunk.modules).flatMap(id => {
        const style = styles.get(id)
        return style ? [`${JSON.stringify(style.path)}: { text: () => ${JSON.stringify(style.css)} }`] : []
      })
      const output = new Rolldown.RolldownMagicString(code)
      output.overwrite(start, start + marker.length, `, meta: () => ({ stylesheets: {${resources.join(',')}} })`)
      return output
    },
  }],
  outputOptions: {
    entryFileNames: 'client.js',
    banner: `window.__ModuleLoader__.load({ id: ${JSON.stringify(manifest.name)}, factory: (require) => {`,
    intro: 'var module = { exports: {} }; var exports = module.exports;',
    footer: `return module.exports; }${marker} });`,
  },
})
