-- 0078 widened the score columns, but these checks still refused any score over 10. A score only has to be zero or more.
ALTER TABLE "evaluations" DROP CONSTRAINT "evaluations_score_check";
ALTER TABLE "evaluations" ADD CONSTRAINT "evaluations_score_check" CHECK ("max_score" > 0 AND "score" >= 0);
ALTER TABLE "surah_gates" DROP CONSTRAINT "surah_gates_score_check";
ALTER TABLE "surah_gates" ADD CONSTRAINT "surah_gates_score_check" CHECK ("score" IS NULL OR "score" >= 0);
ALTER TABLE "stage_exams" DROP CONSTRAINT "stage_exams_score_check";
ALTER TABLE "stage_exams" ADD CONSTRAINT "stage_exams_score_check" CHECK ("score" >= 0);
