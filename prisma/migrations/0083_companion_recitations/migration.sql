-- «سمّعتُ مع رفيقة»: the teacher lets her circle finish the session step by reciting to a companion, whose name is kept.
ALTER TABLE "circles" ADD COLUMN "companion_recitation" BOOLEAN NOT NULL DEFAULT false;

CREATE TABLE "companion_recitations" (
    "id" VARCHAR(32) NOT NULL,
    "student_id" VARCHAR(32) NOT NULL,
    "circle_id" VARCHAR(32),
    "companion_name" VARCHAR(60) NOT NULL,
    "surah" SMALLINT NOT NULL,
    "from_ayah" SMALLINT NOT NULL,
    "to_ayah" SMALLINT NOT NULL,
    "done_on" DATE NOT NULL,
    "created_at" TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "companion_recitations_pkey" PRIMARY KEY ("id")
);
CREATE UNIQUE INDEX "companion_recitations_student_id_done_on_surah_from_ayah_key" ON "companion_recitations"("student_id", "done_on", "surah", "from_ayah");
ALTER TABLE "companion_recitations" ADD CONSTRAINT "companion_recitations_student_id_fkey" FOREIGN KEY ("student_id") REFERENCES "users"("id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "companion_recitations" ADD CONSTRAINT "companion_recitations_circle_id_fkey" FOREIGN KEY ("circle_id") REFERENCES "circles"("id") ON DELETE SET NULL ON UPDATE CASCADE;
