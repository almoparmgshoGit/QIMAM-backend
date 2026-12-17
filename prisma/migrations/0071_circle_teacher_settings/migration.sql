-- The teacher's own settings for her circle: «سمّعتُ» (null follows the track) and اعتماد السورة, off for every circle.
ALTER TABLE "circles" ADD COLUMN "self_confirm" BOOLEAN;
ALTER TABLE "circles" ADD COLUMN "gate_approval" BOOLEAN NOT NULL DEFAULT false;

-- A student who missed the day's voice session asks to be excused; the teacher opens a recording for her or excuses the step.
CREATE TYPE "SessionExcuseStatus" AS ENUM ('PENDING', 'RECORDING', 'EXCUSED');

CREATE TABLE "session_excuses" (
    "id" VARCHAR(32) NOT NULL,
    "student_id" VARCHAR(32) NOT NULL,
    "circle_id" VARCHAR(32),
    "day" DATE NOT NULL,
    "status" "SessionExcuseStatus" NOT NULL DEFAULT 'PENDING',
    "decided_by_id" VARCHAR(32),
    "decided_at" TIMESTAMPTZ,
    "created_at" TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "session_excuses_pkey" PRIMARY KEY ("id")
);
CREATE UNIQUE INDEX "session_excuses_student_id_day_key" ON "session_excuses"("student_id", "day");
CREATE INDEX "session_excuses_circle_id_status_idx" ON "session_excuses"("circle_id", "status");
ALTER TABLE "session_excuses" ADD CONSTRAINT "session_excuses_student_id_fkey" FOREIGN KEY ("student_id") REFERENCES "users"("id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "session_excuses" ADD CONSTRAINT "session_excuses_circle_id_fkey" FOREIGN KEY ("circle_id") REFERENCES "circles"("id") ON DELETE SET NULL ON UPDATE CASCADE;
ALTER TABLE "session_excuses" ADD CONSTRAINT "session_excuses_decided_by_id_fkey" FOREIGN KEY ("decided_by_id") REFERENCES "users"("id") ON DELETE SET NULL ON UPDATE CASCADE;
