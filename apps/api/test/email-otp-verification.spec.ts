import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import {
  BadRequestException,
  HttpException,
  ServiceUnavailableException,
  UnauthorizedException,
} from '@nestjs/common';
import { EmailDeliveryService, redactContactTarget } from '../src/modules/iam/email-delivery.service';
import { AuthService } from '../src/modules/iam/auth.service';
import { CryptoUtil } from '../src/modules/iam/crypto.util';

describe('Phase 11 — Email OTP Delivery & Registration Verification Regression Suite', () => {
  const originalEnv = { ...process.env };

  beforeEach(() => {
    process.env = { ...originalEnv };
    delete process.env.EMAIL_PROVIDER;
    delete process.env.EMAIL_API_KEY;
    delete process.env.EMAIL_FROM;
    delete process.env.EMAIL_WEBHOOK_URL;
    delete process.env.ALLOW_DEV_OTP_PREVIEW;
  });

  afterEach(() => {
    process.env = { ...originalEnv };
    vi.restoreAllMocks();
  });

  it('1. redactContactTarget masks email and phone PII cleanly', () => {
    expect(redactContactTarget('msoliman1490@gmail.com')).toBe('m***0@g***.com');
    expect(redactContactTarget('ab@x.sa')).toBe('a*@***');
    expect(redactContactTarget('+966501234567')).toBe('+9***67');
  });

  it('2. EmailDeliveryService fails closed (503 EMAIL_PROVIDER_NOT_CONFIGURED) in staging/production when unconfigured', async () => {
    process.env.NODE_ENV = 'production';
    delete process.env.VITEST;
    const svc = new EmailDeliveryService();

    await expect(
      svc.sendVerificationCode({
        to: 'owner@restaurant.sa',
        code: '654321',
        purpose: 'EMAIL_VERIFY',
        expiresInMinutes: 15,
      })
    ).rejects.toThrow(ServiceUnavailableException);
  });

  it('3. EmailDeliveryService sends via Resend API when configured and throws 503 on provider error/timeout without leaking OTP', async () => {
    process.env.EMAIL_PROVIDER = 'resend';
    process.env.EMAIL_API_KEY = 're_test_key_placeholder';
    process.env.EMAIL_FROM = 'no-reply@restaurantcloud.sa';
    const svc = new EmailDeliveryService();

    const fetchSpy = vi.spyOn(globalThis, 'fetch');

    // Success path
    fetchSpy.mockResolvedValueOnce(new Response(JSON.stringify({ id: 'email_123' }), { status: 200 }));
    const ok = await svc.sendVerificationCode({
      to: 'owner@restaurant.sa',
      code: '482910',
      purpose: 'EMAIL_VERIFY',
      expiresInMinutes: 15,
    });
    expect(ok).toEqual({ provider: 'resend', delivered: true });
    expect(fetchSpy).toHaveBeenCalledWith(
      'https://api.resend.com/emails',
      expect.objectContaining({ method: 'POST' })
    );

    // Provider 502 failure
    fetchSpy.mockResolvedValueOnce(new Response('Bad Gateway', { status: 502 }));
    await expect(
      svc.sendVerificationCode({
        to: 'owner@restaurant.sa',
        code: '482910',
        purpose: 'EMAIL_VERIFY',
        expiresInMinutes: 15,
      })
    ).rejects.toThrow(ServiceUnavailableException);

    // Timeout (AbortError)
    const abortErr = new Error('timeout');
    abortErr.name = 'AbortError';
    fetchSpy.mockRejectedValueOnce(abortErr);
    await expect(
      svc.sendVerificationCode({
        to: 'owner@restaurant.sa',
        code: '482910',
        purpose: 'EMAIL_VERIFY',
        expiresInMinutes: 15,
      })
    ).rejects.toThrow(ServiceUnavailableException);
  });

  it('4. AuthService.requestVerification rejects invalid email, persists hashed token, invokes EmailDeliveryService, and never leaks OTP', async () => {
    const insertedRows: any[] = [];
    const deletedIds: string[] = [];
    let tokenSeq = 0;

    const mockDb = {
      select: () => ({
        from: () => ({
          where: () => ({
            orderBy: () => ({
              limit: async () => [],
            }),
            limit: async () => [],
          }),
        }),
      }),
      update: () => ({
        set: () => ({
          where: async () => [],
        }),
      }),
      insert: () => ({
        values: (vals: any) => ({
          returning: async () => {
            tokenSeq += 1;
            const row = { id: `tok-${tokenSeq}`, ...vals };
            insertedRows.push(row);
            return [{ id: row.id }];
          },
        }),
      }),
      delete: () => ({
        where: async () => {
          deletedIds.push(`tok-${tokenSeq}`);
        },
      }),
    };

    const emailDelivery = new EmailDeliveryService();
    const authService = new AuthService({ db: mockDb } as any, {} as any, emailDelivery);

    // Invalid email rejected with 400
    await expect(
      authService.requestVerification({ target: 'not-an-email', purpose: 'EMAIL_VERIFY' })
    ).rejects.toThrow(BadRequestException);

    // Valid request succeeds via test_sink and does NOT return devPreviewCode
    const res = await authService.requestVerification({
      target: 'Owner@Example.COM',
      purpose: 'EMAIL_VERIFY',
    });
    expect(res.accepted).toBe(true);
    expect(res.delivered).toBe(true);
    expect(res.expiresInSeconds).toBe(900);
    expect((res as any).devPreviewCode).toBeUndefined();
    expect(insertedRows).toHaveLength(1);
    expect(insertedRows[0].target).toBe('owner@example.com');
    expect(insertedRows[0].tokenHash).toMatch(/^[a-f0-9]{64}$/);
    expect(insertedRows[0].channel).toBe('EMAIL');
    expect(insertedRows[0].maxAttempts).toBe(5);
    expect(emailDelivery.getTestSinkRecords()).toHaveLength(1);
    expect(emailDelivery.getTestSinkRecords()[0]?.targetRedacted).toBe('o***r@e***.com');

    // Even if ALLOW_DEV_OTP_PREVIEW=true in production, devPreviewCode MUST remain undefined
    process.env.NODE_ENV = 'production';
    process.env.ALLOW_DEV_OTP_PREVIEW = 'true';
    process.env.OTP_HMAC_SECRET = 'prod_test_otp_hmac_secret_minimum_32_chars_2026';
    delete process.env.VITEST;
    process.env.EMAIL_PROVIDER = 'test_sink';
    const prodRes = await authService.requestVerification({
      target: 'owner2@example.com',
      purpose: 'EMAIL_VERIFY',
    });
    expect((prodRes as any).devPreviewCode).toBeUndefined();

    // When provider fails, undelivered token is cleaned up and 503 is thrown
    vi.spyOn(emailDelivery, 'sendVerificationCode').mockRejectedValueOnce(
      new ServiceUnavailableException('Provider down')
    );
    await expect(
      authService.requestVerification({ target: 'fail@example.com', purpose: 'EMAIL_VERIFY' })
    ).rejects.toThrow(ServiceUnavailableException);
    expect(deletedIds).toContain('tok-3');
  });

  it('5. Phase 12A.1: PHONE_VERIFY fails closed with 503 PHONE_PROVIDER_NOT_CONFIGURED and never inserts token or returns delivered:true', async () => {
    const insertSpy = vi.fn();
    const mockDb = { insert: insertSpy };
    const authService = new AuthService({ db: mockDb } as any, {} as any, new EmailDeliveryService());

    try {
      await authService.requestVerification({
        target: '+966501234567',
        purpose: 'PHONE_VERIFY',
      });
      expect.unreachable('Expected PHONE_VERIFY to throw ServiceUnavailableException');
    } catch (err: any) {
      expect(err).toBeInstanceOf(ServiceUnavailableException);
      expect(err.getResponse()).toMatchObject({ code: 'PHONE_PROVIDER_NOT_CONFIGURED' });
    }
    expect(insertSpy).not.toHaveBeenCalled();
  });

  it('6. Phase 12A.1: forgotPassword delivers via EmailDeliveryService, preserves anti-enumeration, enforces 60s cooldown, and cleans up on failure', async () => {
    const insertedRows: any[] = [];
    const deletedIds: string[] = [];
    const invalidatedBatches: any[] = [];
    let recentTokenCreatedAt: Date | null = null;
    let activeUser: { id: string; status: string } | null = null;

    const mockDb = {
      select: () => ({
        from: () => ({
          where: () => ({
            limit: async () => (activeUser ? [activeUser] : []),
            orderBy: () => ({
              limit: async () =>
                recentTokenCreatedAt ? [{ createdAt: recentTokenCreatedAt }] : [],
            }),
          }),
        }),
      }),
      update: () => ({
        set: (vals: any) => ({
          where: async () => {
            invalidatedBatches.push(vals);
          },
        }),
      }),
      insert: () => ({
        values: (vals: any) => ({
          returning: async () => {
            const id = `reset-tok-${insertedRows.length + 1}`;
            insertedRows.push({ id, ...vals });
            return [{ id }];
          },
        }),
      }),
      delete: () => ({
        where: async () => {
          deletedIds.push(insertedRows[insertedRows.length - 1]?.id);
        },
      }),
    };

    const emailDelivery = new EmailDeliveryService();
    const authService = new AuthService({ db: mockDb } as any, {} as any, emailDelivery);

    // 1. Non-existent email: returns generic anti-enumeration response, sends NO email, inserts NO token
    activeUser = null;
    const unknownRes = await authService.forgotPassword({ email: 'ghost@restaurant.sa' });
    expect(unknownRes).toEqual({
      accepted: true,
      message: 'If an account matches this email, password reset instructions have been issued.',
    });
    expect(insertedRows).toHaveLength(0);
    expect(emailDelivery.getTestSinkRecords()).toHaveLength(0);

    // 2. Active user: invalidates prior tokens, inserts HMAC-hashed token, sends PASSWORD_RESET email
    activeUser = { id: 'user-1', status: 'ACTIVE' };
    const knownRes = await authService.forgotPassword({ email: 'Owner@Restaurant.SA' }, '10.0.0.1');
    expect(knownRes).toEqual(unknownRes);
    expect(invalidatedBatches).toHaveLength(1);
    expect(invalidatedBatches[0].invalidatedAt).toBeInstanceOf(Date);
    expect(insertedRows).toHaveLength(1);
    expect(insertedRows[0].purpose).toBe('PASSWORD_RESET');
    expect(insertedRows[0].ipAddress).toBe('10.0.0.1');
    expect(emailDelivery.getTestSinkRecords()).toHaveLength(1);
    expect(emailDelivery.getTestSinkRecords()[0]?.purpose).toBe('PASSWORD_RESET');

    // 3. Within 60s cooldown: returns identical anti-enumeration response without sending another email
    recentTokenCreatedAt = new Date();
    const cooldownRes = await authService.forgotPassword({ email: 'owner@restaurant.sa' });
    expect(cooldownRes).toEqual(unknownRes);
    expect(insertedRows).toHaveLength(1);
    expect(emailDelivery.getTestSinkRecords()).toHaveLength(1);

    // 4. Provider failure after cooldown: cleans up undelivered token and throws 503
    recentTokenCreatedAt = null;
    vi.spyOn(emailDelivery, 'sendVerificationCode').mockRejectedValueOnce(
      new ServiceUnavailableException('SMTP down')
    );
    await expect(
      authService.forgotPassword({ email: 'owner@restaurant.sa' })
    ).rejects.toThrow(ServiceUnavailableException);
    expect(deletedIds).toContain('reset-tok-2');
  });

  it('7. Phase 12A.1: requestVerification enforces 60s cooldown (429) and invalidates prior OTPs on reissue', async () => {
    const invalidatedCalls: any[] = [];
    let recentCreatedAt: Date | null = new Date();

    const mockDb = {
      select: () => ({
        from: () => ({
          where: () => ({
            orderBy: () => ({
              limit: async () => (recentCreatedAt ? [{ createdAt: recentCreatedAt }] : []),
            }),
            limit: async () => [],
          }),
        }),
      }),
      update: () => ({
        set: (vals: any) => ({
          where: async () => {
            invalidatedCalls.push(vals);
          },
        }),
      }),
      insert: () => ({
        values: () => ({
          returning: async () => [{ id: 'tok-reissue' }],
        }),
      }),
    };

    const emailDelivery = new EmailDeliveryService();
    const authService = new AuthService({ db: mockDb } as any, {} as any, emailDelivery);

    // Within 60s -> HTTP 429
    try {
      await authService.requestVerification({ target: 'owner@example.sa', purpose: 'EMAIL_VERIFY' });
      expect.unreachable('Expected 429 during cooldown');
    } catch (err: any) {
      expect(err).toBeInstanceOf(HttpException);
      expect(err.getStatus()).toBe(429);
    }

    // After cooldown expires -> prior unconsumed tokens invalidated and new token issued
    recentCreatedAt = null;
    const ok = await authService.requestVerification({
      target: 'owner@example.sa',
      purpose: 'EMAIL_VERIFY',
    });
    expect(ok.delivered).toBe(true);
    expect(invalidatedCalls).toHaveLength(1);
    expect(invalidatedCalls[0].invalidatedAt).toBeInstanceOf(Date);
  });

  it('8. Phase 12A.1: verifyContact atomically increments attempts, auto-invalidates on 5th failure, and prevents double consumption', async () => {
    const target = 'verify@example.sa';
    const validCode = '482910';
    const tokenState: any = {
      id: 'tok-atomic-1',
      userId: 'user-99',
      target,
      purpose: 'EMAIL_VERIFY',
      tokenHash: CryptoUtil.hashVerificationCode(validCode, target, 'EMAIL_VERIFY'),
      attempts: 0,
      maxAttempts: 5,
      consumedAt: null as Date | null,
      invalidatedAt: null as Date | null,
      expiresAt: new Date(Date.now() + 600_000),
    };

    const tx = {
      select: () => ({
        from: () => ({
          where: () => ({
            orderBy: () => ({
              limit: () => ({
                for: async () => {
                  if (tokenState.consumedAt || tokenState.invalidatedAt) return [];
                  return [{ ...tokenState }];
                },
              }),
            }),
          }),
        }),
      }),
      update: () => ({
        set: (vals: any) => ({
          where: () => {
            if (vals.attempts !== undefined) {
              tokenState.attempts += 1;
            }
            if (vals.invalidatedAt) {
              tokenState.invalidatedAt = vals.invalidatedAt;
            }
            if (vals.consumedAt) {
              const alreadyConsumed = Boolean(tokenState.consumedAt || tokenState.invalidatedAt);
              if (!alreadyConsumed) {
                tokenState.consumedAt = vals.consumedAt;
              }
              return {
                returning: async () => (alreadyConsumed ? [] : [{ id: tokenState.id }]),
              };
            }
            return Promise.resolve([]);
          },
        }),
      }),
    };

    const mockDb = {
      transaction: async (fn: (t: any) => Promise<any>) => fn(tx),
    };
    const authService = new AuthService({ db: mockDb } as any, {} as any, new EmailDeliveryService());

    // 4 wrong attempts increment counter without invalidating yet
    for (let i = 1; i <= 4; i++) {
      await expect(
        authService.verifyContact({ target, purpose: 'EMAIL_VERIFY', code: '000000' })
      ).rejects.toThrow(BadRequestException);
      expect(tokenState.attempts).toBe(i);
      expect(tokenState.invalidatedAt).toBeNull();
    }

    // 5th wrong attempt auto-invalidates token
    await expect(
      authService.verifyContact({ target, purpose: 'EMAIL_VERIFY', code: '000000' })
    ).rejects.toThrow(BadRequestException);
    expect(tokenState.attempts).toBe(5);
    expect(tokenState.invalidatedAt).toBeInstanceOf(Date);

    // Even valid code is now rejected because token is invalidated
    await expect(
      authService.verifyContact({ target, purpose: 'EMAIL_VERIFY', code: validCode })
    ).rejects.toThrow(BadRequestException);

    // Fresh token: succeeds once, then second attempt (replay) is rejected
    tokenState.attempts = 0;
    tokenState.invalidatedAt = null;
    tokenState.consumedAt = null;

    const first = await authService.verifyContact({ target, purpose: 'EMAIL_VERIFY', code: validCode });
    expect(first.verified).toBe(true);
    expect(tokenState.consumedAt).toBeInstanceOf(Date);

    await expect(
      authService.verifyContact({ target, purpose: 'EMAIL_VERIFY', code: validCode })
    ).rejects.toThrow(BadRequestException);
  });

  it('9. Phase 12A.1: login executes atomic SQL lockout update and equalizes unknown user errors', async () => {
    const validHash = await CryptoUtil.hashPassword('CorrectPass123!');
    const updatePayloads: any[] = [];
    let currentUser: any = null;

    const mockDb = {
      select: () => ({
        from: () => ({
          where: () => ({
            limit: async () => (currentUser ? [currentUser] : []),
          }),
        }),
      }),
      update: () => ({
        set: (vals: any) => ({
          where: async () => {
            updatePayloads.push(vals);
          },
        }),
      }),
    };
    const authService = new AuthService({ db: mockDb } as any, {} as any, new EmailDeliveryService());

    // Unknown user -> 401 Invalid email or password
    currentUser = null;
    await expect(
      authService.login({ email: 'missing@example.sa', password: 'WrongPassword123!' })
    ).rejects.toThrow(UnauthorizedException);
    expect(updatePayloads).toHaveLength(0);

    // Known user with wrong password -> atomic SQL expression used (not plain integer)
    currentUser = {
      id: 'u-lock-1',
      email: 'lock@example.sa',
      status: 'ACTIVE',
      passwordHash: validHash,
      failedLoginAttempts: 2,
      lockedUntil: null,
    };
    await expect(
      authService.login({ email: 'lock@example.sa', password: 'WrongPassword123!' })
    ).rejects.toThrow(UnauthorizedException);
    expect(updatePayloads).toHaveLength(1);
    expect(typeof updatePayloads[0].failedLoginAttempts).toBe('object');
    expect(typeof updatePayloads[0].lockedUntil).toBe('object');

    // Locked user -> rejected before password check without extra DB write
    currentUser.lockedUntil = new Date(Date.now() + 10 * 60 * 1000);
    await expect(
      authService.login({ email: 'lock@example.sa', password: 'CorrectPass123!' })
    ).rejects.toThrow(/locked/i);
    expect(updatePayloads).toHaveLength(1);
  });
});
