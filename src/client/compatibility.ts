type Directory = Pick<import('@deepseek-ai/dsh-api-settings-controller/types').ModelCatalog, 'groups' | 'failures'>
type CatalogRequest = () => Promise<{ ok: true; value: Directory } | { ok: false; error: unknown }>

export async function loadCatalog(models: { catalog: CatalogRequest } | undefined) {
  if (!models?.catalog) throw new Error('Missing model catalog service')
  const result = await models.catalog()
  if (!result.ok) throw result.error
  const { groups, failures } = result.value
  const unavailable = failures.length > 0
  return { groups, unavailable, failed: unavailable && !groups.some(group => group.models.length > 0) }
}
