-- AlterTable: a pause may be one student's leave, given by her teacher or the administration. With student_id set it
-- stops her plan alone, never the program's.
ALTER TABLE "plan_pauses" ADD COLUMN "student_id" VARCHAR(32);

-- CreateIndex
CREATE INDEX "plan_pauses_student_id_idx" ON "plan_pauses"("student_id");

-- AddForeignKey
ALTER TABLE "plan_pauses" ADD CONSTRAINT "plan_pauses_student_id_fkey" FOREIGN KEY ("student_id") REFERENCES "users"("id") ON DELETE CASCADE ON UPDATE CASCADE;
