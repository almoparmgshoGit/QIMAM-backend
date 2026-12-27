-- The number a student who signed up with Google or Apple typed for contact. No code proved it, so it is kept apart from
-- "phone", which signs in: whoever holds the number must never reach her account with it.
ALTER TABLE "users" ADD COLUMN "contact_phone" VARCHAR(20);
