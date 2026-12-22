-- Scores and pass marks have no upper limit any more: the columns widen from (4, 1) to hold up to 99999.99.
ALTER TABLE "users" ALTER COLUMN "admission_score" SET DATA TYPE DECIMAL(7,2);
ALTER TABLE "evaluations" ALTER COLUMN "score" SET DATA TYPE DECIMAL(7,2);
ALTER TABLE "evaluations" ALTER COLUMN "max_score" SET DATA TYPE DECIMAL(7,2);
ALTER TABLE "track_templates" ALTER COLUMN "review_pass_score" SET DATA TYPE DECIMAL(7,2);
ALTER TABLE "surah_gates" ALTER COLUMN "score" SET DATA TYPE DECIMAL(7,2);
ALTER TABLE "stage_exams" ALTER COLUMN "score" SET DATA TYPE DECIMAL(7,2);
ALTER TABLE "stage_exam_items" ALTER COLUMN "score" SET DATA TYPE DECIMAL(7,2);
