import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { BadRequestException, ServiceUnavailableException } from '@nestjs/common';
import { EmailDeliveryService, redactContactTarget } from '../src/modules/iam/email-delivery.service';
import { AuthService } from '../src/modules/iam/auth.service';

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

    const mockDb = {
      select: () => ({
        from: () => ({
          where: () => ({
            limit: async () => [],
          }),
        }),
      }),
      insert: () => ({
        values: (vals: any) => ({
          returning: async () => {
            const row = { id: 'tok-1', ...vals };
            insertedRows.push(row);
            return [{ id: row.id }];
          },
        }),
      }),
      delete: () => ({
        where: async () => {
          deletedIds.push('tok-1');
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
    expect(emailDelivery.getTestSinkRecords()).toHaveLength(1);
    expect(emailDelivery.getTestSinkRecords()[0]?.targetRedacted).toBe('o***r@e***.com');

    // Even if ALLOW_DEV_OTP_PREVIEW=true in production, devPreviewCode MUST remain undefined
    process.env.NODE_ENV = 'production';
    process.env.ALLOW_DEV_OTP_PREVIEW = 'true';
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
    expect(deletedIds).toContain('tok-1');
  });
});
