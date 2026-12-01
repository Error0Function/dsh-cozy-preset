// Register an inspection service so the official tool can appear without invoking it.
export function apply(ctx) {
  ctx.provide("cordisInspect", Object.create(null))
}
