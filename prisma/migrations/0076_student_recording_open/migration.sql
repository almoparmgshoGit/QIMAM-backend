-- The teacher may open recorded recitation for chosen students of her circle, not only for the whole circle.
ALTER TABLE "circle_memberships" ADD COLUMN "recording_open" BOOLEAN NOT NULL DEFAULT false;
