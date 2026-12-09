-- CreateTable: PDFs beside a track's plan, such as a tafsir file, each with its own title.
CREATE TABLE "track_files" (
    "id" VARCHAR(32) NOT NULL,
    "track_template_id" VARCHAR(32) NOT NULL,
    "title" VARCHAR(80) NOT NULL,
    "created_at" TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "track_files_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "track_files_track_template_id_idx" ON "track_files"("track_template_id");

-- AddForeignKey
ALTER TABLE "track_files" ADD CONSTRAINT "track_files_track_template_id_fkey" FOREIGN KEY ("track_template_id") REFERENCES "track_templates"("id") ON DELETE CASCADE ON UPDATE CASCADE;
