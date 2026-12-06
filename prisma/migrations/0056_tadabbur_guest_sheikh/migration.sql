-- A lesson's sheikh may be a guest without an account, who joins through an invitation link.
-- In its own migration: 0054 was already applied in production.
ALTER TABLE "tadabbur_lessons" ADD COLUMN "guest_sheikh_name" VARCHAR(120);
ALTER TABLE "tadabbur_lessons" ADD COLUMN "invite_token" VARCHAR(64);

-- CreateIndex
CREATE UNIQUE INDEX "tadabbur_lessons_invite_token_key" ON "tadabbur_lessons"("invite_token");
