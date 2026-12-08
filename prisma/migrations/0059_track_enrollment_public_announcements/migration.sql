-- AlterTable: whether a track takes new students. Closed, it shows as closed with a waitlist; its students go on.
ALTER TABLE "track_templates" ADD COLUMN "enrollment_open" BOOLEAN NOT NULL DEFAULT true;

-- AlterTable: an announcement also shown before signing in.
ALTER TABLE "announcements" ADD COLUMN "public" BOOLEAN NOT NULL DEFAULT false;

-- CreateTable: students waiting for a closed track to open.
CREATE TABLE "track_waitlist" (
    "student_id" VARCHAR(32) NOT NULL,
    "track_template_id" VARCHAR(32) NOT NULL,
    "created_at" TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "track_waitlist_pkey" PRIMARY KEY ("student_id","track_template_id")
);

CREATE INDEX "track_waitlist_track_template_id_created_at_idx" ON "track_waitlist"("track_template_id", "created_at");

ALTER TABLE "track_waitlist" ADD CONSTRAINT "track_waitlist_student_id_fkey" FOREIGN KEY ("student_id") REFERENCES "users"("id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "track_waitlist" ADD CONSTRAINT "track_waitlist_track_template_id_fkey" FOREIGN KEY ("track_template_id") REFERENCES "track_templates"("id") ON DELETE CASCADE ON UPDATE CASCADE;
