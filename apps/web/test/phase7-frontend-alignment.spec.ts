import { describe, it, expect, vi, afterEach } from 'vitest';
import { apiClient, generateIdempotencyKey } from '../src/api/client';
import { checkPermission } from '../src/context/AuthContext';
import { NAVIGATION_GROUPS, canAccessNavItem, findNavItem } from '../src/config/navigation';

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
});
