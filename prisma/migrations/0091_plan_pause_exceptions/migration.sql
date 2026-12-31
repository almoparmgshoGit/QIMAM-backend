-- CreateTable: circles that go on with their plan during a pause of the program or of their track.
CREATE TABLE "plan_pause_exceptions" (
    "pause_id" VARCHAR(32) NOT NULL,
    "circle_id" VARCHAR(32) NOT NULL,
    "from_day" DATE NOT NULL,

    CONSTRAINT "plan_pause_exceptions_pkey" PRIMARY KEY ("pause_id","circle_id")
);

-- CreateIndex
CREATE INDEX "plan_pause_exceptions_circle_id_idx" ON "plan_pause_exceptions"("circle_id");

-- AddForeignKey
ALTER TABLE "plan_pause_exceptions" ADD CONSTRAINT "plan_pause_exceptions_pause_id_fkey" FOREIGN KEY ("pause_id") REFERENCES "plan_pauses"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "plan_pause_exceptions" ADD CONSTRAINT "plan_pause_exceptions_circle_id_fkey" FOREIGN KEY ("circle_id") REFERENCES "circles"("id") ON DELETE CASCADE ON UPDATE CASCADE;
