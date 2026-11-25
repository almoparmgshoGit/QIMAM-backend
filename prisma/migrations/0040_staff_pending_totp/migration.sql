-- A staff member linking a new authenticator keeps the current one until the new one is confirmed.
ALTER TABLE "staff_credentials" ADD COLUMN "pending_totp_secret_encrypted" TEXT;
