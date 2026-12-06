-- Tadabbur lessons: one surah, one track and section, in the app's voice room or on an outside link.

-- CreateEnum
CREATE TYPE "TadabburLessonMode" AS ENUM ('LIVE', 'LINK');

-- CreateEnum
CREATE TYPE "TadabburLessonStatus" AS ENUM ('SCHEDULED', 'LIVE', 'ENDED', 'CANCELLED');

-- CreateTable
CREATE TABLE "tadabbur_lessons" (
    "id" VARCHAR(32) NOT NULL,
    "surah" SMALLINT NOT NULL,
    "track_template_id" VARCHAR(32) NOT NULL,
    "section" "StudentSection" NOT NULL,
    "title" VARCHAR(160) NOT NULL,
    "mode" "TadabburLessonMode" NOT NULL,
    "link" VARCHAR(500),
    "sheikh_id" VARCHAR(32),
    "scheduled_at" TIMESTAMPTZ NOT NULL,
    "duration_minutes" SMALLINT NOT NULL DEFAULT 60,
    "status" "TadabburLessonStatus" NOT NULL DEFAULT 'SCHEDULED',
    "started_at" TIMESTAMPTZ,
    "ended_at" TIMESTAMPTZ,
    "reminded_at" TIMESTAMPTZ,
    "created_by_id" VARCHAR(32),
    "created_at" TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMPTZ NOT NULL,

    CONSTRAINT "tadabbur_lessons_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "tadabbur_lesson_hosts" (
    "lesson_id" VARCHAR(32) NOT NULL,
    "user_id" VARCHAR(32) NOT NULL,

    CONSTRAINT "tadabbur_lesson_hosts_pkey" PRIMARY KEY ("lesson_id","user_id")
);

-- CreateTable
CREATE TABLE "tadabbur_lesson_attendance" (
    "lesson_id" VARCHAR(32) NOT NULL,
    "student_id" VARCHAR(32) NOT NULL,
    "joined_at" TIMESTAMPTZ,
    "declared_at" TIMESTAMPTZ,
    "confirmed_at" TIMESTAMPTZ,
    "confirmed_by_id" VARCHAR(32),

    CONSTRAINT "tadabbur_lesson_attendance_pkey" PRIMARY KEY ("lesson_id","student_id")
);

-- CreateIndex
CREATE INDEX "tadabbur_lessons_track_template_id_section_scheduled_at_idx" ON "tadabbur_lessons"("track_template_id", "section", "scheduled_at");

-- CreateIndex
CREATE INDEX "tadabbur_lessons_status_scheduled_at_idx" ON "tadabbur_lessons"("status", "scheduled_at");

-- CreateIndex
CREATE INDEX "tadabbur_lessons_sheikh_id_idx" ON "tadabbur_lessons"("sheikh_id");

-- CreateIndex
CREATE INDEX "tadabbur_lesson_hosts_user_id_idx" ON "tadabbur_lesson_hosts"("user_id");

-- CreateIndex
CREATE INDEX "tadabbur_lesson_attendance_student_id_idx" ON "tadabbur_lesson_attendance"("student_id");

-- AddForeignKey
ALTER TABLE "tadabbur_lessons" ADD CONSTRAINT "tadabbur_lessons_track_template_id_fkey" FOREIGN KEY ("track_template_id") REFERENCES "track_templates"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "tadabbur_lessons" ADD CONSTRAINT "tadabbur_lessons_sheikh_id_fkey" FOREIGN KEY ("sheikh_id") REFERENCES "users"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "tadabbur_lessons" ADD CONSTRAINT "tadabbur_lessons_created_by_id_fkey" FOREIGN KEY ("created_by_id") REFERENCES "users"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "tadabbur_lesson_hosts" ADD CONSTRAINT "tadabbur_lesson_hosts_lesson_id_fkey" FOREIGN KEY ("lesson_id") REFERENCES "tadabbur_lessons"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "tadabbur_lesson_hosts" ADD CONSTRAINT "tadabbur_lesson_hosts_user_id_fkey" FOREIGN KEY ("user_id") REFERENCES "users"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "tadabbur_lesson_attendance" ADD CONSTRAINT "tadabbur_lesson_attendance_lesson_id_fkey" FOREIGN KEY ("lesson_id") REFERENCES "tadabbur_lessons"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "tadabbur_lesson_attendance" ADD CONSTRAINT "tadabbur_lesson_attendance_student_id_fkey" FOREIGN KEY ("student_id") REFERENCES "users"("id") ON DELETE CASCADE ON UPDATE CASCADE;
