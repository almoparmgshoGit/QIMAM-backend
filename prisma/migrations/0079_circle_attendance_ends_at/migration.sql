-- Attendance is automatic, and each circle's day runs until its own time after midnight (01:00 by default).
ALTER TABLE "circles" ADD COLUMN "attendance_ends_at" VARCHAR(5) NOT NULL DEFAULT '01:00';
