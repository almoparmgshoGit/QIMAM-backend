-- A student the administration adds by email has no sign-in yet: her first Google or Apple sign-in on that email
-- takes the account. So a student needs a number, a Google or Apple account, or that email.
ALTER TABLE "users" DROP CONSTRAINT "users_login_identifier_check";
ALTER TABLE "users" ADD CONSTRAINT "users_login_identifier_check"
  CHECK ((role = 'STUDENT' AND (phone IS NOT NULL OR google_sub IS NOT NULL OR apple_sub IS NOT NULL OR contact_email IS NOT NULL)) OR (role <> 'STUDENT' AND (email IS NOT NULL OR phone IS NOT NULL)));
