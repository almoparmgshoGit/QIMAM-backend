-- AlterTable
ALTER TABLE "track_templates" ADD COLUMN     "position" INTEGER;

-- The tracks keep the order they had, oldest first.
UPDATE "track_templates" AS t
SET "position" = o.rn - 1
FROM (SELECT "id", ROW_NUMBER() OVER (ORDER BY "created_at", "id") AS rn FROM "track_templates") AS o
WHERE t."id" = o."id";
