# Visit-plan Edge cache

This is the only cache for the authenticated `GET /api/v1/visit-plans` endpoint. The mobile app receives `Cache-Control: no-store`; it does not retain visit plans locally. Next.js also sends `no-store` for this route.

## Deploy

1. From this folder, install the dev dependency and authenticate Wrangler.
2. Set `ORIGIN_BASE_URL` to the origin URL that bypasses this Worker route (for example the Vercel deployment URL).
3. Generate a long random `EDGE_CACHE_PURGE_SECRET` and set it in both the Worker and the `wallcraft-next` deployment.
4. Set `VISIT_PLANS_EDGE_PURGE_URL` in `wallcraft-next` to the Worker `workers.dev` URL plus `/__internal/visit-plans-cache/purge`.
5. Add a Worker route for `www.wallcraftthailand.com/api/v1/visit-plans*`.
6. Add a Supabase Database Webhook for `INSERT`, `UPDATE`, and `DELETE` on `public.visit_plans` that POSTs to the same purge URL with header `x-edge-cache-purge-secret`. This is required because some admin pages write directly to Supabase rather than through Next.js.

The cache key includes the requested date range and a SHA-256 digest of the Bearer token. The token itself is never stored in a key or response. Entries are tagged `visit-plans`, expire after 60 seconds, and are purged immediately after mutations.
