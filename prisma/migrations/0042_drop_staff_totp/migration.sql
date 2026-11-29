-- Two-step sign-in is removed: staff sign in with their password alone.
ALTER TABLE "staff_credentials"
  DROP COLUMN "totp_secret_encrypted",
  DROP COLUMN "pending_totp_secret_encrypted",
  DROP COLUMN "totp_enabled_at",
  DROP COLUMN "totp_last_step";
