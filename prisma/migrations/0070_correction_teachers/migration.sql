-- غرفة تصحيح التلاوة for correction teachers only. A teacher becomes one by being given correction tracks, and her
-- sessions take students from those tracks: the whole track, some of its circles, or students she picks, with or
-- without a queue of students or of circles.
CREATE TYPE "CorrectionMode" AS ENUM ('GROUP', 'STUDENT_QUEUE', 'CIRCLE_QUEUE', 'SINGLE');
CREATE TYPE "CorrectionAudience" AS ENUM ('TRACK', 'CIRCLES', 'STUDENTS');

CREATE TABLE "teacher_correction_tracks" (
    "teacher_id" VARCHAR(32) NOT NULL,
    "track_template_id" VARCHAR(32) NOT NULL,
    "created_at" TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "teacher_correction_tracks_pkey" PRIMARY KEY ("teacher_id", "track_template_id")
);
CREATE INDEX "teacher_correction_tracks_track_template_id_idx" ON "teacher_correction_tracks"("track_template_id");
ALTER TABLE "teacher_correction_tracks" ADD CONSTRAINT "teacher_correction_tracks_teacher_id_fkey" FOREIGN KEY ("teacher_id") REFERENCES "users"("id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "teacher_correction_tracks" ADD CONSTRAINT "teacher_correction_tracks_track_template_id_fkey" FOREIGN KEY ("track_template_id") REFERENCES "track_templates"("id") ON DELETE CASCADE ON UPDATE CASCADE;

ALTER TABLE "live_sessions" ADD COLUMN "track_template_id" VARCHAR(32);
ALTER TABLE "live_sessions" ADD COLUMN "correction_mode" "CorrectionMode";
ALTER TABLE "live_sessions" ADD COLUMN "correction_audience" "CorrectionAudience";
ALTER TABLE "live_sessions" ADD CONSTRAINT "live_sessions_track_template_id_fkey" FOREIGN KEY ("track_template_id") REFERENCES "track_templates"("id") ON DELETE SET NULL ON UPDATE CASCADE;

CREATE TABLE "correction_turns" (
    "id" VARCHAR(32) NOT NULL,
    "session_id" VARCHAR(32) NOT NULL,
    "student_id" VARCHAR(32) NOT NULL,
    "circle_id" VARCHAR(32),
    "position" SMALLINT NOT NULL,
    "status" "IsmaTurnStatus" NOT NULL DEFAULT 'WAITING',
    "joined_at" TIMESTAMPTZ,
    "started_at" TIMESTAMPTZ,
    "ended_at" TIMESTAMPTZ,

    CONSTRAINT "correction_turns_pkey" PRIMARY KEY ("id")
);
CREATE UNIQUE INDEX "correction_turns_session_id_student_id_key" ON "correction_turns"("session_id", "student_id");
CREATE INDEX "correction_turns_student_id_idx" ON "correction_turns"("student_id");
CREATE INDEX "correction_turns_session_id_position_idx" ON "correction_turns"("session_id", "position");
ALTER TABLE "correction_turns" ADD CONSTRAINT "correction_turns_session_id_fkey" FOREIGN KEY ("session_id") REFERENCES "live_sessions"("id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "correction_turns" ADD CONSTRAINT "correction_turns_student_id_fkey" FOREIGN KEY ("student_id") REFERENCES "users"("id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "correction_turns" ADD CONSTRAINT "correction_turns_circle_id_fkey" FOREIGN KEY ("circle_id") REFERENCES "circles"("id") ON DELETE SET NULL ON UPDATE CASCADE;

CREATE TABLE "correction_circles" (
    "id" VARCHAR(32) NOT NULL,
    "session_id" VARCHAR(32) NOT NULL,
    "circle_id" VARCHAR(32) NOT NULL,
    "position" SMALLINT NOT NULL,
    "status" "IsmaTurnStatus" NOT NULL DEFAULT 'WAITING',
    "started_at" TIMESTAMPTZ,
    "ended_at" TIMESTAMPTZ,

    CONSTRAINT "correction_circles_pkey" PRIMARY KEY ("id")
);
CREATE UNIQUE INDEX "correction_circles_session_id_circle_id_key" ON "correction_circles"("session_id", "circle_id");
ALTER TABLE "correction_circles" ADD CONSTRAINT "correction_circles_session_id_fkey" FOREIGN KEY ("session_id") REFERENCES "live_sessions"("id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "correction_circles" ADD CONSTRAINT "correction_circles_circle_id_fkey" FOREIGN KEY ("circle_id") REFERENCES "circles"("id") ON DELETE CASCADE ON UPDATE CASCADE;
