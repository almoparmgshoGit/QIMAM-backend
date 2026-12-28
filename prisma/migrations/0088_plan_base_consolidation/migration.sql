-- Whether a starting point set by hand begins with the consolidation of the surah before it, rather than with a portion.
ALTER TABLE "student_plans" ADD COLUMN "base_consolidation" BOOLEAN NOT NULL DEFAULT false;
