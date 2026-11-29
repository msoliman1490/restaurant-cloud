import React, { createContext, useContext, useState, useEffect, useCallback } from 'react';
import {
  User,
  TenantRef,
  RoleRef,
  LegalEntity,
  Branch,
  TenantHierarchy,
  LoginResponseData,
} from '../api/types';
import { apiClient } from '../api/client';

interface AuthState {
  user: User | null;
  token: string | null;
  role: RoleRef | null;
  permissions: string[];
  activeTenant: TenantRef | null;
  availableTenants: TenantRef[];
  activeLegalEntity: LegalEntity | null;
  activeBranch: Branch | null;
  hierarchy: TenantHierarchy | null;
  contextVersion: number;
  isAuthenticated: boolean;
  isLoading: boolean;
}

interface AuthContextType extends AuthState {
  login: (email: string, password: string, tenantCode?: string) => Promise<void>;
  establishSession: (
    token: string,
    user: User,
    activeTenant: TenantRef
  ) => Promise<void>;
  logout: () => void;
  selectTenant: (tenantCode: string) => Promise<void>;
  selectLegalEntity: (legalEntityId: string) => void;
  selectBranch: (branchId: string) => void;
  hasPermission: (permissionCode: string) => boolean;
  hasAnyPermission: (permissionCodes: string[]) => boolean;
  refreshHierarchy: () => Promise<void>;
}

/**
 * Authoritative frontend RBAC check mirroring backend PermissionsGuard:
 * - Wildcard '*' or OWNER / ADMIN / TENANT_OWNER roles grant access.
 * - Hierarchical '.manage' scopes (e.g. 'accounting.vault.manage' or 'accounting.manage')
 *   cover all sibling actions under that resource prefix.
 */
export function checkPermission(
  permissions: string[] | undefined | null,
  role: RoleRef | null | undefined,
  permissionCode: string
): boolean {
  const scopes = Array.isArray(permissions) ? permissions : [];
  const roleCode = (role as any)?.code as string | undefined;
  const roleName = role?.name;

  if (
    scopes.includes('*') ||
    roleCode === 'TENANT_OWNER' ||
    roleName === 'TENANT_OWNER' ||
    roleName === 'OWNER' ||
    roleName === 'ADMIN'
  ) {
    return true;
  }

  if (scopes.includes(permissionCode)) {
    return true;
  }

  const parts = permissionCode.split('.');
  if (parts.length === 2 && scopes.includes(`${parts[0]}.manage`)) {
    return true;
  }
  if (parts.length >= 3 && scopes.includes(`${parts[0]}.${parts[1]}.manage`)) {
    return true;
  }
  return false;
}

const AuthContext = createContext<AuthContextType | undefined>(undefined);

const SESSION_STORAGE_KEY = 'restaurant_cloud_session';

function persistContextIds(activeLegalEntityId?: string | null, activeBranchId?: string | null) {
  try {
    const raw = sessionStorage.getItem(SESSION_STORAGE_KEY);
    if (!raw) return;
    const parsed = JSON.parse(raw);
    parsed.activeLegalEntityId = activeLegalEntityId ?? null;
    parsed.activeBranchId = activeBranchId ?? null;
    sessionStorage.setItem(SESSION_STORAGE_KEY, JSON.stringify(parsed));
  } catch {
    // Ignore storage errors in restricted contexts
  }
}

function clearTenantClientCaches() {
  try {
    sessionStorage.removeItem(SESSION_STORAGE_KEY);
  } catch {
    // Ignore
  }
  try {
    const keysToRemove: string[] = [];
    for (let i = 0; i < localStorage.length; i++) {
      const k = localStorage.key(i);
      if (
        k &&
        (k.startsWith('rc_pos_held_orders_v1_') ||
          k === 'rc_offline_pos_orders_v1' ||
          k === 'rc_offline_pos_leases_v1')
      ) {
        keysToRemove.push(k);
      }
    }
    keysToRemove.forEach((k) => localStorage.removeItem(k));
  } catch {
    // Ignore
  }
}

