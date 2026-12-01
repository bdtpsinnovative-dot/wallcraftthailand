export interface Env {
  ORIGIN_BASE_URL: string;
  EDGE_CACHE_PURGE_SECRET: string;
}

interface EdgeCache {
  match(request: Request): Promise<Response | undefined>;
  put(request: Request, response: Response): Promise<void>;
  purge(options: { tags: string[] }): Promise<void>;
}

interface WorkerExecutionContext {
  waitUntil(promise: Promise<unknown>): void;
  cache: EdgeCache;
}

const EDGE_TTL_SECONDS = 60;
const EDGE_TAG = 'visit-plans';

function noStore(response: Response): Response {
  const headers = new Headers(response.headers);
  headers.set('Cache-Control', 'no-store');
  headers.set('Cloudflare-CDN-Cache-Control', 'no-store');
  return new Response(response.body, { status: response.status, headers });
}

async function tokenDigest(token: string): Promise<string> {
  const hash = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(token));
  return [...new Uint8Array(hash)].map((part) => part.toString(16).padStart(2, '0')).join('');
}

function originRequest(request: Request, env: Env): Request {
  const incoming = new URL(request.url);
  const origin = new URL(`${incoming.pathname}${incoming.search}`, env.ORIGIN_BASE_URL);
  return new Request(origin, request);
}

export default {
  async fetch(request: Request, env: Env, ctx: WorkerExecutionContext): Promise<Response> {
    const url = new URL(request.url);
    if (url.pathname === '/__internal/visit-plans-cache/purge') {
      if (request.method !== 'POST' || request.headers.get('x-edge-cache-purge-secret') !== env.EDGE_CACHE_PURGE_SECRET) {
        return new Response('Unauthorized', { status: 401 });
      }
      await ctx.cache.purge({ tags: [EDGE_TAG] });
      return new Response(JSON.stringify({ success: true }), { headers: { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' } });
    }

    if (url.pathname !== '/api/v1/visit-plans' || request.method !== 'GET') {
      return fetch(originRequest(request, env));
    }

    const authorization = request.headers.get('Authorization') || '';
    if (!authorization.startsWith('Bearer ')) return noStore(await fetch(originRequest(request, env)));

    const keyUrl = new URL(request.url);
    keyUrl.searchParams.set('__edge_auth', await tokenDigest(authorization.slice(7)));
    const cacheKey = new Request(keyUrl, { method: 'GET' });
    const edgeCache = caches as unknown as EdgeCache;
    const cached = await edgeCache.match(cacheKey);
    if (cached) return noStore(cached);

    const originResponse = await fetch(originRequest(request, env));
    if (!originResponse.ok) return noStore(originResponse);

    const headers = new Headers(originResponse.headers);
    headers.set('Cache-Control', `public, max-age=0, s-maxage=${EDGE_TTL_SECONDS}`);
    headers.set('Cloudflare-CDN-Cache-Control', `public, max-age=${EDGE_TTL_SECONDS}`);
    headers.set('Cache-Tag', EDGE_TAG);
    const cachedResponse = new Response(originResponse.body, { status: originResponse.status, headers });
    ctx.waitUntil(edgeCache.put(cacheKey, cachedResponse.clone()));
    return noStore(cachedResponse);
  },
};
