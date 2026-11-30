-- Phase 12A.1: OTP Hardening on auth_verification_tokens
-- Additive migration only: tracks per-challenge attempts, max attempts,
-- explicit invalidation on reissue/lockout, delivery channel, and requester IP.

ALTER TABLE auth_verification_tokens
  ADD COLUMN IF NOT EXISTS attempts INTEGER NOT NULL DEFAULT 0,
  ADD COLUMN IF NOT EXISTS max_attempts INTEGER NOT NULL DEFAULT 5,
  ADD COLUMN IF NOT EXISTS invalidated_at TIMESTAMPTZ,
  ADD COLUMN IF NOT EXISTS channel VARCHAR(20),
  ADD COLUMN IF NOT EXISTS ip_address VARCHAR(64);

CREATE INDEX IF NOT EXISTS idx_auth_verif_target_purpose_created
  ON auth_verification_tokens (target, purpose, created_at DESC);