export const AuthProvider: React.FC<{ children: React.ReactNode }> = ({ children }) => {
  const [state, setState] = useState<AuthState>({
    user: null,
    token: null,
    role: null,
    permissions: [],
    activeTenant: null,
    availableTenants: [],
    activeLegalEntity: null,
    activeBranch: null,
    hierarchy: null,
    contextVersion: 0,
    isAuthenticated: false,
    isLoading: true,
  });

  const logout = useCallback(() => {
    apiClient.setToken(null);
    clearTenantClientCaches();
    setState({
      user: null,
      token: null,
      role: null,
      permissions: [],
      activeTenant: null,
      availableTenants: [],
      activeLegalEntity: null,
      activeBranch: null,
      hierarchy: null,
      contextVersion: 0,
      isAuthenticated: false,
      isLoading: false,
    });
  }, []);

  const loadHierarchy = useCallback(async (): Promise<TenantHierarchy | null> => {
    try {
      const hierarchy = await apiClient.get<TenantHierarchy>('/tenants/hierarchy');
      return hierarchy;
    } catch {
      return null;
    }
  }, []);

  // Set up 401 interceptor
  useEffect(() => {
    apiClient.setOnUnauthorized(logout);
    return () => apiClient.setOnUnauthorized(null);
  }, [logout]);

  // Session re-hydration on initial load (tab reload survival via sessionStorage)
  useEffect(() => {
    const restoreSession = async () => {
      try {
        const stored = sessionStorage.getItem(SESSION_STORAGE_KEY);
        if (!stored) {
          setState((prev) => ({ ...prev, isLoading: false }));
          return;
        }

        const parsed = JSON.parse(stored) as {
          token: string;
          user: User;
          role: RoleRef | null;
          permissions: string[];
          activeTenant: TenantRef;
          availableTenants: TenantRef[];
          activeLegalEntityId?: string;
          activeBranchId?: string;
        };

        apiClient.setToken(parsed.token);

        // Live re-validation with backend
        const me = await apiClient.get<{
          user: User;
          role: RoleRef;
          activeTenant: TenantRef;
          permissions: string[];
          availableTenants: TenantRef[];
        }>('/auth/me');

        const hierarchy = await loadHierarchy();

        // Keep activeBranch and activeLegalEntity strictly consistent on restore
        const matchedBranch =
          hierarchy?.branches.find((b) => b.id === parsed.activeBranchId) || null;
        const matchedEntity =
          (matchedBranch
            ? hierarchy?.legalEntities.find((e) => e.id === matchedBranch.legalEntityId)
            : null) ||
          hierarchy?.legalEntities.find((e) => e.id === parsed.activeLegalEntityId) ||
          hierarchy?.legalEntities[0] ||
          null;
        const activeBranch =
          matchedBranch ||
          (matchedEntity
            ? hierarchy?.branches.find((b) => b.legalEntityId === matchedEntity.id) || null
            : hierarchy?.branches[0] || null);

        setState({
          user: me.user,
          token: parsed.token,
          role: me.role,
          permissions: me.permissions,
          activeTenant: me.activeTenant,
          availableTenants: me.availableTenants,
          activeLegalEntity: matchedEntity,
          activeBranch,
          hierarchy,
          contextVersion: 1,
          isAuthenticated: true,
          isLoading: false,
        });
      } catch (err) {
        // If live token revalidation fails, wipe stale session cleanly
        logout();
      }
    };

    restoreSession();
  }, [loadHierarchy, logout]);

  const login = async (email: string, password: string, tenantCode?: string) => {
    const cleanPayload = {
      email: email.trim().toLowerCase(),
      password,
      tenantCode: tenantCode?.trim() || undefined,
    };

    const data = await apiClient.post<LoginResponseData>('/auth/login', cleanPayload);

    apiClient.setToken(data.token);

    // Fetch tenant organizational hierarchy
    const hierarchy = await loadHierarchy();
    const firstEntity = hierarchy?.legalEntities[0] || null;
    const firstBranch =
      (firstEntity
        ? hierarchy?.branches.find((b) => b.legalEntityId === firstEntity.id)
        : null) ||
      hierarchy?.branches[0] ||
      null;

    const newState: AuthState = {
      user: data.user,
      token: data.token,
      role: data.role,
      permissions: data.permissions || [],
      activeTenant: data.activeTenant,
      availableTenants: data.availableTenants || [data.activeTenant],
      activeLegalEntity: firstEntity,
      activeBranch: firstBranch,
      hierarchy,
      contextVersion: 1,
      isAuthenticated: true,
      isLoading: false,
    };

    // Save session in sessionStorage (isolated to current browser tab)
    try {
      sessionStorage.setItem(
        SESSION_STORAGE_KEY,
        JSON.stringify({
          token: data.token,
          user: data.user,
          role: data.role,
          permissions: data.permissions,
          activeTenant: data.activeTenant,
          availableTenants: data.availableTenants,
          activeLegalEntityId: firstEntity?.id,
          activeBranchId: firstBranch?.id,
        })
      );
    } catch {
      // Ignore
    }

    setState(newState);
  };

  const establishSession = async (
    token: string,
    user: User,
    activeTenant: TenantRef
  ) => {
    apiClient.setToken(token);
    const hierarchy = await loadHierarchy();
    const firstEntity = hierarchy?.legalEntities[0] || null;
    const firstBranch =
      (firstEntity
        ? hierarchy?.branches.find((b) => b.legalEntityId === firstEntity.id)
        : null) ||
      hierarchy?.branches[0] ||
      null;
    const role: RoleRef = { name: 'TENANT_OWNER' };
    const permissions = ['*'];
    const availableTenants = [activeTenant];

    try {
      sessionStorage.setItem(
        SESSION_STORAGE_KEY,
        JSON.stringify({
          token,
          user,
          role,
          permissions,
          activeTenant,
          availableTenants,
          activeLegalEntityId: firstEntity?.id,
          activeBranchId: firstBranch?.id,
        })
      );
    } catch {
      // Ignore
    }

    setState({
      user,
      token,
      role,
      permissions,
      activeTenant,
      availableTenants,
      activeLegalEntity: firstEntity,
      activeBranch: firstBranch,
      hierarchy,
      contextVersion: 1,
      isAuthenticated: true,
      isLoading: false,
    });
  };

  const selectLegalEntity = (legalEntityId: string) => {
    if (!state.hierarchy) return;
    const entity = state.hierarchy.legalEntities.find((e) => e.id === legalEntityId);
    if (!entity) return;

    const entityBranch =
      state.hierarchy.branches.find((b) => b.legalEntityId === entity.id) || null;

    persistContextIds(entity.id, entityBranch?.id ?? null);
    setState((prev) => ({
      ...prev,
      activeLegalEntity: entity,
      activeBranch: entityBranch,
      contextVersion: prev.contextVersion + 1,
    }));
  };

  const selectBranch = (branchId: string) => {
    if (!state.hierarchy) return;
    const branch = state.hierarchy.branches.find((b) => b.id === branchId);
    if (!branch) return;

    const entity =
      state.hierarchy.legalEntities.find((e) => e.id === branch.legalEntityId) ||
      state.activeLegalEntity;

    persistContextIds(entity?.id ?? null, branch.id);
    setState((prev) => ({
      ...prev,
      activeBranch: branch,
      activeLegalEntity: entity,
      contextVersion: prev.contextVersion + 1,
    }));
  };

  const selectTenant = async (_tenantCode: string) => {
    // Switching tenants requires re-authenticating to obtain a tenant-scoped JWT.
    // Never send an empty password to /auth/login; clear current session cleanly so the user signs into the target tenant.
    logout();
  };

  const hasPermission = (permissionCode: string): boolean => {
    if (!state.isAuthenticated) return false;
    return checkPermission(state.permissions, state.role, permissionCode);
  };

  const hasAnyPermission = (permissionCodes: string[]): boolean => {
    if (!state.isAuthenticated) return false;
    if (!permissionCodes || permissionCodes.length === 0) return true;
    return permissionCodes.some((code) => checkPermission(state.permissions, state.role, code));
  };

  const refreshHierarchy = async () => {
    const hierarchy = await loadHierarchy();
    if (hierarchy) {
      setState((prev) => {
        const nextEntity =
          (prev.activeLegalEntity
            ? hierarchy.legalEntities.find((e) => e.id === prev.activeLegalEntity?.id)
            : null) ||
          hierarchy.legalEntities[0] ||
          null;
        const nextBranch =
          (prev.activeBranch
            ? hierarchy.branches.find(
                (b) => b.id === prev.activeBranch?.id && (!nextEntity || b.legalEntityId === nextEntity.id)
              )
            : null) ||
          (nextEntity ? hierarchy.branches.find((b) => b.legalEntityId === nextEntity.id) || null : null) ||
          hierarchy.branches[0] ||
          null;
        persistContextIds(nextEntity?.id ?? null, nextBranch?.id ?? null);
        return {
          ...prev,
          hierarchy,
          activeLegalEntity: nextEntity,
          activeBranch: nextBranch,
        };
      });
    }
  };

  return (
    <AuthContext.Provider
      value={{
        ...state,
        login,
        establishSession,
        logout,
        selectTenant,
        selectLegalEntity,
        selectBranch,
        hasPermission,
        hasAnyPermission,
        refreshHierarchy,
      }}
    >
      {children}
    </AuthContext.Provider>
  );
};

export const useAuth = (): AuthContextType => {
  const context = useContext(AuthContext);
  if (!context) {
    throw new Error('useAuth must be used within an AuthProvider');
  }
  return context;
};
