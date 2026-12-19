-- The teacher may waive approval for moving her circle's students to the next surah (no exam, no lesson to confirm).
ALTER TABLE "circles" ADD COLUMN "waive_gate_approval" BOOLEAN NOT NULL DEFAULT false;
