-- A teacher may hold an administration rank besides her own role, as a supervisor may. She chooses which to work as at
-- each sign-in. Every employee still has a rank, and an administrator or a student has none.
ALTER TABLE "users" DROP CONSTRAINT "users_rank_only_for_employees";
ALTER TABLE "users" ADD CONSTRAINT "users_rank_only_for_employees"
  CHECK (CASE WHEN "rank_id" IS NULL THEN "role"::text <> 'EMPLOYEE' ELSE "role"::text IN ('EMPLOYEE', 'SUPERVISOR', 'TEACHER') END);
