-- AlterTable
ALTER TABLE "users" ADD COLUMN     "guide_read_at" TIMESTAMPTZ;

-- Students already on a track have begun their program: they are not sent back to read the guide.
UPDATE "users" SET "guide_read_at" = NOW()
WHERE "role" = 'STUDENT' AND "track_template_id" IS NOT NULL;
