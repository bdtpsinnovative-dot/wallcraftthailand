export async function purgeVisitPlansEdgeCache(): Promise<void> {
  const endpoint = process.env.VISIT_PLANS_EDGE_PURGE_URL?.trim();
  const secret = process.env.EDGE_CACHE_PURGE_SECRET?.trim();
  if (!endpoint || !secret) {
    console.warn('[VisitPlans] Edge cache purge is not configured.');
    return;
  }
  const response = await fetch(endpoint, {
    method: 'POST',
    headers: { 'x-edge-cache-purge-secret': secret },
    cache: 'no-store',
  });
  if (!response.ok) throw new Error(`Visit-plan edge cache purge failed: HTTP ${response.status}`);
}
