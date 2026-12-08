-- AlterEnum: a student who signed up while the administration had closed enrollment. She waits, with no test and no
-- plan, until enrollment opens again.
ALTER TYPE "AdmissionStatus" ADD VALUE 'WAITLISTED';
