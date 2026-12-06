-- CreateEnum
CREATE TYPE "ConsolidationEnd" AS ENUM ('DAY', 'STUDENT');

-- AlterTable: tracks keep ending consolidation with the day, as before.
ALTER TABLE "track_templates" ADD COLUMN "consolidation_end" "ConsolidationEnd" NOT NULL DEFAULT 'DAY';

-- AlterTable: circles follow their track until the administration sets their own.
ALTER TABLE "circles" ADD COLUMN "consolidation_days" SMALLINT;
