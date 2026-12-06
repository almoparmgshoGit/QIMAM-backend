-- The address from Google or from Apple: one column for both.
ALTER TABLE "users" RENAME COLUMN "google_email" TO "contact_email";

-- AlterTable
ALTER TABLE "users" ADD COLUMN     "apple_client_id" VARCHAR(155),
ADD COLUMN     "apple_refresh_token" VARCHAR(1024),
ADD COLUMN     "apple_sub" VARCHAR(255);

-- CreateIndex
CREATE UNIQUE INDEX "users_apple_sub_key" ON "users"("apple_sub");

-- A student signs in with a verified number, a Google account or an Apple account. Staff keep an email or a number.
ALTER TABLE "users" DROP CONSTRAINT "users_login_identifier_check";
ALTER TABLE "users" ADD CONSTRAINT "users_login_identifier_check"
  CHECK ((role = 'STUDENT' AND (phone IS NOT NULL OR google_sub IS NOT NULL OR apple_sub IS NOT NULL)) OR (role <> 'STUDENT' AND (email IS NOT NULL OR phone IS NOT NULL)));
