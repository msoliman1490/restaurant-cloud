import {
  Injectable,
  UnauthorizedException,
  ForbiddenException,
  NotFoundException,
  ConflictException,
  BadRequestException,
  ServiceUnavailableException,
  HttpException,
  HttpStatus,
  Optional,
} from '@nestjs/common';
import { randomInt, timingSafeEqual } from 'crypto';
import { DatabaseService } from '../../database/database.service';
import { AuditService } from '../audit/audit.service';
import { CryptoUtil } from './crypto.util';
import { EmailDeliveryService } from './email-delivery.service';
import { invalidateTenantCache } from '../../common/guards/tenant-context.guard';
import {
  users,
  userMemberships,
  tenants,
  groups,
  legalEntities,
  branches,
  warehouses,
  devices,
  roles,
  membershipScopes,
  permissions,
  rolePermissions,
  authVerificationTokens,
  tenantSubscriptions,
} from '@restaurant-cloud/database';
import {
  LoginRequest,
  CreateUserRequest,
  UpdateUserStatusRequest,
  UpdateUserScopesRequest,
  CreateRoleRequest,
  ForgotPasswordRequest,
  ResetPasswordRequest,
  RequestVerificationRequest,
  VerifyContactRequest,
} from '@restaurant-cloud/shared-contracts';
import { TenantContext, TenantStatus } from '@restaurant-cloud/domain-kernel';
import { eq, and, or, isNull, desc, gt, inArray, sql } from 'drizzle-orm';

const OTP_COOLDOWN_MS = 60_000;
const OTP_TTL_MINUTES = 15;
const OTP_MAX_ATTEMPTS = 5;
const LOGIN_MAX_FAILED_ATTEMPTS = 5;
const DEFAULT_MAX_USERS = 10;
// Valid scrypt format (32 hex salt : 128 hex key) used to equalize timing when email does not exist
const DUMMY_PASSWORD_HASH =
  '00000000000000000000000000000000:' + '0'.repeat(128);

@Injectable()
export class AuthService {
  private readonly emailDelivery: EmailDeliveryService;

  constructor(
    private readonly dbService: DatabaseService,
    private readonly auditService: AuditService,
    @Optional() emailDelivery?: EmailDeliveryService
  ) {
    this.emailDelivery = emailDelivery ?? new EmailDeliveryService();
  }

  async login(dto: LoginRequest) {
    const db = this.dbService.db;
    const normalizedEmail = dto.email.trim().toLowerCase();

    // 1. Find User by email
    const [user] = await db
      .select()
      .from(users)
      .where(eq(users.email, normalizedEmail))
      .limit(1);

    if (!user) {
      // Mitigate timing-based email enumeration
      await CryptoUtil.verifyPassword(dto.password, DUMMY_PASSWORD_HASH);
      throw new UnauthorizedException('Invalid email or password');
    }

    if (user.status !== 'ACTIVE') {
      throw new UnauthorizedException('User account is suspended');
    }

    if (user.lockedUntil && new Date(user.lockedUntil) > new Date()) {
      throw new UnauthorizedException(
        'Account temporarily locked due to too many failed login attempts. Please try again later.'
      );
    }

    // 2. Verify Password
    const isValid = await CryptoUtil.verifyPassword(dto.password, user.passwordHash);
    if (!isValid) {
      // Atomic SQL increment + auto-reset when prior lock has expired + 15m lockout at threshold
      await db
        .update(users)
        .set({
          failedLoginAttempts: sql`CASE
            WHEN ${users.lockedUntil} IS NOT NULL AND ${users.lockedUntil} <= NOW() THEN 1
            ELSE COALESCE(${users.failedLoginAttempts}, 0) + 1
          END`,
          lockedUntil: sql`CASE
            WHEN (
              CASE
                WHEN ${users.lockedUntil} IS NOT NULL AND ${users.lockedUntil} <= NOW() THEN 1
                ELSE COALESCE(${users.failedLoginAttempts}, 0) + 1
              END
            ) >= ${LOGIN_MAX_FAILED_ATTEMPTS} THEN NOW() + INTERVAL '15 minutes'
            ELSE NULL
          END`,
        })
        .where(eq(users.id, user.id));
      throw new UnauthorizedException('Invalid email or password');
    }

    // 3-5. Resolve active memberships via app.current_user_id, then switch into selected tenant RLS context
    const { memberships, selectedMembership, role, permissionCodes } =
      await db.transaction(async (tx) => {
        await tx.execute(sql`SELECT set_config('app.current_user_id', ${user.id}, true);`);

        const activeMemberships = await tx
          .select({
            membershipId: userMemberships.id,
            tenantId: userMemberships.tenantId,
            roleId: userMemberships.roleId,
            tenantCode: tenants.code,
            tenantName: tenants.displayName,
            tenantStatus: tenants.status,
          })
          .from(userMemberships)
          .innerJoin(tenants, eq(userMemberships.tenantId, tenants.id))
          .where(
            and(
              eq(userMemberships.userId, user.id),
              eq(userMemberships.status, 'ACTIVE')
            )
          );

        if (activeMemberships.length === 0) {
          throw new UnauthorizedException('User has no active organization memberships');
        }

        let chosen = activeMemberships[0]!;
        if (dto.tenantCode) {
          const match = activeMemberships.find((m) => m.tenantCode === dto.tenantCode);
          if (!match) {
            throw new UnauthorizedException(
              `User is not a member of tenant code '${dto.tenantCode}'`
            );
          }
          chosen = match;
        }

        if (
          chosen.tenantStatus !== TenantStatus.ACTIVE &&
          chosen.tenantStatus !== TenantStatus.TRIAL
        ) {
          throw new UnauthorizedException('Target organization is suspended');
        }

        await tx.execute(sql`SELECT set_config('app.current_tenant_id', ${chosen.tenantId}, true);`);

        await tx
          .update(users)
          .set({
            lastLoginAt: new Date(),
            failedLoginAttempts: 0,
            lockedUntil: null,
          })
          .where(eq(users.id, user.id));

        const [chosenRole] = await tx
          .select({ id: roles.id, name: roles.name })
          .from(roles)
          .where(eq(roles.id, chosen.roleId))
          .limit(1);

        const userPerms = await tx
          .select({ code: permissions.code })
          .from(rolePermissions)
          .innerJoin(permissions, eq(rolePermissions.permissionId, permissions.id))
          .where(eq(rolePermissions.roleId, chosen.roleId));

        return {
          memberships: activeMemberships,
          selectedMembership: chosen,
          role: chosenRole,
          permissionCodes: userPerms.map((p) => p.code),
        };
      });

    // 6. Generate Signed JWT
    const token = CryptoUtil.signToken({
      userId: user.id,
      tenantId: selectedMembership.tenantId,
      email: user.email,
    });

    return {
      token,
      user: {
        id: user.id,
        email: user.email,
        displayName: user.displayName,
        isPlatformAdmin: Boolean(user.isPlatformAdmin),
        emailVerifiedAt: user.emailVerifiedAt,
        phoneVerifiedAt: user.phoneVerifiedAt,
      },
      role: role ? { id: role.id, name: role.name } : null,
      permissions: permissionCodes,
      activeTenant: {
        id: selectedMembership.tenantId,
        code: selectedMembership.tenantCode,
        name: selectedMembership.tenantName,
      },
      availableTenants: memberships.map((m) => ({
        id: m.tenantId,
        code: m.tenantCode,
        name: m.tenantName,
      })),
    };
  }

