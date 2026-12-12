-- A gate exception may now cover a whole circle instead of one student: every student currently in the circle
-- gets it. Exactly one of student_id and circle_id is set. SKIP_EXAM drops the exam after each surah.
ALTER TYPE "GateExceptionType" ADD VALUE 'SKIP_EXAM';

ALTER TABLE "gate_exceptions" ALTER COLUMN "student_id" DROP NOT NULL;
ALTER TABLE "gate_exceptions" ADD COLUMN "circle_id" VARCHAR(32);
ALTER TABLE "gate_exceptions" ADD CONSTRAINT "gate_exceptions_one_target"
  CHECK (("student_id" IS NULL) <> ("circle_id" IS NULL));

CREATE INDEX "gate_exceptions_circle_id_idx" ON "gate_exceptions"("circle_id");

ALTER TABLE "gate_exceptions" ADD CONSTRAINT "gate_exceptions_circle_id_fkey" FOREIGN KEY ("circle_id") REFERENCES "circles"("id") ON DELETE CASCADE ON UPDATE CASCADE;
