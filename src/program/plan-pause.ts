import type { PrismaService } from '../prisma/prisma.service.js';
import { pauseOn, type PauseRange } from './plan-engine.js';

// Days the plan stops, such as a stage exam week, set by the administration for the whole program, a track or a
// circle, or a leave given to one student. A student's plan stops on the pauses of the program, of her plan's track and
// of her current circle, and on her own leaves. A pause of the program or of a track may leave out some circles.

const DAY_MS = 24 * 60 * 60 * 1000;

export interface StudentPause extends PauseRange {
  id: string;
  reason: string;
}

/** Each student's pauses, past and coming, for the plan to leave their wird days out. */
export async function pausesFor(prisma: PrismaService, studentIds: string[]): Promise<Map<string, StudentPause[]>> {
  const result = new Map<string, StudentPause[]>(studentIds.map((id) => [id, []]));
  if (studentIds.length === 0) return result;
  const [plans, memberships] = await Promise.all([
    prisma.studentPlan.findMany({ where: { studentId: { in: studentIds } }, select: { studentId: true, templateId: true } }),
    prisma.circleMembership.findMany({ where: { studentId: { in: studentIds }, leftAt: null }, select: { studentId: true, circleId: true } }),
  ]);
  const trackIds = [...new Set(plans.map(({ templateId }) => templateId))];
  const circleIds = [...new Set(memberships.map(({ circleId }) => circleId))];
  const pauses = await prisma.planPause.findMany({
    // Without a student: a leave has no track or circle either, and must never stop anyone else.
    where: { OR: [{ trackId: null, circleId: null, studentId: null }, { trackId: { in: trackIds } }, { circleId: { in: circleIds } }, { studentId: { in: studentIds } }] },
    select: { id: true, trackId: true, circleId: true, studentId: true, startsOn: true, endsOn: true, reason: true, exceptions: { select: { circleId: true, fromDay: true } } },
    orderBy: { startsOn: 'asc' },
  });
  if (pauses.length === 0) return result;

  const trackOf = new Map(plans.map(({ studentId, templateId }) => [studentId, templateId]));
  const circlesOf = new Map<string, Set<string>>();
  for (const { studentId, circleId } of memberships) {
    if (!circlesOf.has(studentId)) circlesOf.set(studentId, new Set());
    circlesOf.get(studentId)!.add(circleId);
  }
  for (const studentId of studentIds) {
    const track = trackOf.get(studentId);
    const circles = circlesOf.get(studentId);
    result.set(
      studentId,
      pauses
        .filter((pause) =>
          pause.studentId
            ? pause.studentId === studentId
            : (!pause.trackId && !pause.circleId) || (pause.trackId && pause.trackId === track) || (pause.circleId && circles?.has(pause.circleId)),
        )
        .flatMap(({ id, startsOn, endsOn, reason, exceptions }) => {
          // Where her circle is left out, the pause ends for her the day before that began, or never begins.
          const excepted = exceptions.find(({ circleId }) => circles?.has(circleId));
          const lastDay = excepted && excepted.fromDay <= endsOn ? new Date(excepted.fromDay.getTime() - DAY_MS) : endsOn;
          return lastDay < startsOn ? [] : [{ id, startsOn, endsOn: lastDay, reason }];
        }),
    );
  }
  return result;
}

/** The pause a student's plan is in today, or null. */
export function currentPause(pauses: StudentPause[] | undefined, today: Date): StudentPause | null {
  return (pauseOn(pauses, today) as StudentPause | undefined) ?? null;
}
