-- AlterTable: no track lets teachers upload week plans until the administration turns it on.
ALTER TABLE "track_templates" ADD COLUMN "teacher_week_plans" BOOLEAN NOT NULL DEFAULT false;

-- CreateTable
CREATE TABLE "week_plan_images" (
    "id" VARCHAR(32) NOT NULL,
    "circle_id" VARCHAR(32) NOT NULL,
    "week_start" DATE NOT NULL,
    "mime_type" VARCHAR(20) NOT NULL,
    "uploaded_by_id" VARCHAR(32),
    "created_at" TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "week_plan_images_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "week_plan_images_circle_id_week_start_key" ON "week_plan_images"("circle_id", "week_start");

-- AddForeignKey
ALTER TABLE "week_plan_images" ADD CONSTRAINT "week_plan_images_circle_id_fkey" FOREIGN KEY ("circle_id") REFERENCES "circles"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "week_plan_images" ADD CONSTRAINT "week_plan_images_uploaded_by_id_fkey" FOREIGN KEY ("uploaded_by_id") REFERENCES "users"("id") ON DELETE SET NULL ON UPDATE CASCADE;
