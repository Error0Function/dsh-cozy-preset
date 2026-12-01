import { defineConfig } from "vitest/config"

const uiPackage = /^(@deepseek-ai\/dsh-client-ui-(?:primitives|slots))$/

export default defineConfig({
  resolve: { alias: [{ find: uiPackage, replacement: "$1/client" }] },
  plugins: [{
    name: "dsh-client-test-source",
    enforce: "pre",
    resolveId(id, importer, options) {
      // The client export registers browser factories; Vitest runs the same client entry from source.
      if (!id.endsWith("/client")) return
      const root = id.slice(0, -"/client".length)
      if (uiPackage.test(root)) return this.resolve(`${root}/src/client/index.ts`, importer, { ...options, skipSelf: true })
    },
  }],
  test: {
    server: { deps: { inline: [/dsh-client-ui-(?:primitives|slots)/, "katex"] } },
  },
})
