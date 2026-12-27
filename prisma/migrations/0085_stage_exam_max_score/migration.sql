-- A stage exam is scored out of 10 for each surah tested, so five surahs are out of 50. The total is kept with the result.
ALTER TABLE "stage_exams" ADD COLUMN "max_score" DECIMAL(7,2) NOT NULL DEFAULT 10;
-- A total above 10 was entered by hand for several surahs: its total is the next whole ten.
UPDATE "stage_exams" SET "max_score" = CEIL("score" / 10) * 10 WHERE "score" > 10;
ALTER TABLE "stage_exams" ADD CONSTRAINT "stage_exams_max_score_check" CHECK ("max_score" > 0);
-- The notices already sent for those results said «50 من 10».
UPDATE "notifications" n
SET "body" = REPLACE(n."body", ' من 10 ·', ' من ' || TRIM_SCALE(e."max_score")::text || ' ·')
FROM "stage_exams" e
WHERE e."max_score" > 10 AND n."user_id" = e."student_id" AND n."dedupe_key" = 'stage-exam:' || e."id";
