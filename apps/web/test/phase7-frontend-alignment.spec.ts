import { describe, it, expect, vi, afterEach } from 'vitest';
import { ApiError, apiClient, generateIdempotencyKey } from '../src/api/client';
import { checkPermission } from '../src/context/AuthContext';
import { NAVIGATION_GROUPS, canAccessNavItem, findNavItem } from '../src/config/navigation';
import { onRequest as rootApiProxyOnRequest } from '../../../functions/api/[[catchall]]';
import { buildUserScopePayload, classifyMemberScopes } from '../src/utils/userScopes';

describe('Phase 7 — Frontend API Client, RBAC & Navigation Alignment', () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('1. ApiClient unwraps standard { success: true, data } envelopes while preserving non-enveloped paginated responses (ZATCA)', async () => {
    const fetchMock = vi.spyOn(globalThis, 'fetch');

    // Standard envelope
    fetchMock.mockResolvedValueOnce(
      new Response(JSON.stringify({ success: true, data: { id: 'abc', name: 'Test' } }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      })
    );
    const std = await apiClient.get<{ id: string; name: string }>('/legal-entities');
    expect(std).toEqual({ id: 'abc', name: 'Test' });

    // Non-enveloped paginated ZATCA response ({ data, total, page, limit, totalPages })
    const zatcaPayload = {
      data: [{ id: 'doc-1', status: 'CLEARED' }],
      total: 1,
      page: 1,
      limit: 20,
      totalPages: 1,
    };
    fetchMock.mockResolvedValueOnce(
      new Response(JSON.stringify(zatcaPayload), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      })
    );
    const zatca = await apiClient.get<typeof zatcaPayload>('/api/v1/zatca/documents?limit=20');
    expect(zatca.data).toHaveLength(1);
    expect(zatca.total).toBe(1);
    expect(zatca.totalPages).toBe(1);
  });

  it('2. ApiClient extracts nested GlobalExceptionFilter { error: { message } } on 403 and attaches Idempotency-Key header', async () => {
    const fetchMock = vi.spyOn(globalThis, 'fetch');

    fetchMock.mockResolvedValueOnce(
      new Response(
        JSON.stringify({
          success: false,
          error: { statusCode: 403, code: 'FORBIDDEN', message: 'Missing permission: accounting.period.close' },
        }),
        { status: 403, headers: { 'Content-Type': 'application/json' } }
      )
    );

    await expect(apiClient.post('/accounting/fiscal-periods/1/close', {})).rejects.toThrow(
      'Missing permission: accounting.period.close'
    );

    // Verify Idempotency-Key header and 204 handling
    const key = generateIdempotencyKey('test');
    expect(key.startsWith('test-')).toBe(true);

    fetchMock.mockResolvedValueOnce(new Response(null, { status: 204 }));
    const res = await apiClient.post('/legal-entities', { name: 'Co' }, { idempotencyKey: key });
    expect(res).toBeUndefined();
    const sentHeaders = fetchMock.mock.calls[1]?.[1]?.headers as Headers;
    expect(sentHeaders.get('Idempotency-Key')).toBe(key);
  });

  it('3. checkPermission mirrors backend PermissionsGuard (wildcard *, TENANT_OWNER, hierarchical .manage, fail-closed)', () => {
    // Wildcard & TENANT_OWNER
    expect(checkPermission(['*'], { name: 'مالك المنشأة (Owner)' }, 'company.readiness.remediate')).toBe(true);
    expect(checkPermission([], { name: 'TENANT_OWNER' }, 'accounting.period.close')).toBe(true);

    // Zero-permission user MUST fail closed
    expect(checkPermission([], { name: 'STAFF' }, 'accounting.read')).toBe(false);

    // Exact match
    expect(checkPermission(['item.view'], { name: 'STAFF' }, 'item.view')).toBe(true);
    expect(checkPermission(['item.view'], { name: 'STAFF' }, 'item.create')).toBe(false);

    // Hierarchical .manage (2-part and 3+/4-part, strictly matching backend PermissionsGuard)
    expect(checkPermission(['accounting.manage'], { name: 'ACCOUNTANT' }, 'accounting.read')).toBe(true);
    expect(checkPermission(['accounting.vault.manage'], { name: 'TREASURER' }, 'accounting.vault.view')).toBe(true);
    expect(checkPermission(['accounting.manage'], { name: 'ACCOUNTANT' }, 'accounting.period.close')).toBe(false);
    expect(checkPermission(['company.remediation.manage'], { name: 'ADMIN_OPS' }, 'company.remediation.history.view')).toBe(true);
  });

  it('4. canAccessNavItem fails closed for zero-permission users, restricts cashiers, and uses real backend permissions', () => {
    const accountingItem = findNavItem('accounting')!;
    const catalogItem = findNavItem('catalog')!;
    const usersItem = findNavItem('users')!;
    const hrItem = findNavItem('hr')!;
    const zatcaItem = findNavItem('zatca-v2')!;
    const superAdminItem = findNavItem('super-admin')!;

    // Zero-permission user cannot access protected modules (fixes Sidebar C4 fail-open bug)
    const zeroCtx = {
      isPlatformAdmin: false,
      isCashierOnly: false,
      activeIndustries: ['RESTAURANT'],
      hasPermission: (code: string) => checkPermission([], { name: 'RESTRICTED' }, code),
    };
    expect(canAccessNavItem(accountingItem, zeroCtx)).toBe(false);
    expect(canAccessNavItem(usersItem, zeroCtx)).toBe(false);
    expect(canAccessNavItem(superAdminItem, zeroCtx)).toBe(false);

    // Users with real backend permissions gain access to their modules
    const scopedCtx = (perms: string[]) => ({
      isPlatformAdmin: false,
      isCashierOnly: false,
      activeIndustries: ['RESTAURANT'],
      hasPermission: (code: string) => checkPermission(perms, { name: 'STAFF' }, code),
    });
    expect(canAccessNavItem(catalogItem, scopedCtx(['item.view']))).toBe(true);
    expect(canAccessNavItem(usersItem, scopedCtx(['user.read']))).toBe(true);
    expect(canAccessNavItem(hrItem, scopedCtx(['hr.employee.read']))).toBe(true);
    expect(canAccessNavItem(zatcaItem, scopedCtx(['zatca.view']))).toBe(true);

    // Cashier-only users cannot access accounting or users even via CommandPalette
    const cashierCtx = {
      isPlatformAdmin: false,
      isCashierOnly: true,
      activeIndustries: ['RESTAURANT'],
      hasPermission: (code: string) => checkPermission(['*'], { name: 'CASHIER' }, code),
    };
    expect(canAccessNavItem(accountingItem, cashierCtx)).toBe(false);
    expect(canAccessNavItem(findNavItem('pos')!, cashierCtx)).toBe(true);

    // Ensure every group has unique item IDs
    const allIds = NAVIGATION_GROUPS.flatMap((g) => g.items.map((i) => i.id));
    expect(new Set(allIds).size).toBe(allIds.length);
  });

  it('5. Phase 11 OTP & ApiClient: parses valid /auth/request-verification response cleanly', async () => {
    const fetchMock = vi.spyOn(globalThis, 'fetch');
    fetchMock.mockResolvedValueOnce(
      new Response(
        JSON.stringify({
          success: true,
          data: {
            accepted: true,
            delivered: true,
            expiresInSeconds: 900,
            message: 'If the target is eligible, a verification code has been issued.',
          },
        }),
        { status: 201, headers: { 'Content-Type': 'application/json' } }
      )
    );

    const res = await apiClient.post<{ accepted: boolean; delivered: boolean; devPreviewCode?: string }>(
      '/auth/request-verification',
      { target: 'owner@example.com', purpose: 'EMAIL_VERIFY' }
    );
    expect(res.accepted).toBe(true);
    expect(res.delivered).toBe(true);
    expect(res.devPreviewCode).toBeUndefined();
  });

  it('6. Phase 11 OTP & ApiClient: handles HTML SPA fallback, empty/malformed responses, provider 503, 429 Retry-After, and timeout', async () => {
    const fetchMock = vi.spyOn(globalThis, 'fetch');
    const consoleErrSpy = vi.spyOn(console, 'error').mockImplementation(() => {});

    // 6A. HTML SPA fallback (200 OK text/html) -> actionable UNEXPECTED_HTML_RESPONSE
    fetchMock.mockResolvedValueOnce(
      new Response('<!doctype html><html><body>SPA</body></html>', {
        status: 200,
        headers: { 'Content-Type': 'text/html; charset=utf-8' },
      })
    );
    try {
      await apiClient.post('/auth/request-verification', { target: 'a@b.com', purpose: 'EMAIL_VERIFY' });
      expect.unreachable('Expected ApiError on HTML fallback');
    } catch (err) {
      expect(err).toBeInstanceOf(ApiError);
      expect((err as ApiError).errorCode).toBe('UNEXPECTED_HTML_RESPONSE');
      expect((err as ApiError).message).toContain('HTML');
    }

    // 6B. Empty non-JSON 200 response -> INVALID_SERVER_RESPONSE with status code
    fetchMock.mockResolvedValueOnce(new Response('', { status: 200 }));
    try {
      await apiClient.post('/auth/request-verification', { target: 'a@b.com', purpose: 'EMAIL_VERIFY' });
      expect.unreachable('Expected ApiError on empty body');
    } catch (err) {
      expect(err).toBeInstanceOf(ApiError);
      expect((err as ApiError).errorCode).toBe('INVALID_SERVER_RESPONSE');
      expect((err as ApiError).message).toContain('200');
    }

    // 6C. Email provider failure (503 JSON) -> truthful Arabic message preserved
    fetchMock.mockResolvedValueOnce(
      new Response(
        JSON.stringify({
          success: false,
          error: {
            statusCode: 503,
            code: 'EMAIL_DELIVERY_FAILED',
            message: 'تعذر إرسال رمز التحقق عبر مزود البريد الإلكتروني حالياً. يرجى المحاولة مرة أخرى بعد قليل.',
          },
        }),
        { status: 503, headers: { 'Content-Type': 'application/json' } }
      )
    );
    try {
      await apiClient.post('/auth/request-verification', { target: 'a@b.com', purpose: 'EMAIL_VERIFY' });
      expect.unreachable('Expected ApiError on 503');
    } catch (err) {
      expect(err).toBeInstanceOf(ApiError);
      expect((err as ApiError).statusCode).toBe(503);
      expect((err as ApiError).errorCode).toBe('EMAIL_DELIVERY_FAILED');
      expect((err as ApiError).message).toContain('مزود البريد الإلكتروني');
    }

    // 6D. Rate limit (429 with Retry-After header, both JSON and plain text)
    fetchMock.mockResolvedValueOnce(
      new Response('Too Many Requests', {
        status: 429,
        headers: { 'Content-Type': 'text/plain', 'Retry-After': '45' },
      })
    );
    try {
      await apiClient.post('/auth/request-verification', { target: 'a@b.com', purpose: 'EMAIL_VERIFY' });
      expect.unreachable('Expected ApiError on 429');
    } catch (err) {
      expect(err).toBeInstanceOf(ApiError);
      expect((err as ApiError).statusCode).toBe(429);
      expect((err as ApiError).errorCode).toBe('RATE_LIMITED');
      expect((err as ApiError).retryAfterSeconds).toBe(45);
      expect((err as ApiError).message).toContain('45');
    }

    // 6E. Timeout (AbortError) -> 504 Arabic timeout message
    const abortErr = new Error('Aborted');
    abortErr.name = 'AbortError';
    fetchMock.mockRejectedValueOnce(abortErr);
    try {
      await apiClient.post('/auth/request-verification', { target: 'a@b.com', purpose: 'EMAIL_VERIFY' });
      expect.unreachable('Expected ApiError on timeout');
    } catch (err) {
      expect(err).toBeInstanceOf(ApiError);
      expect((err as ApiError).statusCode).toBe(504);
      expect((err as ApiError).message).toContain('انتهت مهلة الاتصال');
    }

    // Ensure diagnostic log never leaks email addresses or secrets
    const loggedText = JSON.stringify(consoleErrSpy.mock.calls);
    expect(loggedText).not.toContain('a@b.com');
  });

  it('7. Phase 11.2 HTTP 405 & Root Cloudflare Pages /api/* Proxy: handles 405 transparently and proxies POST /api/v1/auth/request-verification', async () => {
    const fetchMock = vi.spyOn(globalThis, 'fetch');
    vi.spyOn(console, 'error').mockImplementation(() => {});

    // 7A. Empty HTTP 405 (static host / missing proxy) -> explicit METHOD_NOT_ALLOWED diagnostic
    fetchMock.mockResolvedValueOnce(new Response('', { status: 405 }));
    try {
      await apiClient.post('/auth/request-verification', { target: 'user@example.com', purpose: 'EMAIL_VERIFY' });
      expect.unreachable('Expected ApiError on 405');
    } catch (err) {
      expect(err).toBeInstanceOf(ApiError);
      expect((err as ApiError).statusCode).toBe(405);
      expect((err as ApiError).errorCode).toBe('METHOD_NOT_ALLOWED');
      expect((err as ApiError).message).toContain('405');
    }

    // 7B. Root Cloudflare Pages Function returns truthful 502 JSON when BACKEND_ORIGIN_URL is unset (never 405)
    const missingEnvRes = await rootApiProxyOnRequest({
      request: new Request('https://app.example.pages.dev/api/v1/auth/request-verification', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ target: 'user@example.com', purpose: 'EMAIL_VERIFY' }),
      }),
      env: {},
    });
    expect(missingEnvRes.status).toBe(502);
    const missingEnvJson = (await missingEnvRes.json()) as any;
    expect(missingEnvJson.message).toContain('BACKEND_ORIGIN_URL');

    // 7C. Root Cloudflare Pages Function proxies POST /api/v1/auth/request-verification to BACKEND_ORIGIN_URL
    fetchMock.mockResolvedValueOnce(
      new Response(
        JSON.stringify({
          success: true,
          data: { accepted: true, delivered: true, expiresInSeconds: 900 },
        }),
        { status: 201, headers: { 'Content-Type': 'application/json' } }
      )
    );
    const proxiedRes = await rootApiProxyOnRequest({
      request: new Request('https://app.example.pages.dev/api/v1/auth/request-verification', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ target: 'user@example.com', purpose: 'EMAIL_VERIFY' }),
      }),
      env: { BACKEND_ORIGIN_URL: 'https://api-staging.example.com' },
    });
    expect(proxiedRes.status).toBe(201);
    const proxiedJson = (await proxiedRes.json()) as any;
    expect(proxiedJson.success).toBe(true);
    expect(proxiedJson.data.accepted).toBe(true);
    expect(fetchMock).toHaveBeenLastCalledWith(
      'https://api-staging.example.com/api/v1/auth/request-verification',
      expect.objectContaining({ method: 'POST' })
    );

    // 7D. Proxy forwards GET + query params, PATCH/DELETE, Authorization header, and rejects non-/api/ paths
    fetchMock.mockResolvedValueOnce(
      new Response(JSON.stringify({ success: true, data: [] }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      })
    );
    const getRes = await rootApiProxyOnRequest({
      request: new Request('https://app.example.pages.dev/api/v1/saas/public/plans?active=true', {
        method: 'GET',
        headers: { Authorization: 'Bearer test-token', 'cf-ray': 'strip-me' },
      }),
      env: { BACKEND_ORIGIN_URL: 'https://api-staging.example.com' },
    });
    expect(getRes.status).toBe(200);
    const lastCall = fetchMock.mock.calls[fetchMock.mock.calls.length - 1];
    expect(lastCall?.[0]).toBe('https://api-staging.example.com/api/v1/saas/public/plans?active=true');
    const fwdHeaders = lastCall?.[1]?.headers as Headers;
    expect(fwdHeaders.get('authorization')).toBe('Bearer test-token');
    expect(fwdHeaders.get('cf-ray')).toBeNull();

    // Non-/api/ path rejected cleanly (prevents open-proxy abuse)
    const badPathRes = await rootApiProxyOnRequest({
      request: new Request('https://app.example.pages.dev/not-api/secret', { method: 'GET' }),
      env: { BACKEND_ORIGIN_URL: 'https://api-staging.example.com' },
    });
    expect(badPathRes.status).toBe(400);
  });

  it('8. Phase 12A.2 User Scopes: empty branch scope means NO_ACCESS (never ALL_BRANCHES) and TENANT mode emits explicit tenant scope', () => {
    const tenantId = '11111111-1111-4111-8111-111111111111';
    const branch1 = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaa1';
    const branch2 = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaa2';

    // Empty scopes MUST classify as NO_ACCESS, NEVER ALL_BRANCHES
    expect(classifyMemberScopes([])).toEqual({
      kind: 'NO_ACCESS',
      mode: 'NONE',
      branchIds: [],
      allowScopes: [],
    });

    // Explicit TENANT ALLOW classifies as ALL_BRANCHES
    expect(
      classifyMemberScopes([{ scopeType: 'TENANT', scopeId: tenantId, accessMode: 'ALLOW' }]).kind
    ).toBe('ALL_BRANCHES');

    // Explicit TENANT DENY overrides ALLOW and classifies as NO_ACCESS
    expect(
      classifyMemberScopes([
        { scopeType: 'TENANT', scopeId: tenantId, accessMode: 'ALLOW' },
        { scopeType: 'TENANT', scopeId: tenantId, accessMode: 'DENY' },
      ]).kind
    ).toBe('NO_ACCESS');

    // Branch-scoped membership classifies as SCOPED with exact branch IDs
    const scoped = classifyMemberScopes([
      { scopeType: 'BRANCH', scopeId: branch1, accessMode: 'ALLOW' },
      { scopeType: 'BRANCH', scopeId: branch2, accessMode: 'ALLOW' },
    ]);
    expect(scoped.kind).toBe('SCOPED');
    expect(scoped.mode).toBe('BRANCHES');
    expect(scoped.branchIds).toEqual([branch1, branch2]);

    // Explicit payload builders
    expect(buildUserScopePayload('TENANT', tenantId, [])).toEqual([
      { scopeType: 'TENANT', scopeId: tenantId },
    ]);
    expect(buildUserScopePayload('NONE', tenantId, [branch1])).toEqual([]);
    expect(buildUserScopePayload('BRANCHES', tenantId, [branch1, branch1, branch2])).toEqual([
      { scopeType: 'BRANCH', scopeId: branch1 },
      { scopeType: 'BRANCH', scopeId: branch2 },
    ]);
    expect(() => buildUserScopePayload('TENANT', null, [])).toThrow();
  });
});
