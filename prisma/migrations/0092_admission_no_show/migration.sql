-- AlterTable: when the student first came into her test's room, and a test that ended without her.
ALTER TABLE "admission_tests" ADD COLUMN "student_joined_at" TIMESTAMPTZ;
ALTER TABLE "admission_tests" ADD COLUMN "no_show" BOOLEAN NOT NULL DEFAULT false;
