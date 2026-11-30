import { randomBytes, scrypt, timingSafeEqual, createHmac } from 'crypto';
import { promisify } from 'util';

const scryptAsync = promisify(scrypt);

export interface TokenClaims {
  userId: string;
  tenantId: string;
  [key: string]: unknown;
}

export interface SignTokenOptions {
  audience?: string;
}

export interface VerifyTokenOptions {
  expectedAudience?: string;
}

const DEV_JWT_FALLBACK = 'restaurant_cloud_secure_dev_jwt_key_2026_min_32_chars';
const DEV_OTP_HMAC_FALLBACK = 'restaurant_cloud_dev_otp_hmac_secret_2026_min_32_chars';

export class CryptoUtil {
  private static readonly ISSUER = 'restaurant-cloud';
  private static readonly AUDIENCE = 'restaurant-cloud-api';

  private static getSecret(): string {
    const isProduction = process.env.NODE_ENV === 'production';
    const secret = process.env.JWT_SECRET;

    if (isProduction) {
      if (!secret || secret === DEV_JWT_FALLBACK) {
        throw new Error(
          '[FATAL SECURITY ERROR] Mandatory JWT_SECRET environment variable is missing or set to insecure default in production.'
        );
      }
      if (secret.length < 32) {
        throw new Error('JWT_SECRET must be at least 32 characters in production.');
      }
      return secret;
    }

    return secret || DEV_JWT_FALLBACK;
  }

  private static getPreviousSecret(): string | undefined {
    return process.env.JWT_PREVIOUS_SECRET;
  }

  private static getOtpHmacSecret(): string {
    const env = (process.env.NODE_ENV || '').toLowerCase();
    const isStrictEnv = (env === 'production' || env === 'staging') && !process.env.VITEST;
    const secret = process.env.OTP_HMAC_SECRET?.trim();

    if (isStrictEnv) {
      if (!secret || secret === DEV_OTP_HMAC_FALLBACK || secret.length < 32) {
        throw new Error(
          '[FATAL SECURITY ERROR] Mandatory OTP_HMAC_SECRET environment variable is missing or shorter than 32 characters in production/staging.'
        );
      }
      return secret;
    }

    return secret || DEV_OTP_HMAC_FALLBACK;
  }

  /**
   * Keyed HMAC-SHA256 digest for OTP verification codes.
   * Binds the code to its normalized target and purpose to prevent cross-target/cross-purpose replay.
   */
  static hashVerificationCode(code: string, target: string, purpose: string): string {
    const normalizedTarget = target.trim().toLowerCase();
    const normalizedPurpose = purpose.trim().toUpperCase();
    const normalizedCode = code.trim();
    return createHmac('sha256', this.getOtpHmacSecret())
      .update(`${normalizedPurpose}:${normalizedTarget}:${normalizedCode}`)
      .digest('hex');
  }

  /**
   * Asynchronous, non-blocking password hashing using scrypt.
   * Format: salt:derivedKey (hex encoded)
   */
  static async hashPassword(password: string): Promise<string> {
    const salt = randomBytes(16).toString('hex');
    const derivedKey = (await scryptAsync(password, salt, 64)) as Buffer;
    return `${salt}:${derivedKey.toString('hex')}`;
  }

  /**
   * Asynchronous, non-blocking timing-safe password verification.
   */
  static async verifyPassword(password: string, storedHash: string): Promise<boolean> {
    const [salt, originalHash] = storedHash.split(':');
    if (!salt || !originalHash) return false;

    const derivedKey = (await scryptAsync(password, salt, 64)) as Buffer;
    const originalBuffer = Buffer.from(originalHash, 'hex');

    if (derivedKey.length !== originalBuffer.length) return false;
    return timingSafeEqual(derivedKey, originalBuffer);
  }

  /**
   * Signs a JWT with standard claims (iss, aud, exp) and HS256 algorithm.
   */
  static signToken(
    payload: TokenClaims,
    expiresInSeconds = 86400,
    options?: SignTokenOptions
  ): string {
    const header = Buffer.from(JSON.stringify({ alg: 'HS256', typ: 'JWT' })).toString('base64url');
    const now = Math.floor(Date.now() / 1000);
    const exp = now + expiresInSeconds;

    const claims = Buffer.from(
      JSON.stringify({
        ...payload,
        iss: this.ISSUER,
        aud: options?.audience ?? this.AUDIENCE,
        iat: now,
        exp,
      })
    ).toString('base64url');

    const signature = createHmac('sha256', this.getSecret())
      .update(`${header}.${claims}`)
      .digest('base64url');

    return `${header}.${claims}.${signature}`;
  }

  /**
   * Validates JWT:
   * 1. Algorithm allowlisting (strictly 'HS256').
   * 2. Timing-safe signature check with rotation fallback.
   * 3. Mandatory claims validation (exp, iss, aud).
   */
  static verifyToken<T extends TokenClaims = TokenClaims>(
    token: string,
    options?: VerifyTokenOptions
  ): T | null {
    try {
      const parts = token.split('.');
      if (parts.length !== 3) return null;
      const [headerB64, claimsB64, signatureB64] = parts;
      if (!headerB64 || !claimsB64 || !signatureB64) return null;

      // 1. Algorithm Allowlisting
      const header = JSON.parse(Buffer.from(headerB64, 'base64url').toString('utf8'));
      if (!header || typeof header !== 'object' || header.alg !== 'HS256' || header.typ !== 'JWT') {
        return null; // Reject unexpected or 'none' algorithms
      }

      // 2. Signature Validation (with key rotation support)
      const input = `${headerB64}.${claimsB64}`;
      const sigBuffer = Buffer.from(signatureB64, 'base64url');

      let isValidSig = false;
      const expectedPrimary = createHmac('sha256', this.getSecret()).update(input).digest();
      if (sigBuffer.length === expectedPrimary.length && timingSafeEqual(sigBuffer, expectedPrimary)) {
        isValidSig = true;
      } else {
        const prevSecret = this.getPreviousSecret();
        if (prevSecret) {
          const expectedPrev = createHmac('sha256', prevSecret).update(input).digest();
          if (sigBuffer.length === expectedPrev.length && timingSafeEqual(sigBuffer, expectedPrev)) {
            isValidSig = true;
          }
        }
      }

      if (!isValidSig) return null;

      // 3. Mandatory Claims Validation (exp, iss, aud MUST be present and valid)
      const claims = JSON.parse(Buffer.from(claimsB64, 'base64url').toString('utf8'));
      if (!claims || typeof claims !== 'object' || Array.isArray(claims)) {
        return null;
      }

      const now = Math.floor(Date.now() / 1000);
      if (typeof claims.exp !== 'number' || !Number.isFinite(claims.exp) || claims.exp <= now) {
        return null; // Missing, invalid, or expired exp claim
      }
      if (typeof claims.iss !== 'string' || claims.iss !== this.ISSUER) {
        return null; // Missing or invalid Issuer
      }
      const expectedAudience = options?.expectedAudience ?? this.AUDIENCE;
      if (typeof claims.aud !== 'string' || claims.aud !== expectedAudience) {
        return null; // Missing or mismatched Audience (prevents token type confusion)
      }

      return claims as T;
    } catch {
      return null;
    }
  }
}
