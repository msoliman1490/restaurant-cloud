import { Injectable, Logger, ServiceUnavailableException } from '@nestjs/common';

export interface SendVerificationCodeInput {
  to: string;
  code: string;
  purpose: 'EMAIL_VERIFY' | 'PHONE_VERIFY' | 'PASSWORD_RESET';
  expiresInMinutes: number;
}

export interface DeliveryRecord {
  targetRedacted: string;
  purpose: SendVerificationCodeInput['purpose'];
  provider: string;
  timestamp: string;
}

/**
 * Redacts an email address or phone number for safe diagnostic logging.
 * Never exposes full PII or OTP values.
 */
export function redactContactTarget(target: string): string {
  const trimmed = target.trim();
  const atIdx = trimmed.indexOf('@');
  if (atIdx > 0) {
    const local = trimmed.slice(0, atIdx);
    const domain = trimmed.slice(atIdx + 1);
    const safeLocal = local.length <= 2 ? `${local[0] ?? '*'}*` : `${local[0]}***${local[local.length - 1]}`;
    const dotIdx = domain.indexOf('.');
    const safeDomain = dotIdx > 1 ? `${domain[0]}***${domain.slice(dotIdx)}` : '***';
    return `${safeLocal}@${safeDomain}`;
  }
  if (trimmed.length <= 4) return '****';
  return `${trimmed.slice(0, 2)}***${trimmed.slice(-2)}`;
}

/**
 * Single authoritative transactional email delivery service for IAM verification flows.
 * Zero external npm dependencies (uses Node 22 native fetch with strict timeout).
 *
 * Supported env-configured providers (never hardcoded):
 * - EMAIL_PROVIDER=resend   (requires EMAIL_API_KEY, EMAIL_FROM)
 * - EMAIL_PROVIDER=webhook  (requires EMAIL_WEBHOOK_URL, EMAIL_FROM; optional EMAIL_API_KEY)
 * - EMAIL_PROVIDER=test_sink (or automatic in NODE_ENV=test / VITEST when unset)
 *
 * In staging/production without a configured provider, fails closed with 503
 * (never returns a fake email success response).
 */
@Injectable()
export class EmailDeliveryService {
  private readonly logger = new Logger(EmailDeliveryService.name);
  private readonly testSinkRecords: DeliveryRecord[] = [];
  private readonly timeoutMs = 10_000;

  getTestSinkRecords(): readonly DeliveryRecord[] {
    return this.testSinkRecords;
  }

  clearTestSinkRecords(): void {
    this.testSinkRecords.length = 0;
  }

  private resolveProvider(): string | null {
    const configured = (process.env.EMAIL_PROVIDER || '').trim().toLowerCase();
    if (configured) {
      return configured;
    }
    if (process.env.NODE_ENV === 'test' || Boolean(process.env.VITEST)) {
      return 'test_sink';
    }
    return null;
  }

