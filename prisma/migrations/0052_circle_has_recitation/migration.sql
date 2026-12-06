-- AlterTable: existing circles keep their recitation, as before.
ALTER TABLE "circles" ADD COLUMN "has_recitation" BOOLEAN NOT NULL DEFAULT true;
