import type { PrismaService } from '../prisma/prisma.service.js';
import { consolidationHold, type ConsolidationEnd, type ConsolidationHold, type PauseRange, type PlanUnit } from './plan-engine.js';

// The consolidation and tafsir days after each surah. A track sets them, and a circle may set its own in their
// place, so some circles of a track have them and others don't.

/** Each student's circle's own consolidation days, for those whose current circle sets them. */
export async function circleConsolidationDays(prisma: PrismaService, studentIds: string[]): Promise<Map<string, number>> {
  if (studentIds.length === 0) return new Map();
  const rows = await prisma.circleMembership.findMany({
    where: { studentId: { in: studentIds }, leftAt: null, circle: { consolidationDays: { not: null } } },
    select: { studentId: true, circle: { select: { consolidationDays: true } } },
  });
  return new Map(rows.map(({ studentId, circle }) => [studentId, circle.consolidationDays!]));
}

/** The consolidation days a student's plan follows: her circle's own when it sets them, otherwise her track's. */
export async function consolidationDaysFor(prisma: PrismaService, studentId: string, trackDays: number): Promise<number> {
  return (await circleConsolidationDays(prisma, [studentId])).get(studentId) ?? trackDays;
}

/** What of a plan says whether a consolidation holds it. */
export type HeldPlan = { id: string; studentId: string; completedUnits: number; baseUnits: number; baseConsolidation: boolean; startOn: Date };

const DAY_MS = 24 * 60 * 60 * 1000;

/**
 * Whether the surah she finished last still holds the next one back today. Only a surah she memorized holds
 * anything: one skipped, or counted done when her place in the plan was set, goes straight on, even if she had
 * finished it herself just before: choosing the next wird is choosing to go on. A wird set to begin with a surah's
 * consolidation holds from the day it begins.
 */
export async function consolidationHoldFor(
  prisma: PrismaService,
  plan: HeldPlan,
  units: PlanUnit[],
  rules: { wirdDays: number[]; consolidationDays: number; pauses?: PauseRange[] },
  end: ConsolidationEnd,
  today: Date,
): Promise<ConsolidationHold | null> {
  const last = units[plan.completedUnits - 1] as PlanUnit | undefined;
  if (!last?.lastOfSurah || rules.consolidationDays <= 0 || plan.completedUnits >= units.length) return null;

  // Nothing has been done since her place was set. Setting it keeps the logs before it, so they don't decide here.
  const atSetPlace = plan.completedUnits === plan.baseUnits;
  if (atSetPlace && !plan.baseConsolidation) return null;

  const log = await prisma.wirdLog.findUnique({
    where: { planId_unitIndex: { planId: plan.id, unitIndex: last.index } },
    select: { doneOn: true, source: true },
  });
  const finishedOn = atSetPlace ? new Date(plan.startOn.getTime() - DAY_MS) : log && log.source !== 'SKIP' ? log.doneOn : null;
  if (!finishedOn) return null;
  const marked = await prisma.dayCompletion.findMany({
    where: { studentId: plan.studentId, kind: 'CONSOLIDATION', doneOn: { gt: finishedOn } },
    select: { doneOn: true },
  });
  return consolidationHold(
    units,
    rules.wirdDays,
    rules.consolidationDays,
    end,
    plan.completedUnits,
    finishedOn,
    today,
    marked.map(({ doneOn }) => doneOn),
    rules.pauses,
  );
}
