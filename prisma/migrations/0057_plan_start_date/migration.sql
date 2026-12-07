-- AlterTable: the day the administration set for a student's plan to begin. Null begins it on acceptance, as before.
ALTER TABLE "users" ADD COLUMN "plan_starts_on" DATE;
