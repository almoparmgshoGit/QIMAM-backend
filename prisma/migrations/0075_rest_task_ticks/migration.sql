-- A rest-day task ticked on its own, shown as the day's steps in place of the wird's, before the day's review.
CREATE TABLE "rest_task_ticks" (
    "student_id" VARCHAR(32) NOT NULL,
    "done_on" DATE NOT NULL,
    "task_id" INTEGER NOT NULL,
    "created_at" TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "rest_task_ticks_pkey" PRIMARY KEY ("student_id","done_on","task_id")
);

ALTER TABLE "rest_task_ticks" ADD CONSTRAINT "rest_task_ticks_student_id_fkey" FOREIGN KEY ("student_id") REFERENCES "users"("id") ON DELETE CASCADE ON UPDATE CASCADE;
