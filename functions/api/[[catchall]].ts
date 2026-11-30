/**
 * Monorepo Root Cloudflare Pages Function Entrypoint for /api/*
 *
 * When Cloudflare Pages builds from the repository root (default for pnpm workspaces),
 * it discovers Functions strictly under `<repo-root>/functions/`.
 * Re-exporting the single authoritative reverse-proxy handler from `apps/web/functions/api/[[catchall]].ts`
 * prevents POST/PUT/PATCH/DELETE `/api/*` requests from hitting the static asset server (HTTP 405)
 * without duplicating any proxy logic.
 */
export { onRequest } from '../../apps/web/functions/api/[[catchall]]';
