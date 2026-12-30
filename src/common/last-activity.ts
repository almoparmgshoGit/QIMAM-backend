import type { PrismaService } from '../prisma/prisma.service.js';

const DAY_MS = 24 * 60 * 60 * 1000;

/** When a portion's steps were last touched by the student, while only her teacher has ticked any. */
export const NEVER_WORKED = new Date(0);

/**
 * When each student last did something herself: attended, recited, or worked on her wird, review, recording, gate or
 * exam. An absence or an excuse recorded for her is not her activity, nor is a teacher hearing an older recording.
 */
export async function lastActivityOf(prisma: PrismaService, studentIds: string[]): Promise<Map<string, Date>> {
  const last = new Map<string, Date>();
  const note = (studentId: string, at: Date | null | undefined) => {
    const known = last.get(studentId);
    if (at && (!known || at > known)) last.set(studentId, at);
  };
  if (studentIds.length === 0) return last;

  const studentId = { in: studentIds };
  const attended = { in: ['PRESENT', 'LATE'] as ('PRESENT' | 'LATE')[] };
  const plans = await prisma.studentPlan.findMany({ where: { studentId }, select: { id: true, studentId: true } });
  const planId = { in: plans.map(({ id }) => id) };
  const _max = { createdAt: true } as const;
  const [recited, days, wirds, steps, ...rest] = await Promise.all([
    prisma.evaluation.groupBy({ by: ['studentId'], where: { studentId, attendance: attended, attendanceOn: null }, _max }),
    prisma.evaluation.findMany({
      where: { studentId, attendance: attended, attendanceOn: { not: null } },
      distinct: ['studentId'],
      orderBy: [{ studentId: 'asc' }, { attendanceOn: 'desc' }],
      select: { studentId: true, attendanceOn: true, createdAt: true },
    }),
    prisma.wirdLog.groupBy({ by: ['planId'], where: { planId, source: 'STUDENT' }, _max }),
    prisma.wirdProgress.groupBy({ by: ['planId'], where: { planId, updatedAt: { gt: NEVER_WORKED } }, _max: { updatedAt: true } }),
    prisma.dayCompletion.groupBy({ by: ['studentId'], where: { studentId }, _max }),
    prisma.restTaskTick.groupBy({ by: ['studentId'], where: { studentId }, _max }),
    prisma.companionRecitation.groupBy({ by: ['studentId'], where: { studentId }, _max }),
    prisma.recitationRecording.groupBy({ by: ['studentId'], where: { studentId }, _max }),
    prisma.stageExam.groupBy({ by: ['studentId'], where: { studentId }, _max }),
  ]);
  const reflections = await prisma.tadabburReflection.groupBy({ by: ['studentId'], where: { studentId }, _max: { updatedAt: true } });

  const studentOf = new Map(plans.map((plan) => [plan.id, plan.studentId]));
  for (const row of [...recited, ...rest.flat()]) note(row.studentId, row._max.createdAt);
  // A past day corrected today was still that day's attendance.
  for (const row of days) note(row.studentId, new Date(Math.min(row.createdAt.getTime(), row.attendanceOn!.getTime() + DAY_MS)));
  for (const row of wirds) note(studentOf.get(row.planId)!, row._max.createdAt);
  for (const row of steps) note(studentOf.get(row.planId)!, row._max.updatedAt);
  for (const row of reflections) note(row.studentId, row._max.updatedAt);
  return last;
}
