-- AlterTable
ALTER TABLE "users" ADD COLUMN     "avatar_url" VARCHAR(500),
ADD COLUMN     "google_email" VARCHAR(254),
ADD COLUMN     "google_sub" VARCHAR(255);

-- CreateIndex
CREATE UNIQUE INDEX "users_google_sub_key" ON "users"("google_sub");

-- A student signs in with a verified number or a Google account. Staff keep an email or a number.
ALTER TABLE "users" DROP CONSTRAINT "users_login_identifier_check";
ALTER TABLE "users" ADD CONSTRAINT "users_login_identifier_check"
  CHECK ((role = 'STUDENT' AND (phone IS NOT NULL OR google_sub IS NOT NULL)) OR (role <> 'STUDENT' AND (email IS NOT NULL OR phone IS NOT NULL)));
