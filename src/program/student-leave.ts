import type { PrismaService } from '../prisma/prisma.service.js';
import { programDate } from '../common/program-day.js';

// A student's leave: a pause of her plan alone, given by her teacher or the administration.

export interface StudentLeave {
  id: string;
  /** YYYY-MM-DD, both days included. */
  startsOn: string;
  endsOn: string;
  reason: string;
  createdBy: string | null;
  /** Given by the administration, so only it ends it. */
  byAdmin: boolean;
  status: 'running' | 'upcoming';
}

const iso = (date: Date) => date.toISOString().slice(0, 10);

/** The leave each student is in, or else her next one. Students without one are left out. */
export async function leavesOf(prisma: PrismaService, studentIds: string[], today = programDate()): Promise<Map<string, StudentLeave>> {
  const rows = await prisma.planPause.findMany({
    where: { studentId: { in: studentIds }, endsOn: { gte: today } },
    orderBy: { startsOn: 'desc' },
    select: { id: true, studentId: true, startsOn: true, endsOn: true, reason: true, createdBy: { select: { fullName: true, role: true } } },
  });
  // Latest start first, so the earliest is the one that stays.
  return new Map(
    rows.map(({ id, studentId, startsOn, endsOn, reason, createdBy }) => [
      studentId!,
      {
        id,
        startsOn: iso(startsOn),
        endsOn: iso(endsOn),
        reason,
        createdBy: createdBy?.fullName ?? null,
        byAdmin: isByAdmin(createdBy),
        status: startsOn > today ? 'upcoming' : 'running',
      },
    ]),
  );
}

export const isByAdmin = (createdBy: { role: string } | null) => createdBy !== null && createdBy.role !== 'TEACHER';
