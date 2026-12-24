-- The circle time a student chooses at sign-up: the id of one in the administration's list, kept in the settings.
-- Accounts from before it have none.
ALTER TABLE "users" ADD COLUMN "circle_time" VARCHAR(40);
