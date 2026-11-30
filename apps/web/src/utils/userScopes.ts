export type UserScopeMode = 'TENANT' | 'BRANCHES' | 'NONE';

export interface MemberScopeEntry {
  id?: string;
  scopeType: string;
  scopeId: string;
  accessMode?: string;
}

export interface ScopePayloadItem {
  scopeType: 'TENANT' | 'BRANCH';
  scopeId: string;
}

export interface ScopeClassification {
  kind: 'ALL_BRANCHES' | 'SCOPED' | 'NO_ACCESS';
  mode: UserScopeMode;
  branchIds: string[];
  allowScopes: MemberScopeEntry[];
}

/**
 * Classifies a user's membership scopes using fail-closed semantics matching backend OperationsFrameworkService:
 * - Empty scopes (or only DENY scopes) ALWAYS means NO_ACCESS — NEVER All Branches.
 * - Explicit TENANT or GLOBAL ALLOW scope (without TENANT/GLOBAL DENY) means ALL_BRANCHES.
 * - Otherwise SCOPED to the specific assigned entities/branches.
 */
export function classifyMemberScopes(scopes?: MemberScopeEntry[] | null): ScopeClassification {
  const list = Array.isArray(scopes) ? scopes : [];
  const denyScopes = list.filter((s) => (s.accessMode ?? 'ALLOW').toUpperCase() === 'DENY');
  const allowScopes = list.filter((s) => (s.accessMode ?? 'ALLOW').toUpperCase() !== 'DENY');

  const hasBroadDeny = denyScopes.some((s) => {
    const t = String(s.scopeType).toUpperCase();
    return t === 'GLOBAL' || t === 'TENANT';
  });

  if (allowScopes.length === 0 || hasBroadDeny) {
    return {
      kind: 'NO_ACCESS',
      mode: 'NONE',
      branchIds: [],
      allowScopes: [],
    };
  }

  const hasExplicitAllBranches = allowScopes.some((s) => {
    const t = String(s.scopeType).toUpperCase();
    return t === 'TENANT' || t === 'GLOBAL';
  });

  if (hasExplicitAllBranches) {
    return {
      kind: 'ALL_BRANCHES',
      mode: 'TENANT',
      branchIds: [],
      allowScopes,
    };
  }

  const branchIds = Array.from(
    new Set(
      allowScopes
        .filter((s) => String(s.scopeType).toUpperCase() === 'BRANCH')
        .map((s) => s.scopeId)
    )
  );

  return {
    kind: 'SCOPED',
    mode: 'BRANCHES',
    branchIds,
    allowScopes,
  };
}

/**
 * Builds an explicit API payload for POST /users and PUT /users/:id/scopes.
 * - 'TENANT' emits an explicit TENANT scope for the active tenant (never an empty array).
 * - 'BRANCHES' emits deduplicated BRANCH scopes.
 * - 'NONE' emits [] (explicitly no branch access).
 */
export function buildUserScopePayload(
  mode: UserScopeMode,
  activeTenantId: string | null | undefined,
  selectedBranchIds: string[]
): ScopePayloadItem[] {
  if (mode === 'TENANT') {
    if (!activeTenantId) {
      throw new Error('معرّف المنشأة غير متوفر لإسناد نطاق شامل.');
    }
    return [{ scopeType: 'TENANT', scopeId: activeTenantId }];
  }

  if (mode === 'BRANCHES') {
    const uniqueBranchIds = Array.from(new Set(selectedBranchIds.filter(Boolean)));
    return uniqueBranchIds.map((branchId) => ({
      scopeType: 'BRANCH' as const,
      scopeId: branchId,
    }));
  }

  return [];
}
