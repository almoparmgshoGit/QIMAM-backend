-- A rank whose employees act exactly as an administrator.
ALTER TABLE "staff_ranks" ADD COLUMN "full_access" BOOLEAN NOT NULL DEFAULT false;
