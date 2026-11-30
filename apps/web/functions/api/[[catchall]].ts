/**
 * Cloudflare Pages Function: Reverse Proxy for /api/*
 * Routes incoming API requests to the containerized NestJS Backend
 * Preserves Single-Domain Same-Origin Policy (Zero CORS issues)
 */

interface Env {
  BACKEND_ORIGIN_URL?: string;
}

interface EventContext {
  request: Request;
  env: Env;
}

export async function onRequest(context: EventContext): Promise<Response> {
  const { request, env } = context;

  // 1. Resolve Backend Origin URL from environment
  // In production, BACKEND_ORIGIN_URL is configured in Cloudflare Pages dashboard.
  const backendOrigin = env.BACKEND_ORIGIN_URL;

  if (!backendOrigin) {
    return new Response(
      JSON.stringify({
        statusCode: 502,
        error: 'Bad Gateway',
        message: 'Backend origin service is not configured (BACKEND_ORIGIN_URL missing in environment).',
      }),
      {
        status: 502,
        headers: {
          'Content-Type': 'application/json',
          'Cache-Control': 'no-store',
        },
      }
    );
  }

  // 2. Validate backend origin and construct destination target URL (prevents open-proxy / SSRF)
  let originUrl: URL;
  try {
    originUrl = new URL(backendOrigin);
    if (originUrl.protocol !== 'https:' && originUrl.protocol !== 'http:') {
      throw new Error('Invalid protocol');
    }
  } catch {
    return new Response(
      JSON.stringify({
        statusCode: 502,
        error: 'Bad Gateway',
        message: 'Backend origin service configuration is invalid.',
      }),
      {
        status: 502,
        headers: {
          'Content-Type': 'application/json',
          'Cache-Control': 'no-store',
        },
      }
    );
  }

  const originalUrl = new URL(request.url);
  if (!originalUrl.pathname.startsWith('/api/')) {
    return new Response(
      JSON.stringify({
        statusCode: 400,
        error: 'Bad Request',
        message: 'Invalid API proxy path.',
      }),
      {
        status: 400,
        headers: { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' },
      }
    );
  }

  const targetUrl = new URL(originalUrl.pathname + originalUrl.search, originUrl);
  if (targetUrl.origin !== originUrl.origin) {
    return new Response(
      JSON.stringify({
        statusCode: 400,
        error: 'Bad Request',
        message: 'Disallowed target origin.',
      }),
      {
        status: 400,
        headers: { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' },
      }
    );
  }

  // 3. Prepare proxy headers (preserves Authorization, Cookies, Content-Type; strips hop-by-hop & CF internals)
  const forwardedHeaders = new Headers(request.headers);
  forwardedHeaders.set('X-Forwarded-Host', originalUrl.host);
  forwardedHeaders.set('X-Forwarded-Proto', originalUrl.protocol.replace(':', ''));
  for (const h of [
    'host',
    'connection',
    'keep-alive',
    'transfer-encoding',
    'te',
    'upgrade',
    'cf-connecting-ip',
    'cf-ray',
    'cf-visitor',
  ]) {
    forwardedHeaders.delete(h);
  }

  // 4. Handle request body (avoid passing body for GET/HEAD)
  const isBodyAllowed = request.method !== 'GET' && request.method !== 'HEAD';
  const requestBody = isBodyAllowed ? request.body : null;

  try {
    // 5. Proxy the request with an upstream timeout of 25 seconds
    const controller = new AbortController();
    const timeoutId = setTimeout(() => controller.abort(), 25000);

    const upstreamResponse = await fetch(targetUrl.toString(), {
      method: request.method,
      headers: forwardedHeaders,
      body: requestBody,
      redirect: 'manual',
      signal: controller.signal,
    });

    clearTimeout(timeoutId);

    // 6. Return upstream response preserving status and response headers
    const responseHeaders = new Headers(upstreamResponse.headers);
    return new Response(upstreamResponse.body, {
      status: upstreamResponse.status,
      statusText: upstreamResponse.statusText,
      headers: responseHeaders,
    });
  } catch (err: unknown) {
    const isTimeout = (err as Error)?.name === 'AbortError';
    const statusCode = isTimeout ? 504 : 502;
    const errorMessage = isTimeout
      ? 'Gateway Timeout: Upstream backend service did not respond in time.'
      : 'Bad Gateway: Unable to connect to upstream backend service.';

    return new Response(
      JSON.stringify({
        statusCode,
        error: isTimeout ? 'Gateway Timeout' : 'Bad Gateway',
        message: errorMessage,
      }),
      {
        status: statusCode,
        headers: {
          'Content-Type': 'application/json',
          'Cache-Control': 'no-store',
        },
      }
    );
  }
}
