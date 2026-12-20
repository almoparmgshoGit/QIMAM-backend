-- The teacher may put an exam after each surah in her circle, where the administration set none.
ALTER TABLE "circles" ADD COLUMN "require_exam" BOOLEAN NOT NULL DEFAULT false;
