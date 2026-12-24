-- حصص مسار التصحيح الأسبوعية، ونصوص صفحة المسار وبطاقته، وخيار نقطة البداية، وفواصل مراجعة المقاطع: كلها تعدّلها الإدارة من المسار.
ALTER TABLE "track_templates"
  ADD COLUMN "weekly_classes" JSONB,
  ADD COLUMN "page" JSONB,
  ADD COLUMN "start_choice" BOOLEAN NOT NULL DEFAULT false,
  ADD COLUMN "review_intervals" INTEGER[] NOT NULL DEFAULT ARRAY[1, 3, 7, 14, 30, 60];

-- كان خيار البداية ثابتًا في الكود لمسار الضبط والتثبيت وحده.
UPDATE "track_templates" SET "start_choice" = true WHERE "code" = 'stabilization';

-- الجلسة التي فتحتها المعلمة لحصة أسبوعية: جلسة واحدة لكل حصة في موعدها.
ALTER TABLE "live_sessions" ADD COLUMN "weekly_class_id" VARCHAR(40);
CREATE UNIQUE INDEX "live_sessions_weekly_class_id_scheduled_at_key" ON "live_sessions"("weekly_class_id", "scheduled_at");
