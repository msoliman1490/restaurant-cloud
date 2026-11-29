import { SetMetadata } from '@nestjs/common';

export const IS_PUBLIC_KEY = 'isPublic';

/**
 * Marks a controller or route handler as explicitly public, bypassing
 * the global default-deny TenantContextGuard and PermissionsGuard.
 * RateLimitGuard still applies to protect public endpoints from abuse.
 */
export const Public = () => SetMetadata(IS_PUBLIC_KEY, true);