  private hashVerificationCode(code: string, target: string, purpose: string): string {
    return CryptoUtil.hashVerificationCode(code, target, purpose);
  }

  private generateSixDigitOtp(): string {
    // Upper bound is exclusive in crypto.randomInt, so 1_000_000 yields 100000..999999 uniformly
    return String(randomInt(100000, 1000000));
  }

  private isTestEnv(): boolean {
    const env = (process.env.NODE_ENV || '').toLowerCase();
    const isNonProdEnv = env === 'test' || env === 'development' || Boolean(process.env.VITEST);
    return isNonProdEnv && process.env.ALLOW_DEV_OTP_PREVIEW === 'true';
  }

  private async getRecentOtpCooldownSeconds(
    target: string,
    purpose: string,
    now: Date
  ): Promise<number> {
    const cooldownCutoff = new Date(now.getTime() - OTP_COOLDOWN_MS);
    const [recent] = await this.dbService.db
      .select({ createdAt: authVerificationTokens.createdAt })
      .from(authVerificationTokens)
      .where(
        and(
          eq(authVerificationTokens.target, target),
          eq(authVerificationTokens.purpose, purpose),
          gt(authVerificationTokens.createdAt, cooldownCutoff)
        )
      )
      .orderBy(desc(authVerificationTokens.createdAt))
      .limit(1);

    if (!recent?.createdAt) return 0;
    const elapsedMs = now.getTime() - new Date(recent.createdAt).getTime();
    if (elapsedMs >= OTP_COOLDOWN_MS) return 0;
    return Math.max(1, Math.ceil((OTP_COOLDOWN_MS - elapsedMs) / 1000));
  }

  async requestVerification(dto: RequestVerificationRequest, ipAddress?: string) {
    const db = this.dbService.db;

    // Fail-closed for PHONE_VERIFY: never return delivered:true when no SMS/WhatsApp provider is configured
    if (dto.purpose === 'PHONE_VERIFY') {
      throw new ServiceUnavailableException({
        code: 'PHONE_PROVIDER_NOT_CONFIGURED',
        message: 'خدمة التحقق عبر الهاتف غير مفعّلة حالياً. يرجى استخدام التحقق عبر البريد الإلكتروني.',
      });
    }

    const normalizedTarget = dto.target.trim().toLowerCase();
    if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(normalizedTarget)) {
      throw new BadRequestException('يرجى إدخال عنوان بريد إلكتروني صحيح.');
    }

    const now = new Date();
    const retryAfterSeconds = await this.getRecentOtpCooldownSeconds(
      normalizedTarget,
      dto.purpose,
      now
    );
    if (retryAfterSeconds > 0) {
      throw new HttpException(
        {
          code: 'OTP_COOLDOWN_ACTIVE',
          message: `يرجى الانتظار ${retryAfterSeconds} ثانية قبل طلب رمز تحقق جديد.`,
          retryAfterSeconds,
        },
        HttpStatus.TOO_MANY_REQUESTS
      );
    }

    const code = this.generateSixDigitOtp();
    const tokenHash = this.hashVerificationCode(code, normalizedTarget, dto.purpose);
    const expiresAt = new Date(now.getTime() + OTP_TTL_MINUTES * 60 * 1000);

    const [matchingUser] = await db
      .select({ id: users.id })
      .from(users)
      .where(eq(users.email, normalizedTarget))
      .limit(1);

    // Invalidate any previous unconsumed OTP challenges for the same target & purpose
    await db
      .update(authVerificationTokens)
      .set({ invalidatedAt: now })
      .where(
        and(
          eq(authVerificationTokens.target, normalizedTarget),
          eq(authVerificationTokens.purpose, dto.purpose),
          isNull(authVerificationTokens.consumedAt),
          isNull(authVerificationTokens.invalidatedAt)
        )
      );

    const [insertedToken] = await db
      .insert(authVerificationTokens)
      .values({
        userId: matchingUser?.id ?? null,
        target: normalizedTarget,
        purpose: dto.purpose,
        tokenHash,
        attempts: 0,
        maxAttempts: OTP_MAX_ATTEMPTS,
        channel: 'EMAIL',
        ipAddress: ipAddress?.slice(0, 64) ?? null,
        expiresAt,
      })
      .returning({ id: authVerificationTokens.id });

    try {
      await this.emailDelivery.sendVerificationCode({
        to: normalizedTarget,
        code,
        purpose: 'EMAIL_VERIFY',
        expiresInMinutes: OTP_TTL_MINUTES,
      });
    } catch (err) {
      // Remove undelivered token so no orphaned unemailed OTP remains active
      if (insertedToken?.id) {
        await db
          .delete(authVerificationTokens)
          .where(eq(authVerificationTokens.id, insertedToken.id))
          .catch(() => {});
      }
      throw err;
    }

