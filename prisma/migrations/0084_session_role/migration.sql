-- A supervisor may also hold an administration rank. She chooses at each sign-in which of the two she works as, and the
-- session keeps the choice. Null for everyone with one role, and until she chooses.
ALTER TABLE "refresh_tokens" ADD COLUMN "acting_role" "Role";

-- Every employee still has a rank, and a supervisor may now have one. No one else does.
ALTER TABLE "users" DROP CONSTRAINT "users_rank_only_for_employees";
ALTER TABLE "users" ADD CONSTRAINT "users_rank_only_for_employees"
  CHECK (CASE WHEN "rank_id" IS NULL THEN "role"::text <> 'EMPLOYEE' ELSE "role"::text IN ('EMPLOYEE', 'SUPERVISOR') END);
