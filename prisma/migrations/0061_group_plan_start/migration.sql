-- AlterTable: the day plans begin for a whole track or a whole circle. A student's own date comes first, then her
-- circle's, then her track's. Null on both keeps the plan starting on acceptance, as before.
ALTER TABLE "track_templates" ADD COLUMN "plan_starts_on" DATE;
ALTER TABLE "circles" ADD COLUMN "plan_starts_on" DATE;
