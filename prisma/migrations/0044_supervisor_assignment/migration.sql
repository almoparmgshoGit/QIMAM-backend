-- Scopes are replaced by assigning each teacher to a supervisor. Existing teachers start unassigned,
-- and the administration assigns them from the dashboard.

-- A teacher's supervisor.
ALTER TABLE "users" ADD COLUMN "supervisor_id" VARCHAR(32);
ALTER TABLE "users" ADD CONSTRAINT "users_supervisor_id_fkey" FOREIGN KEY ("supervisor_id") REFERENCES "users"("id") ON DELETE SET NULL ON UPDATE CASCADE;
CREATE INDEX "users_supervisor_id_idx" ON "users"("supervisor_id");

-- An announcement for a supervisor's circles now names her. One a supervisor wrote stays hers.
ALTER TABLE "announcements" ADD COLUMN "supervisor_id" VARCHAR(32);
UPDATE "announcements" AS a SET "supervisor_id" = a."author_id"
  FROM "users" AS u
  WHERE a."scope" = 'SCOPE' AND u."id" = a."author_id" AND u."role" = 'SUPERVISOR';
ALTER TABLE "announcements" ADD CONSTRAINT "announcements_supervisor_id_fkey" FOREIGN KEY ("supervisor_id") REFERENCES "users"("id") ON DELETE CASCADE ON UPDATE CASCADE;
CREATE INDEX "announcements_supervisor_id_published_at_idx" ON "announcements"("supervisor_id", "published_at");

-- Scopes go.
ALTER TABLE "announcements" DROP CONSTRAINT "announcements_scope_id_fkey";
DROP INDEX "announcements_scope_id_published_at_idx";
ALTER TABLE "announcements" DROP COLUMN "scope_id";

ALTER TABLE "circles" DROP CONSTRAINT "circles_scope_id_fkey";
DROP INDEX "circles_scope_id_idx";
ALTER TABLE "circles" DROP COLUMN "scope_id";

ALTER TABLE "users" DROP CONSTRAINT "users_scope_id_fkey";
ALTER TABLE "users" DROP COLUMN "scope_id";

DROP TABLE "scopes";
