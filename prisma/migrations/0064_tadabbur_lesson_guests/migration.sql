-- A lesson's guests (a visiting scholar, a parent, an observer) enter its room by a shared link, with no account.
-- Separate from the guest sheikh's invite link: whoever holds this one only listens and raises a hand.
-- In its own migration: 0054 and 0056 were already applied in production.
ALTER TABLE "tadabbur_lessons" ADD COLUMN "guest_token" VARCHAR(64);

-- CreateIndex
CREATE UNIQUE INDEX "tadabbur_lessons_guest_token_key" ON "tadabbur_lessons"("guest_token");
