import { SetMetadata } from '@nestjs/common';

export const ALLOW_BILLING_ACCESS_KEY = 'allowBillingAccess';
export const ALLOW_EXPIRED_READ_ONLY_KEY = 'allowExpiredReadOnly';

/**
 * Owner Escape Hatch (Phase 12 Architecture Amendment):
 * Permits access to billing, invoice settlement, and subscription reactivation endpoints
 * even when the tenant's subscription is PAST_DUE, EXPIRED, CANCELLED, or SUSPENDED.
 */
export const AllowBillingAccess = () => SetMetadata(ALLOW_BILLING_ACCESS_KEY, true);

/**
 * Statutory Data Export Escape Hatch (Phase 12 Architecture Amendment):
 * Permits read-only (GET/HEAD) statutory export of accounting/ZATCA/compliance records
 * when the tenant's subscription is EXPIRED, CANCELLED, or ARCHIVED.
 * Never permits write mutations (POST/PUT/PATCH/DELETE).
 */
export const AllowExpiredReadOnly = () => SetMetadata(ALLOW_EXPIRED_READ_ONLY_KEY, true);