  async sendVerificationCode(input: SendVerificationCodeInput): Promise<{ provider: string; delivered: true }> {
    const provider = this.resolveProvider();
    const redactedTo = redactContactTarget(input.to);

    if (!provider) {
      this.logger.error(
        `Email verification delivery blocked: EMAIL_PROVIDER is not configured (target=${redactedTo}, purpose=${input.purpose})`
      );
      throw new ServiceUnavailableException({
        error: 'EMAIL_PROVIDER_NOT_CONFIGURED',
        message:
          'خدمة إرسال البريد الإلكتروني غير مفعّلة على الخادم حالياً. يرجى تهيئة مزود البريد الإلكتروني والمحاولة لاحقاً.',
      });
    }

    if (provider === 'test_sink') {
      this.testSinkRecords.push({
        targetRedacted: redactedTo,
        purpose: input.purpose,
        provider: 'test_sink',
        timestamp: new Date().toISOString(),
      });
      return { provider: 'test_sink', delivered: true };
    }

    const fromAddress = (process.env.EMAIL_FROM || '').trim();
    const apiKey = (process.env.EMAIL_API_KEY || '').trim();

    if (provider === 'resend') {
      if (!apiKey || !fromAddress) {
        this.logger.error(
          `Resend email provider misconfigured: missing EMAIL_API_KEY or EMAIL_FROM (target=${redactedTo})`
        );
        throw new ServiceUnavailableException({
          error: 'EMAIL_PROVIDER_NOT_CONFIGURED',
          message:
            'إعدادات مزود البريد الإلكتروني غير مكتملة على الخادم. يرجى مراجعة مسؤول النظام.',
        });
      }

      const subject =
        input.purpose === 'PASSWORD_RESET'
          ? 'رمز إعادة تعيين كلمة المرور — سحابة المطاعم'
          : 'رمز التحقق من البريد الإلكتروني — سحابة المطاعم';
      const html = `<div dir="rtl" style="font-family:Arial,sans-serif;line-height:1.6">
        <h2>${subject}</h2>
        <p>رمز التحقق الخاص بك هو:</p>
        <p style="font-size:28px;font-weight:bold;letter-spacing:4px;color:#0D6E4F">${input.code}</p>
        <p>صالح لمدة ${input.expiresInMinutes} دقيقة. لا تشارك هذا الرمز مع أي شخص.</p>
      </div>`;

      await this.dispatchHttp('resend', 'https://api.resend.com/emails', redactedTo, {
        headers: {
          Authorization: `Bearer ${apiKey}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({
          from: fromAddress,
          to: [input.to],
          subject,
          html,
        }),
      });
      return { provider: 'resend', delivered: true };
    }

    if (provider === 'webhook') {
      const webhookUrl = (process.env.EMAIL_WEBHOOK_URL || '').trim();
      if (!webhookUrl) {
        this.logger.error(
          `Webhook email provider misconfigured: missing EMAIL_WEBHOOK_URL (target=${redactedTo})`
        );
        throw new ServiceUnavailableException({
          error: 'EMAIL_PROVIDER_NOT_CONFIGURED',
          message:
            'إعدادات مزود البريد الإلكتروني غير مكتملة على الخادم. يرجى مراجعة مسؤول النظام.',
        });
      }

      const headers: Record<string, string> = {
        'Content-Type': 'application/json',
      };
      if (apiKey) {
        headers.Authorization = `Bearer ${apiKey}`;
      }

      await this.dispatchHttp('webhook', webhookUrl, redactedTo, {
        headers,
        body: JSON.stringify({
          from: fromAddress || undefined,
          to: input.to,
          purpose: input.purpose,
          code: input.code,
          expiresInMinutes: input.expiresInMinutes,
        }),
      });
      return { provider: 'webhook', delivered: true };
    }

    this.logger.error(`Unsupported EMAIL_PROVIDER configured (target=${redactedTo})`);
    throw new ServiceUnavailableException({
      error: 'EMAIL_PROVIDER_UNSUPPORTED',
      message: 'مزود البريد الإلكتروني المحدد غير مدعوم. يرجى مراجعة مسؤول النظام.',
    });
  }

  private async dispatchHttp(
    provider: string,
    url: string,
    redactedTo: string,
    init: { headers: Record<string, string>; body: string }
  ): Promise<void> {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), this.timeoutMs);

    try {
      const response = await fetch(url, {
        method: 'POST',
        headers: init.headers,
        body: init.body,
        signal: controller.signal,
      });
      clearTimeout(timer);

      if (!response.ok) {
        this.logger.error(
          `Email provider '${provider}' rejected request (status=${response.status}, target=${redactedTo})`
        );
        throw new ServiceUnavailableException({
          error: 'EMAIL_DELIVERY_FAILED',
          message:
            'تعذر إرسال رمز التحقق عبر مزود البريد الإلكتروني حالياً. يرجى المحاولة مرة أخرى بعد قليل.',
        });
      }
    } catch (err: unknown) {
      clearTimeout(timer);
      if (err instanceof ServiceUnavailableException) {
        throw err;
      }
      const isTimeout = (err as Error)?.name === 'AbortError';
      this.logger.error(
        `Email provider '${provider}' ${isTimeout ? 'timed out' : 'network failure'} (target=${redactedTo})`
      );
      throw new ServiceUnavailableException({
        error: isTimeout ? 'EMAIL_DELIVERY_TIMEOUT' : 'EMAIL_DELIVERY_FAILED',
        message: isTimeout
          ? 'انتهت مهلة الاتصال بمزود البريد الإلكتروني. يرجى إعادة المحاولة بعد قليل.'
          : 'تعذر إرسال رمز التحقق عبر مزود البريد الإلكتروني حالياً. يرجى المحاولة مرة أخرى بعد قليل.',
      });
    }
  }
}
