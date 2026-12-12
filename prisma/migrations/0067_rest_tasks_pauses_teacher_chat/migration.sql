-- AlterTable: the tasks of the days off the wird (such as Friday and Saturday), set by the administration per track.
ALTER TABLE "track_templates" ADD COLUMN "rest_day_tasks" JSONB;

-- AlterTable: the rest-day tasks a student ticked with her weekly review.
ALTER TABLE "day_completions" ADD COLUMN "task_ids" INTEGER[] DEFAULT ARRAY[]::INTEGER[];

-- CreateTable: days the plan stops, such as a stage exam week, for the whole program, a track or a circle.
CREATE TABLE "plan_pauses" (
    "id" VARCHAR(32) NOT NULL,
    "track_id" VARCHAR(32),
    "circle_id" VARCHAR(32),
    "starts_on" DATE NOT NULL,
    "ends_on" DATE NOT NULL,
    "reason" VARCHAR(160) NOT NULL,
    "created_by_id" VARCHAR(32),
    "created_at" TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "plan_pauses_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "plan_pauses_ends_on_idx" ON "plan_pauses"("ends_on");

-- AddForeignKey
ALTER TABLE "plan_pauses" ADD CONSTRAINT "plan_pauses_track_id_fkey" FOREIGN KEY ("track_id") REFERENCES "track_templates"("id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "plan_pauses" ADD CONSTRAINT "plan_pauses_circle_id_fkey" FOREIGN KEY ("circle_id") REFERENCES "circles"("id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "plan_pauses" ADD CONSTRAINT "plan_pauses_created_by_id_fkey" FOREIGN KEY ("created_by_id") REFERENCES "users"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- CreateTable: a student's conversation with her circle's teacher.
CREATE TABLE "teacher_chats" (
    "id" VARCHAR(32) NOT NULL,
    "student_id" VARCHAR(32) NOT NULL,
    "teacher_id" VARCHAR(32) NOT NULL,
    "student_unread" INTEGER NOT NULL DEFAULT 0,
    "teacher_unread" INTEGER NOT NULL DEFAULT 0,
    "last_message_at" TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "created_at" TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "teacher_chats_pkey" PRIMARY KEY ("id")
);

CREATE TABLE "teacher_chat_messages" (
    "id" VARCHAR(32) NOT NULL,
    "chat_id" VARCHAR(32) NOT NULL,
    "author_id" VARCHAR(32),
    "from_teacher" BOOLEAN NOT NULL,
    "body" VARCHAR(2000) NOT NULL,
    "created_at" TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "teacher_chat_messages_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "teacher_chats_student_id_teacher_id_key" ON "teacher_chats"("student_id", "teacher_id");
CREATE INDEX "teacher_chats_teacher_id_last_message_at_idx" ON "teacher_chats"("teacher_id", "last_message_at");
CREATE INDEX "teacher_chat_messages_chat_id_created_at_idx" ON "teacher_chat_messages"("chat_id", "created_at");

-- AddForeignKey
ALTER TABLE "teacher_chats" ADD CONSTRAINT "teacher_chats_student_id_fkey" FOREIGN KEY ("student_id") REFERENCES "users"("id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "teacher_chats" ADD CONSTRAINT "teacher_chats_teacher_id_fkey" FOREIGN KEY ("teacher_id") REFERENCES "users"("id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "teacher_chat_messages" ADD CONSTRAINT "teacher_chat_messages_chat_id_fkey" FOREIGN KEY ("chat_id") REFERENCES "teacher_chats"("id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "teacher_chat_messages" ADD CONSTRAINT "teacher_chat_messages_author_id_fkey" FOREIGN KEY ("author_id") REFERENCES "users"("id") ON DELETE SET NULL ON UPDATE CASCADE;
