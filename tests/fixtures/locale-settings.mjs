// Settings needs a profile, which the test Host lacks; describe only the locale entry's live config.
export function apply(ctx) {
  const locale = () => [...ctx.loader.entries()].find(entry => entry.options.id === "locale")
  ctx.provide("settings", { describe: () => [{ ns: "locale", value: { ...locale()?.options.config } }] })
}