    return {
      accepted: true,
      delivered: true,
      expiresInSeconds: OTP_TTL_MINUTES * 60,
      message: 'If the target is eligible, a verification code has been issued.',
      ...(this.isTestEnv() ? { devPreviewCode: code } : {}),
    };
  }

  async verifyContact(dto: VerifyContactRequest) {
    const db = this.dbService.db;
    const normalizedTarget =
      dto.purpose === 'EMAIL_VERIFY' ? dto.target.trim().toLowerCase() : dto.target.trim();
    const now = new Date();

    const outcome = await db.transaction(async (tx) => {
      const [tokenRow] = await tx
        .select()
        .from(authVerificationTokens)
        .where(
          and(
            eq(authVerificationTokens.target, normalizedTarget),
            eq(authVerificationTokens.purpose, dto.purpose),
            isNull(authVerificationTokens.consumedAt),
            isNull(authVerificationTokens.invalidatedAt),
            gt(authVerificationTokens.expiresAt, now)
          )
        )
        .orderBy(desc(authVerificationTokens.createdAt))
        .limit(1)
        .for('update');

      if (!tokenRow) {
        return { status: 'INVALID' as const };
      }

      const maxAttempts = tokenRow.maxAttempts ?? OTP_MAX_ATTEMPTS;
      const currentAttempts = tokenRow.attempts ?? 0;
      if (currentAttempts >= maxAttempts) {
        await tx
          .update(authVerificationTokens)
          .set({ invalidatedAt: now })
          .where(eq(authVerificationTokens.id, tokenRow.id));
        return { status: 'INVALID' as const };
      }

      const candidateHash = Buffer.from(
        this.hashVerificationCode(dto.code, normalizedTarget, dto.purpose),
        'hex'
      );
      const storedHash = Buffer.from(tokenRow.tokenHash, 'hex');
      const isMatch =
        candidateHash.length === storedHash.length &&
        timingSafeEqual(candidateHash, storedHash);

      if (!isMatch) {
        const nextAttempts = currentAttempts + 1;
        await tx
          .update(authVerificationTokens)
          .set({
            attempts: sql`${authVerificationTokens.attempts} + 1`,
            ...(nextAttempts >= maxAttempts ? { invalidatedAt: now } : {}),
          })
          .where(eq(authVerificationTokens.id, tokenRow.id));
        return { status: 'INVALID' as const };
      }

      const [consumed] = await tx
        .update(authVerificationTokens)
        .set({ consumedAt: now })
        .where(
          and(
            eq(authVerificationTokens.id, tokenRow.id),
            isNull(authVerificationTokens.consumedAt),
            isNull(authVerificationTokens.invalidatedAt)
          )
        )
        .returning({ id: authVerificationTokens.id });

      if (!consumed) {
        return { status: 'INVALID' as const };
      }

      if (tokenRow.userId) {
        await tx
          .update(users)
          .set(
            dto.purpose === 'EMAIL_VERIFY'
              ? { emailVerifiedAt: now }
              : { phoneVerifiedAt: now }
          )
          .where(eq(users.id, tokenRow.userId));
      }

      return { status: 'OK' as const, verifiedAt: now };
    });

    if (outcome.status !== 'OK') {
      throw new BadRequestException('Verification code is invalid or expired');
    }

    return {
      verified: true,
      purpose: dto.purpose,
      target: normalizedTarget,
      verifiedAt: outcome.verifiedAt,
    };
  }

  async forgotPassword(dto: ForgotPasswordRequest, ipAddress?: string) {
    const db = this.dbService.db;
    const email = dto.email.trim().toLowerCase();
    const now = new Date();
    const genericResponse = {
      accepted: true,
      message: 'If an account matches this email, password reset instructions have been issued.',
    };

    const [user] = await db
      .select({ id: users.id, status: users.status })
      .from(users)
      .where(eq(users.email, email))
      .limit(1);

    let devCode: string | undefined;
    if (user && user.status === 'ACTIVE') {
      // Enforce 60s per-target cooldown silently to preserve anti-enumeration while stopping spam
      const retryAfterSeconds = await this.getRecentOtpCooldownSeconds(
        email,
        'PASSWORD_RESET',
        now
      );
      if (retryAfterSeconds > 0) {
        return genericResponse;
      }

      const code = this.generateSixDigitOtp();
      devCode = code;

      // Invalidate any prior unconsumed PASSWORD_RESET challenges for this email
      await db
        .update(authVerificationTokens)
        .set({ invalidatedAt: now })
        .where(
          and(
            eq(authVerificationTokens.target, email),
            eq(authVerificationTokens.purpose, 'PASSWORD_RESET'),
            isNull(authVerificationTokens.consumedAt),
            isNull(authVerificationTokens.invalidatedAt)
          )
        );

      const [insertedToken] = await db
        .insert(authVerificationTokens)
        .values({
          userId: user.id,
          target: email,
          purpose: 'PASSWORD_RESET',
          tokenHash: this.hashVerificationCode(code, email, 'PASSWORD_RESET'),
          attempts: 0,
          maxAttempts: OTP_MAX_ATTEMPTS,
          channel: 'EMAIL',
          ipAddress: ipAddress?.slice(0, 64) ?? null,
          expiresAt: new Date(now.getTime() + OTP_TTL_MINUTES * 60 * 1000),
        })
        .returning({ id: authVerificationTokens.id });

      try {
        await this.emailDelivery.sendVerificationCode({
          to: email,
          code,
          purpose: 'PASSWORD_RESET',
          expiresInMinutes: OTP_TTL_MINUTES,
        });
      } catch (err) {
        // Delete undelivered challenge so no unemailed reset code remains usable
        if (insertedToken?.id) {
          await db
            .delete(authVerificationTokens)
            .where(eq(authVerificationTokens.id, insertedToken.id))
            .catch(() => {});
        }
        throw err;
      }
    }

    return {
      ...genericResponse,
      ...(this.isTestEnv() && devCode ? { devPreviewCode: devCode } : {}),
    };
  }

  async resetPassword(dto: ResetPasswordRequest) {
    const db = this.dbService.db;
    const email = dto.email.trim().toLowerCase();
    const now = new Date();
    const passwordHash = await CryptoUtil.hashPassword(dto.newPassword);

    const outcome = await db.transaction(async (tx) => {
      const [tokenRow] = await tx
        .select()
        .from(authVerificationTokens)
        .where(
          and(
            eq(authVerificationTokens.target, email),
            eq(authVerificationTokens.purpose, 'PASSWORD_RESET'),
            isNull(authVerificationTokens.consumedAt),
            isNull(authVerificationTokens.invalidatedAt),
            gt(authVerificationTokens.expiresAt, now)
          )
        )
        .orderBy(desc(authVerificationTokens.createdAt))
        .limit(1)
        .for('update');

      if (!tokenRow || !tokenRow.userId) {
        return { status: 'INVALID' as const };
      }

      const maxAttempts = tokenRow.maxAttempts ?? OTP_MAX_ATTEMPTS;
      const currentAttempts = tokenRow.attempts ?? 0;
      if (currentAttempts >= maxAttempts) {
        await tx
          .update(authVerificationTokens)
          .set({ invalidatedAt: now })
          .where(eq(authVerificationTokens.id, tokenRow.id));
        return { status: 'INVALID' as const };
      }

      const candidateHash = Buffer.from(
        this.hashVerificationCode(dto.code, email, 'PASSWORD_RESET'),
        'hex'
      );
      const storedHash = Buffer.from(tokenRow.tokenHash, 'hex');
      const isMatch =
        candidateHash.length === storedHash.length &&
        timingSafeEqual(candidateHash, storedHash);

      if (!isMatch) {
        const nextAttempts = currentAttempts + 1;
        await tx
          .update(authVerificationTokens)
          .set({
            attempts: sql`${authVerificationTokens.attempts} + 1`,
            ...(nextAttempts >= maxAttempts ? { invalidatedAt: now } : {}),
          })
          .where(eq(authVerificationTokens.id, tokenRow.id));
        return { status: 'INVALID' as const };
      }

      const [consumed] = await tx
        .update(authVerificationTokens)
        .set({ consumedAt: now })
        .where(
          and(
            eq(authVerificationTokens.id, tokenRow.id),
            isNull(authVerificationTokens.consumedAt),
            isNull(authVerificationTokens.invalidatedAt)
          )
        )
        .returning({ id: authVerificationTokens.id });

      if (!consumed) {
        return { status: 'INVALID' as const };
      }

      await tx
        .update(users)
        .set({
          passwordHash,
          failedLoginAttempts: 0,
          lockedUntil: null,
        })
        .where(eq(users.id, tokenRow.userId));

      return { status: 'OK' as const };
    });

    if (outcome.status !== 'OK') {
      throw new BadRequestException('Reset code is invalid or expired');
    }

    return {
      reset: true,
      message: 'Password has been updated successfully.',
    };
  }

  async getMe(context: TenantContext) {
    return await this.dbService.withTenantContext(context, async (tx) => {
      const [user] = await tx
        .select({
          id: users.id,
          email: users.email,
          displayName: users.displayName,
          isPlatformAdmin: users.isPlatformAdmin,
          emailVerifiedAt: users.emailVerifiedAt,
          phoneVerifiedAt: users.phoneVerifiedAt,
        })
        .from(users)
        .where(eq(users.id, context.userId))
        .limit(1);

      if (!user) throw new NotFoundException('User not found');

      const [tenant] = await tx
        .select({
          id: tenants.id,
          code: tenants.code,
          name: tenants.displayName,
        })
        .from(tenants)
        .where(eq(tenants.id, context.tenantId))
        .limit(1);

      const memberships = await tx
        .select({
          tenantId: userMemberships.tenantId,
          roleId: userMemberships.roleId,
          tenantCode: tenants.code,
          tenantName: tenants.displayName,
        })
        .from(userMemberships)
        .innerJoin(tenants, eq(userMemberships.tenantId, tenants.id))
        .where(
          and(
            eq(userMemberships.userId, user.id),
            eq(userMemberships.status, 'ACTIVE')
          )
        );

      const activeMembership = memberships.find((m) => m.tenantId === context.tenantId);

      let roleName = 'Member';
      if (activeMembership) {
        const [role] = await tx
          .select({ name: roles.name })
          .from(roles)
          .where(eq(roles.id, activeMembership.roleId))
          .limit(1);
        if (role) roleName = role.name;
      }

      return {
        user,
        role: { name: roleName },
        activeTenant: tenant,
        permissions: context.scopes || [],
        availableTenants: memberships.map((m) => ({
          id: m.tenantId,
          code: m.tenantCode,
          name: m.tenantName,
        })),
      };
    });
  }

  private isPermissionCovered(callerPerms: string[], requiredPerm: string): boolean {
    if (callerPerms.includes('*')) return true;
    if (callerPerms.includes(requiredPerm)) return true;
    const parts = requiredPerm.split('.');
    // Strictly mirror PermissionsGuard: `<domain>.manage` covers 2-part perms only;
    // 3+-part perms require `<domain>.<subresource>.manage`.
    if (parts.length === 2 && callerPerms.includes(`${parts[0]}.manage`)) {
      return true;
    }
    if (parts.length >= 3 && callerPerms.includes(`${parts[0]}.${parts[1]}.manage`)) {
      return true;
    }
    return false;
  }

  private async assertValidAssignableRole(tx: any, context: TenantContext, roleId: string): Promise<void> {
    const [role] = await tx
      .select()
      .from(roles)
      .where(
        and(
          eq(roles.id, roleId),
          or(eq(roles.tenantId, context.tenantId), isNull(roles.tenantId))
        )
      )
      .limit(1);

    if (!role) {
      throw new BadRequestException(`الدور المحدد غير صالح أو لا يتبع هذه المنشأة (${roleId}).`);
    }

    const callerPerms = context.scopes ?? [];
    if (callerPerms.includes('*')) {
      return;
    }

    const targetPerms = await tx
      .select({ code: permissions.code })
      .from(rolePermissions)
      .innerJoin(permissions, eq(rolePermissions.permissionId, permissions.id))
      .where(eq(rolePermissions.roleId, role.id));

    for (const p of targetPerms) {
      if (p.code === '*' || !this.isPermissionCovered(callerPerms, p.code)) {
        throw new ForbiddenException(
          `لا يمكنك إسناد دور يحتوي على صلاحيات لا تملكها (${p.code}).`
        );
      }
    }
  }

  private async assertValidScopesForTenant(
    tx: any,
    context: TenantContext,
    scopeList?: Array<{ scopeType: string; scopeId: string }>
  ): Promise<void> {
    if (!scopeList || scopeList.length === 0) return;

    const callerPerms = context.scopes ?? [];
    const isWildcard = callerPerms.includes('*');
    const allCallerScopes = context.userScopes ?? [];
    const callerDenyScopes = allCallerScopes.filter(
      (s: any) => (s.accessMode ?? 'ALLOW').toUpperCase() === 'DENY'
    );
    const callerUserScopes = allCallerScopes.filter(
      (s: any) => (s.accessMode ?? 'ALLOW').toUpperCase() !== 'DENY'
    );
    const callerHasBroadDeny = callerDenyScopes.some(
      (s: any) => s.scopeType === 'GLOBAL' || s.scopeType === 'TENANT'
    );
    if (!isWildcard && callerHasBroadDeny) {
      throw new ForbiddenException('تم حظر إسناد النطاقات بموجب سياسة الحظر (DENY) على حسابك.');
    }
    const isScopeDeniedForCaller = (type: string, id: string): boolean =>
      !isWildcard &&
      callerDenyScopes.some(
        (ds: any) =>
          String(ds.scopeType).toUpperCase() === type && (ds.scopeEntityId || ds.scopeId) === id
      );
    const callerHasTenantScope =
      isWildcard ||
      callerUserScopes.some((s: any) => s.scopeType === 'GLOBAL' || s.scopeType === 'TENANT');

    for (const sc of scopeList) {
      const sType = String(sc.scopeType).toUpperCase();
      const sId = sc.scopeId;

      if (sType === 'GLOBAL') {
        throw new ForbiddenException('لا يمكن إسناد نطاق GLOBAL من واجهة المستأجر.');
      }

      if (isScopeDeniedForCaller(sType, sId)) {
        throw new ForbiddenException(`لا تملك صلاحية إسناد هذا النطاق المحظور (${sType}:${sId}).`);
      }

      if (sType === 'TENANT') {
        if (sId !== context.tenantId) {
          throw new BadRequestException(`نطاق المستأجر غير صالح (${sId}).`);
        }
        if (!callerHasTenantScope) {
          throw new ForbiddenException('لا تملك صلاحية إسناد نطاق على مستوى المستأجر بالكامل.');
        }
        continue;
      }

      if (sType === 'GROUP') {
        const [grp] = await tx
          .select({ id: groups.id })
          .from(groups)
          .where(and(eq(groups.id, sId), eq(groups.tenantId, context.tenantId)))
          .limit(1);
        if (!grp) throw new BadRequestException(`المجموعة المحددة لا تتبع هذا المستأجر (${sId}).`);
        if (!callerHasTenantScope) {
          throw new ForbiddenException(`لا تملك صلاحية إسناد نطاق للمجموعة (${sId}).`);
        }
      } else if (sType === 'LEGAL_ENTITY') {
        const [le] = await tx
          .select({ id: legalEntities.id })
          .from(legalEntities)
          .where(and(eq(legalEntities.id, sId), eq(legalEntities.tenantId, context.tenantId)))
          .limit(1);
        if (!le) throw new BadRequestException(`الشركة القانونية لا تتبع هذا المستأجر (${sId}).`);
        if (
          !callerHasTenantScope &&
          !callerUserScopes.some(
            (cs: any) => cs.scopeType === 'LEGAL_ENTITY' && (cs.scopeEntityId || cs.scopeId) === sId
          )
        ) {
          throw new ForbiddenException(`لا تملك صلاحية إسناد نطاق للشركة القانونية (${sId}).`);
        }
      } else if (sType === 'BRANCH') {
        const [br] = await tx
          .select({ id: branches.id, legalEntityId: branches.legalEntityId })
          .from(branches)
          .where(and(eq(branches.id, sId), eq(branches.tenantId, context.tenantId)))
          .limit(1);
        if (!br) throw new BadRequestException(`الفرع المحدد لا يتبع هذا المستأجر (${sId}).`);
        if (
          !callerHasTenantScope &&
          !callerUserScopes.some(
            (cs: any) =>
              (cs.scopeType === 'LEGAL_ENTITY' && (cs.scopeEntityId || cs.scopeId) === br.legalEntityId) ||
              (cs.scopeType === 'BRANCH' && (cs.scopeEntityId || cs.scopeId) === sId)
          )
        ) {
          throw new ForbiddenException(`لا تملك صلاحية إسناد نطاق للفرع (${sId}).`);
        }
      } else if (sType === 'WAREHOUSE') {
        const [wh] = await tx
          .select({ id: warehouses.id, legalEntityId: warehouses.legalEntityId, branchId: warehouses.branchId })
          .from(warehouses)
          .where(and(eq(warehouses.id, sId), eq(warehouses.tenantId, context.tenantId)))
          .limit(1);
        if (!wh) throw new BadRequestException(`المستودع المحدد لا يتبع هذا المستأجر (${sId}).`);
        if (
          !callerHasTenantScope &&
          !callerUserScopes.some(
            (cs: any) =>
              (wh.legalEntityId && cs.scopeType === 'LEGAL_ENTITY' && (cs.scopeEntityId || cs.scopeId) === wh.legalEntityId) ||
              (wh.branchId && cs.scopeType === 'BRANCH' && (cs.scopeEntityId || cs.scopeId) === wh.branchId) ||
              (cs.scopeType === 'WAREHOUSE' && (cs.scopeEntityId || cs.scopeId) === sId)
          )
        ) {
          throw new ForbiddenException(`لا تملك صلاحية إسناد نطاق للمستودع (${sId}).`);
        }
      } else if (sType === 'DEVICE') {
        const [dev] = await tx
          .select({ id: devices.id, legalEntityId: devices.legalEntityId, branchId: devices.branchId })
          .from(devices)
          .where(and(eq(devices.id, sId), eq(devices.tenantId, context.tenantId)))
          .limit(1);
        if (!dev) throw new BadRequestException(`الجهاز المحدد لا يتبع هذا المستأجر (${sId}).`);
        if (
          !callerHasTenantScope &&
          !callerUserScopes.some(
            (cs: any) =>
              (dev.legalEntityId && cs.scopeType === 'LEGAL_ENTITY' && (cs.scopeEntityId || cs.scopeId) === dev.legalEntityId) ||
              (dev.branchId && cs.scopeType === 'BRANCH' && (cs.scopeEntityId || cs.scopeId) === dev.branchId)
          )
        ) {
          throw new ForbiddenException(`لا تملك صلاحية إسناد نطاق للجهاز (${sId}).`);
        }
      } else {
        throw new BadRequestException(`نوع النطاق غير مدعوم (${sc.scopeType}).`);
      }
    }
  }

  /**
   * Single Source of Truth for User Quota Enforcement (Phase 12A.2).
   * Acquires a row-level FOR UPDATE lock on the tenant row (serializing all concurrent
   * user creation and reactivation transactions for the same tenant), reads `max_users`
   * from `tenant_subscriptions` (defaulting to DEFAULT_MAX_USERS=10 if no subscription row),
   * and counts active memberships whose underlying user account is also ACTIVE.
   */
  private async assertAndReserveUserQuota(tx: any, tenantId: string): Promise<{ maxUsers: number; activeUsers: number }> {
    // 1. Serialize concurrent seat allocations (createUser & reactivateUser) for this tenant
    await tx
      .select({ id: tenants.id })
      .from(tenants)
      .where(eq(tenants.id, tenantId))
      .limit(1)
      .for('update');

    // 2. Read authoritative maxUsers limit from tenant_subscriptions
    const [sub] = await tx
      .select({ maxUsers: tenantSubscriptions.maxUsers })
      .from(tenantSubscriptions)
      .where(eq(tenantSubscriptions.tenantId, tenantId))
      .limit(1);

    const maxUsers =
      typeof sub?.maxUsers === 'number' && sub.maxUsers > 0 ? sub.maxUsers : DEFAULT_MAX_USERS;

    // 3. Count currently active seats (ACTIVE membership + ACTIVE user account)
    const [countRow] = await tx
      .select({ activeCount: sql<number>`count(*)::int` })
      .from(userMemberships)
      .innerJoin(users, eq(userMemberships.userId, users.id))
      .where(
        and(
          eq(userMemberships.tenantId, tenantId),
          eq(userMemberships.status, 'ACTIVE'),
          eq(users.status, 'ACTIVE')
        )
      );

    const activeUsers = Number(countRow?.activeCount ?? 0);
    if (activeUsers >= maxUsers) {
      throw new ForbiddenException({
        error: 'USER_QUOTA_EXCEEDED',
        code: 'USER_QUOTA_EXCEEDED',
        message: `تم الوصول إلى الحد الأقصى لعدد المستخدمين المسموح به في باقتك (${maxUsers}). يرجى ترقية الباقة أو تعليق مستخدم حالي.`,
        limit: maxUsers,
        current: activeUsers,
      });
    }

    return { maxUsers, activeUsers };
  }

  private deduplicateScopes(
    scopeList?: Array<{ scopeType: string; scopeId: string }>
  ): Array<{ scopeType: string; scopeId: string }> {
    if (!scopeList || scopeList.length === 0) return [];
    const seen = new Set<string>();
    const result: Array<{ scopeType: string; scopeId: string }> = [];
    for (const sc of scopeList) {
      const normalizedType = String(sc.scopeType).toUpperCase();
      const key = `${normalizedType}:${sc.scopeId}`;
      if (!seen.has(key)) {
        seen.add(key);
        result.push({ scopeType: normalizedType, scopeId: sc.scopeId });
      }
    }
    return result;
  }

  private async assertCanModifyTargetMembership(
    tx: any,
    context: TenantContext,
    targetUserId: string,
    targetCurrentRoleId: string,
    targetMembershipId: string
  ): Promise<void> {
    if (targetUserId === context.userId) {
      throw new ForbiddenException('لا يمكنك تعديل صلاحياتك أو حالة حسابك بنفسك.');
    }

    // Prevent tenant admins from tampering with platform administrator accounts
    const [[targetUser], [callerUser]] = await Promise.all([
      tx
        .select({ isPlatformAdmin: users.isPlatformAdmin })
        .from(users)
        .where(eq(users.id, targetUserId))
        .limit(1),
      tx
        .select({ isPlatformAdmin: users.isPlatformAdmin })
        .from(users)
        .where(eq(users.id, context.userId))
        .limit(1),
    ]);

    if (targetUser?.isPlatformAdmin && !callerUser?.isPlatformAdmin) {
      throw new ForbiddenException('لا يمكنك تعديل صلاحيات أو حالة مستخدم منصة.');
    }

    const callerPerms = context.scopes ?? [];
    if (callerPerms.includes('*')) return;

    const currentTargetPerms = await tx
      .select({ code: permissions.code })
      .from(rolePermissions)
      .innerJoin(permissions, eq(rolePermissions.permissionId, permissions.id))
      .where(eq(rolePermissions.roleId, targetCurrentRoleId));

    for (const p of currentTargetPerms) {
      if (p.code === '*' || !this.isPermissionCovered(callerPerms, p.code)) {
        throw new ForbiddenException(
          'لا يمكنك تعديل مستخدم يمتلك صلاحيات أعلى من صلاحياتك.'
        );
      }
    }

    // Prevent lateral cross-branch tampering: non-TENANT callers may only modify targets
    // whose existing ALLOW scopes fall strictly within the caller's own allowed scopes.
    const callerAllowScopes = (context.userScopes ?? []).filter(
      (s: any) => (s.accessMode ?? 'ALLOW').toUpperCase() !== 'DENY'
    );
    const callerHasTenantScope = callerAllowScopes.some(
      (s: any) => s.scopeType === 'GLOBAL' || s.scopeType === 'TENANT'
    );
    if (!callerHasTenantScope) {
      const targetScopes = await tx
        .select({
          scopeType: membershipScopes.scopeType,
          scopeId: membershipScopes.scopeId,
          accessMode: membershipScopes.accessMode,
        })
        .from(membershipScopes)
        .where(eq(membershipScopes.membershipId, targetMembershipId));

      const targetAllowScopes = targetScopes.filter(
        (s: any) => (s.accessMode ?? 'ALLOW').toUpperCase() !== 'DENY'
      );

      for (const ts of targetAllowScopes) {
        const tsType = String(ts.scopeType).toUpperCase();
        if (tsType === 'GLOBAL' || tsType === 'TENANT' || tsType === 'GROUP') {
          throw new ForbiddenException(
            'لا يمكنك تعديل مستخدم يمتلك نطاق وصول أوسع من نطاقك المصرح به.'
          );
        }
        const coveredDirectly = callerAllowScopes.some(
          (cs: any) =>
            String(cs.scopeType).toUpperCase() === tsType &&
            (cs.scopeEntityId || cs.scopeId) === ts.scopeId
        );
        if (coveredDirectly) continue;

        if (tsType === 'BRANCH') {
          const [br] = await tx
            .select({ legalEntityId: branches.legalEntityId })
            .from(branches)
            .where(and(eq(branches.id, ts.scopeId), eq(branches.tenantId, context.tenantId)))
            .limit(1);
          const coveredByEntity =
            br?.legalEntityId &&
            callerAllowScopes.some(
              (cs: any) =>
                String(cs.scopeType).toUpperCase() === 'LEGAL_ENTITY' &&
                (cs.scopeEntityId || cs.scopeId) === br.legalEntityId
            );
          if (coveredByEntity) continue;
        }

        throw new ForbiddenException(
          'لا يمكنك تعديل مستخدم يقع نطاق وصوله خارج الفروع أو الشركات المصرح لك بإدارتها.'
        );
      }
    }
  }

  async createUser(context: TenantContext, dto: CreateUserRequest) {
    const normalizedEmail = dto.email.trim().toLowerCase();
    const uniqueScopes = this.deduplicateScopes(dto.scopes);
    // Pre-hash password outside the DB lock so scrypt CPU time does not hold the tenant FOR UPDATE lock
    const hashedPassword = await CryptoUtil.hashPassword(dto.password);

    // Execute validation, atomic quota reservation, user/membership creation, scopes & audit inside ONE transaction
    return await this.dbService.withTenantContext(context, async (tx) => {
      // 1. Validate role ownership, privilege subset & scope ownership
      await this.assertValidAssignableRole(tx, context, dto.roleId);
      await this.assertValidScopesForTenant(tx, context, uniqueScopes);

      // 2. Atomically lock tenant row & enforce maxUsers quota
      await this.assertAndReserveUserQuota(tx, context.tenantId);

      // 3. Find or create user account atomically inside the same transaction (zero orphaned users on failure)
      let [existingUser] = await tx
        .select()
        .from(users)
        .where(eq(users.email, normalizedEmail))
        .limit(1);

      if (!existingUser) {
        [existingUser] = await tx
          .insert(users)
          .values({
            email: normalizedEmail,
            displayName: dto.displayName,
            phone: dto.phone,
            passwordHash: hashedPassword,
          })
          .returning();
      }

      if (!existingUser) throw new Error('Failed to create or retrieve user');

      // 4. Reject duplicate membership within the same tenant
      const [existingMembership] = await tx
        .select()
        .from(userMemberships)
        .where(
          and(
            eq(userMemberships.tenantId, context.tenantId),
            eq(userMemberships.userId, existingUser.id)
          )
        )
        .limit(1);

      if (existingMembership) {
        throw new ConflictException(
          `User '${existingUser.email}' is already a member of this organization`
        );
      }

      // 5. Create active membership & deduplicated scopes
      const [membership] = await tx
        .insert(userMemberships)
        .values({
          tenantId: context.tenantId,
          userId: existingUser.id,
          roleId: dto.roleId,
          status: 'ACTIVE',
        })
        .returning();

      if (!membership) throw new Error('Failed to create membership');

      for (const scope of uniqueScopes) {
        await tx.insert(membershipScopes).values({
          membershipId: membership.id,
          scopeType: scope.scopeType,
          scopeId: scope.scopeId,
          accessMode: 'ALLOW',
        });
      }

      await this.auditService.log(
        {
          tenantId: context.tenantId,
          actorId: context.userId,
          action: 'USER_MEMBER_INVITED',
          entityType: 'user_membership',
          entityId: membership.id,
          afterState: {
            email: existingUser.email,
            roleId: dto.roleId,
            scopes: uniqueScopes,
          },
        },
        tx
      );

      return {
        userId: existingUser.id,
        membershipId: membership.id,
        email: existingUser.email,
        displayName: existingUser.displayName,
      };
    });
  }

  /**
   * Lists all users and their memberships within the current tenant
   */
  async listUsers(context: TenantContext) {
    return await this.dbService.withTenantContext(context, async (tx) => {
      const members = await tx
        .select({
          membershipId: userMemberships.id,
          userId: users.id,
          email: users.email,
          displayName: users.displayName,
          phone: users.phone,
          userStatus: users.status,
          membershipStatus: userMemberships.status,
          roleId: roles.id,
          roleCode: roles.code,
          roleName: roles.name,
          createdAt: userMemberships.createdAt,
        })
        .from(userMemberships)
        .innerJoin(users, eq(userMemberships.userId, users.id))
        .innerJoin(roles, eq(userMemberships.roleId, roles.id))
        .where(eq(userMemberships.tenantId, context.tenantId));

      const result = await Promise.all(
        members.map(async (m) => {
          const scopes = await tx
            .select()
            .from(membershipScopes)
            .where(eq(membershipScopes.membershipId, m.membershipId));
          return {
            ...m,
            scopes,
          };
        })
      );

      return result;
    });
  }

  /**
   * Retrieves single user details within tenant
   */
  async getUser(context: TenantContext, userId: string) {
    return await this.dbService.withTenantContext(context, async (tx) => {
      const [member] = await tx
        .select({
          membershipId: userMemberships.id,
          userId: users.id,
          email: users.email,
          displayName: users.displayName,
          phone: users.phone,
          userStatus: users.status,
          membershipStatus: userMemberships.status,
          roleId: roles.id,
          roleCode: roles.code,
          roleName: roles.name,
          createdAt: userMemberships.createdAt,
        })
        .from(userMemberships)
        .innerJoin(users, eq(userMemberships.userId, users.id))
        .innerJoin(roles, eq(userMemberships.roleId, roles.id))
        .where(
          and(
            eq(userMemberships.tenantId, context.tenantId),
            eq(userMemberships.userId, userId)
          )
        )
        .limit(1);

      if (!member) throw new NotFoundException(`User '${userId}' not found in organization`);

      const scopes = await tx
        .select()
        .from(membershipScopes)
        .where(eq(membershipScopes.membershipId, member.membershipId));

      return {
        ...member,
        scopes,
      };
    });
  }

  /**
   * Updates user membership status (ACTIVE or SUSPENDED)
   * Enforces atomic maxUsers quota when reactivating a non-ACTIVE membership to ACTIVE.
   */
  async updateUserStatus(context: TenantContext, userId: string, dto: UpdateUserStatusRequest) {
    return await this.dbService.withTenantContext(context, async (tx) => {
      // Lock tenant row FIRST when reactivating to maintain consistent lock order (tenants -> user_memberships)
      if (dto.status === 'ACTIVE') {
        await tx
          .select({ id: tenants.id })
          .from(tenants)
          .where(eq(tenants.id, context.tenantId))
          .limit(1)
          .for('update');
      }

      const [existing] = await tx
        .select()
        .from(userMemberships)
        .where(
          and(
            eq(userMemberships.tenantId, context.tenantId),
            eq(userMemberships.userId, userId)
          )
        )
        .limit(1)
        .for('update');

      if (!existing) throw new NotFoundException(`User '${userId}' not found in organization`);

      await this.assertCanModifyTargetMembership(tx, context, userId, existing.roleId, existing.id);

      // Atomic reactivation quota check: only when transitioning from non-ACTIVE -> ACTIVE
      if (dto.status === 'ACTIVE' && existing.status !== 'ACTIVE') {
        await this.assertAndReserveUserQuota(tx, context.tenantId);
      }

      const [updated] = await tx
        .update(userMemberships)
        .set({ status: dto.status })
        .where(eq(userMemberships.id, existing.id))
        .returning();

      await this.auditService.log({
        tenantId: context.tenantId,
        actorId: context.userId,
        action: 'USER_STATUS_UPDATED',
        entityType: 'user_membership',
        entityId: existing.id,
        beforeState: { status: existing.status },
        afterState: { status: dto.status },
      }, tx);

      invalidateTenantCache(context.tenantId, userId);
      return updated;
    });
  }

  /**
   * Updates user role and branch/entity scopes (idempotent, deduplicated, tenant-isolated)
   */
  async updateUserScopes(context: TenantContext, userId: string, dto: UpdateUserScopesRequest) {
    const uniqueScopes = this.deduplicateScopes(dto.scopes);

    return await this.dbService.withTenantContext(context, async (tx) => {
      const [membership] = await tx
        .select()
        .from(userMemberships)
        .where(
          and(
            eq(userMemberships.tenantId, context.tenantId),
            eq(userMemberships.userId, userId)
          )
        )
        .limit(1)
        .for('update');

      if (!membership) throw new NotFoundException(`User '${userId}' not found in organization`);

      await this.assertCanModifyTargetMembership(tx, context, userId, membership.roleId, membership.id);

      const priorScopes = await tx
        .select({
          scopeType: membershipScopes.scopeType,
          scopeId: membershipScopes.scopeId,
          accessMode: membershipScopes.accessMode,
        })
        .from(membershipScopes)
        .where(eq(membershipScopes.membershipId, membership.id));

      // Validate target role ownership & privilege subset
      const nextRoleId = dto.roleId ?? membership.roleId;
      if (dto.roleId && dto.roleId !== membership.roleId) {
        await this.assertValidAssignableRole(tx, context, dto.roleId);
        await tx
          .update(userMemberships)
          .set({ roleId: dto.roleId })
          .where(eq(userMemberships.id, membership.id));
      }

      // Validate all requested scopes belong to this tenant & caller's authority
      await this.assertValidScopesForTenant(tx, context, uniqueScopes);

      // Idempotently replace scopes (empty array explicitly means NO branch/entity access)
      await tx
        .delete(membershipScopes)
        .where(eq(membershipScopes.membershipId, membership.id));

      for (const scope of uniqueScopes) {
        await tx.insert(membershipScopes).values({
          membershipId: membership.id,
          scopeType: scope.scopeType,
          scopeId: scope.scopeId,
          accessMode: 'ALLOW',
        });
      }

      await this.auditService.log({
        tenantId: context.tenantId,
        actorId: context.userId,
        action: 'USER_SCOPES_UPDATED',
        entityType: 'user_membership',
        entityId: membership.id,
        beforeState: { roleId: membership.roleId, scopes: priorScopes },
        afterState: { roleId: nextRoleId, scopes: uniqueScopes },
      }, tx);

      invalidateTenantCache(context.tenantId, userId);
      return {
        userId,
        membershipId: membership.id,
        roleId: nextRoleId,
        scopes: uniqueScopes,
      };
    });
  }

  /**
   * Lists roles available to this tenant (system roles + tenant custom roles)
   */
  async listRoles(context: TenantContext) {
    return await this.dbService.withTenantContext(context, async (tx) => {
      const roleList = await tx
        .select()
        .from(roles)
        .where(or(eq(roles.tenantId, context.tenantId), isNull(roles.tenantId)));

      const result = await Promise.all(
        roleList.map(async (r) => {
          const perms = await tx
            .select({
              id: permissions.id,
              code: permissions.code,
              resource: permissions.resource,
              action: permissions.action,
              description: permissions.description,
            })
            .from(rolePermissions)
            .innerJoin(permissions, eq(rolePermissions.permissionId, permissions.id))
            .where(eq(rolePermissions.roleId, r.id));

          return {
            ...r,
            permissions: perms,
          };
        })
      );

      return result;
    });
  }

  /**
   * Creates a custom tenant role with specified permissions
   */
  async createRole(context: TenantContext, dto: CreateRoleRequest) {
    return await this.dbService.withTenantContext(context, async (tx) => {
      const uniquePermIds = Array.from(new Set(dto.permissionIds ?? []));
      if (uniquePermIds.length > 0) {
        const resolvedPerms = await tx
          .select({ id: permissions.id, code: permissions.code })
          .from(permissions)
          .where(inArray(permissions.id, uniquePermIds));

        if (resolvedPerms.length !== uniquePermIds.length) {
          throw new BadRequestException('أحد معرفات الصلاحيات المطلوبة غير موجود.');
        }

        const callerPerms = context.scopes ?? [];
        const callerIsWildcard = callerPerms.includes('*');

        for (const perm of resolvedPerms) {
          if (perm.code === '*') {
            throw new ForbiddenException('لا يمكن إسناد صلاحية الجوكر (*) إلى أدوار مخصصة.');
          }
          if (!callerIsWildcard && !this.isPermissionCovered(callerPerms, perm.code)) {
            throw new ForbiddenException(
              `لا يمكنك إنشاء دور بصلاحية لا تملكها (${perm.code}).`
            );
          }
        }
      }

      const [role] = await tx
        .insert(roles)
        .values({
          tenantId: context.tenantId,
          code: dto.code,
          name: dto.name,
          isSystemRole: false,
        })
        .returning();

      if (!role) throw new Error('Failed to create role');

      for (const permId of uniquePermIds) {
        await tx.insert(rolePermissions).values({
          roleId: role.id,
          permissionId: permId,
        });
      }

      await this.auditService.log({
        tenantId: context.tenantId,
        actorId: context.userId,
        action: 'ROLE_CREATED',
        entityType: 'role',
        entityId: role.id,
        afterState: dto,
      }, tx);

      return role;
    });
  }

  /**
   * Lists all available system permissions
   */
  async listPermissions() {
    const db = this.dbService.db;
    const rows = await db.select().from(permissions);
    return rows.filter((p) => p.code !== '*');
  }
}
