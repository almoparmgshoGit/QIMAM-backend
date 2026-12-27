-- The administration sets what a surah's exam is out of. The total is kept with the score, so a later change leaves old results as they were.
ALTER TABLE "surah_gates" ADD COLUMN "max_score" DECIMAL(7,2);
-- Until now a score was read out of 10. One above it had no total, and keeps none.
UPDATE "surah_gates" SET "max_score" = 10 WHERE "score" <= 10;
ALTER TABLE "surah_gates" ADD CONSTRAINT "surah_gates_max_score_check" CHECK ("max_score" > 0);
