import { Injectable } from '@nestjs/common';
import type { StaffActor } from '../auth/staff.decorators.js';
import { ApiError } from '../common/api-error.js';
import { NEVER_WORKED } from '../common/last-activity.js';
import { presentFromWork, WIRD_DONE_TITLE } from '../common/attendance-present.js';
import { circleAttendanceDay } from '../common/attendance-window.js';
import { studentCircleRecitation } from '../common/circle-recitation.js';
import { circleConsolidationDays, consolidationDaysFor, consolidationHoldFor, type HeldPlan } from './consolidation.js';
import type { WirdPosition } from './plan-position.schemas.js';
import { pausesFor } from './plan-pause.js';
import { hasRecordingExcuse } from './session-step.js';
import { programDate } from '../common/program-day.js';
import { findSurah } from '../common/surahs.js';
import type { Prisma } from '../generated/prisma/client.js';
import type { ConsolidationEnd, DailyUnit, GateMode, WirdSource } from '../generated/prisma/enums.js';
import { AuditService } from '../prisma/audit.service.js';
import { PrismaService } from '../prisma/prisma.service.js';
import {
  buildUnits,
  type ConsolidationHold,
  buildWeek,
  computeProgress,
  convertCompletedUnits,
  type DailyAmount,
  type HeardRange,
  DAY_MS,
  dailyUnitLabel,
  delayLabel,
  dueUnitsToday,
  firstOpenStep,
  type SessionEvent,
  heardUpTo,
  repeatsDonePortion,
  wirdTodayLabel,
  sessionEventFinishes,
  sessionsOf,
  stepOptions,
  type PlanProgress,
  type PauseRange,
  pauseOn,
  type PlanRules,
  type PlanUnit,
  resumeIndexAfter,
  unitLabel,
  wirdConfigOf,
  wirdCountsOf,
  isWirdDate,
} from './plan-engine.js';
import { type BadgeMetrics, badgeReached, EMPTY_METRICS } from './badge-rules.js';
import { reviewEndsOnFor } from './review-rules.js';
import { pageRangeFor } from './scope.js';
import { NotificationsService } from './notifications.service.js';
import { SettingsService, type SettingValue } from './settings.service.js';
import { StageExamService } from './stage-exam.service.js';

export type StudentPlanStatus = 'no_plan' | 'regular' | 'late' | 'awaiting_gate' | 'completed';

export interface PlanSummary extends PlanProgress {
  status: StudentPlanStatus;
  delay: string | null;
  /** The surah being memorized, or waiting at its gate. */
  currentSurah: number | null;
  /** What comes next, such as «الكهف · 54-57». */
  nextLabel: string | null;
  gateSurah: number | null;
  passedSurahs: number;
  /** Portions due up to today, today's own included, that aren't done yet. Zero once today's wird is caught up. */
  owedToday: number;
  /** Today is one of her track's wird days, not a day off it (a review day) nor paused. */
  wirdDayToday: boolean;
}

const NO_PLAN: PlanSummary = {
  status: 'no_plan',
  totalUnits: 0,
  completedUnits: 0,
  expectedUnits: 0,
  behindUnits: 0,
  behindPages: 0,
  behindDays: 0,
  commitment: null,
  progress: 0,
  delay: null,
  currentSurah: null,
  nextLabel: null,
  gateSurah: null,
  passedSurahs: 0,
  owedToday: 0,
  wirdDayToday: false,
};

/** How far back a mastered recitation still stands for a portion the plan was set back to. */
const HEARD_DAYS = 7;

const plusDays = (date: Date, days: number) => new Date(date.getTime() + days * DAY_MS);

interface GateContext {
  settings: SettingValue<'gate'>;
  mode: GateMode;
  exceptions: { type: string; expiresAt: Date | null }[];
  tasksTotal: number;
  tasksDone: number;
  /** Null until the administration publishes the surah's lesson. */
  content: { journaling: boolean } | null;
  reflected: boolean;
  /** A tadabbur lesson on the surah is scheduled for her track and section. Only then must she attend one. */
  hasLesson: boolean;
  /** Her circle's teacher waived approval for moving on: no exam, and the lesson counts on her own word. */
  approvalWaived: boolean;
  /** Her circle's teacher puts an exam after each surah, where the administration set none. */
  examByTeacher: boolean;
}

/** The later of two days. A null second day leaves the first. */
const laterOf = (day: Date, other: Date | null): Date => (other && other > day ? other : day);

/** The dates that can set when a student's plan begins, read together. */
const START_DATES = {
  planStartsOn: true,
  trackTemplate: { select: { planStartsOn: true } },
  memberships: { where: { leftAt: null }, select: { circle: { select: { planStartsOn: true } } }, take: 1 },
} satisfies Prisma.UserSelect;

type StartDates = {
  planStartsOn: Date | null;
  trackTemplate: { planStartsOn: Date | null } | null;
  memberships: { circle: { planStartsOn: Date | null } }[];
};

/** The circle's date, else the track's: what a student without a date of her own follows. */
const groupStartOf = (student: StartDates): Date | null =>
  student.memberships[0]?.circle.planStartsOn ?? student.trackTemplate?.planStartsOn ?? null;

/** The day set for the plan to begin: the student's own date, else her circle's, else her track's. */
const startDateOf = (student: StartDates): Date | null => student.planStartsOn ?? groupStartOf(student);

/** What a student has memorized of a surah, and whether the portion after it is today's wird or tomorrow's. */
export type PositionRange = { surah: number; fromAyah: number; toAyah: number; startsOn: 'today' | 'tomorrow' };

@Injectable()
export class PlanService {
  private readonly unitCache = new Map<string, PlanUnit[]>();

  constructor(
    private readonly prisma: PrismaService,
    private readonly settings: SettingsService,
    private readonly audit: AuditService,
    private readonly notifications: NotificationsService,
    private readonly stageExams: StageExamService,
  ) {}

  /** Starts a student's plan on their track, once accepted, if they have a memorization track and no plan yet. */
  async startPlan(studentId: string): Promise<void> {
    const student = await this.prisma.user.findUnique({
      where: { id: studentId },
      select: {
        admissionStatus: true,
        trackStart: true,
        planStartsOn: true,
        trackTemplate: { select: { id: true, kind: true, surahOrder: true, juzFrom: true, juzTo: true, durationMonths: true, planStartsOn: true } },
        memberships: START_DATES.memberships,
        plan: { select: { id: true } },
      },
    });
    // A plan she has already follows the day set for her circle, which may have just changed.
    if (student?.plan) {
      await this.followStartDate([studentId]);
      return;
    }
    const template = student?.trackTemplate;
    // A review track runs a plan as memorization does. A correction track has none.
    if (student?.admissionStatus !== 'ACCEPTED' || !template || template.kind === 'CORRECTION') return;

    // On the stabilization track a student chooses to begin at Al-Kahf or at Al-Fatiha. The plan goes round from there
    // in the track's own order. A surah outside the track's scope leaves the plan at the track's own start.
    const order = template.surahOrder;
    const startSurah = student?.trackStart === 'KAHF' ? 18 : student?.trackStart === 'FATIHA' ? 1 : null;
    const from = startSurah === null ? 0 : Math.max(order.indexOf(startSurah), 0);
    const surahOrder = [...order.slice(from), ...order.slice(0, from)];

    const startOn = laterOf(programDate(), startDateOf(student));
    await this.prisma.studentPlan.createMany({
      data: [
        {
          studentId,
          templateId: template.id,
          startOn,
          surahOrder,
          pageRange: pageRangeFor(template.juzFrom, template.juzTo),
          reviewEndsOn: template.kind === 'REVIEW' ? reviewEndsOnFor(startOn, template.durationMonths) : null,
        },
      ],
      skipDuplicates: true,
    });
  }

  /**
   * Sets the day the student's plan begins, or clears it with null to follow her circle's or track's date, or to begin
   * today without one. A plan already running that she has worked on keeps its start. Without
   * a plan yet, the date waits for the plan to start.
   */
  async setStartDate(studentId: string, startsOn: Date | null): Promise<{ startOn: Date | null }> {
    const today = programDate();
    if (startsOn && startsOn < today) throw new ApiError(422, 'start_date_past');
    const dates = await this.prisma.user.findUnique({ where: { id: studentId }, select: START_DATES });
    const target = startsOn ?? (dates ? groupStartOf(dates) : null);
    const plan = await this.prisma.studentPlan.findUnique({
      where: { studentId },
      select: { id: true, startOn: true, completedUnits: true, template: { select: { kind: true, durationMonths: true } }, _count: { select: { logs: true, progress: true } } },
    });
    // Begun means a portion she or her teacher recorded, or a step ticked. A starting point the administration set
    // isn't work of hers, so it moves with the new date. A plan still waiting for its day moves in any case: work
    // recorded on it before that day must not hold it to a date since cleared. Its progress stays as it is.
    if (plan && plan.startOn <= today && (plan._count.logs > 0 || plan._count.progress > 0)) {
      throw new ApiError(409, 'plan_started');
    }
    const startOn = laterOf(today, target);
    await this.prisma.$transaction(async (tx) => {
      await tx.user.update({ where: { id: studentId }, data: { planStartsOn: startsOn } });
      if (plan) {
        await tx.studentPlan.updateMany({
          where: { id: plan.id, completedUnits: plan.completedUnits },
          data: { startOn, reviewEndsOn: plan.template.kind === 'REVIEW' ? reviewEndsOnFor(startOn, plan.template.durationMonths) : null },
        });
      }
    });
    return { startOn: plan ? startOn : null };
  }

  /**
   * Moves each plan not yet worked on to the day now set for it, after its track's or circle's date changed or the
   * student joined another circle. A running plan already worked on keeps its start, and so does one that began on its own
   * day with no date set now: a student who hasn't done her wird stays as late as she is. Returns how many moved and
   * how many were left because they had begun.
   */
  async followStartDate(studentIds: string[]): Promise<{ moved: number; begun: number }> {
    if (studentIds.length === 0) return { moved: 0, begun: 0 };
    const today = programDate();
    const students = await this.prisma.user.findMany({
      where: { id: { in: studentIds } },
      select: {
        ...START_DATES,
        plan: {
          select: {
            id: true,
            startOn: true,
            completedUnits: true,
            template: { select: { kind: true, durationMonths: true } },
            _count: { select: { logs: true, progress: true } },
          },
        },
      },
    });
    let moved = 0;
    let begun = 0;
    for (const student of students) {
      const plan = student.plan;
      if (!plan) continue;
      const startOn = laterOf(today, startDateOf(student));
      if (startOn.getTime() === plan.startOn.getTime()) continue;
      // Nothing waits any more, and the plan has already begun on its own day.
      if (startOn.getTime() === today.getTime() && plan.startOn <= today) continue;
      // Work recorded on a plan still waiting for its day doesn't hold it to that day.
      if (plan.startOn <= today && (plan._count.logs > 0 || plan._count.progress > 0)) {
        begun += 1;
        continue;
      }
      const { count } = await this.prisma.studentPlan.updateMany({
        where: { id: plan.id, completedUnits: plan.completedUnits },
        data: { startOn, reviewEndsOn: plan.template.kind === 'REVIEW' ? reviewEndsOnFor(startOn, plan.template.durationMonths) : null },
      });
      moved += count;
    }
    return { moved, begun };
  }

  /**
   * Sets the day plans on a track begin, or clears it. Students with a date of their own or in a circle with one keep
   * theirs. Plans not yet worked on move to the new day.
   */
  async setTrackStartDate(trackId: string, startsOn: Date | null): Promise<{ moved: number; begun: number }> {
    if (startsOn && startsOn < programDate()) throw new ApiError(422, 'start_date_past');
    await this.prisma.trackTemplate.update({ where: { id: trackId }, data: { planStartsOn: startsOn } });
    const students = await this.prisma.user.findMany({ where: { role: 'STUDENT', trackTemplateId: trackId, plan: { isNot: null } }, select: { id: true } });
    return this.followStartDate(students.map(({ id }) => id));
  }

  /** Sets the day plans in a circle begin, or clears it to follow the track. Students with a date of their own keep it. */
  async setCircleStartDate(circleId: string, startsOn: Date | null): Promise<{ moved: number; begun: number }> {
    if (startsOn && startsOn < programDate()) throw new ApiError(422, 'start_date_past');
    await this.prisma.circle.update({ where: { id: circleId }, data: { planStartsOn: startsOn } });
    const members = await this.prisma.circleMembership.findMany({ where: { circleId, leftAt: null }, select: { studentId: true } });
    return this.followStartDate(members.map(({ studentId }) => studentId));
  }

  /**
   * A new track or starting point begins the plan again: the old plan, its logs and any gate still waiting go.
   * With `startNow` the new plan begins at once; otherwise it begins when the student joins a circle.
   */
  async restartPlan(studentId: string, startNow: boolean): Promise<void> {
    await this.prisma.$transaction([
      // The logs and daily progress go with the plan.
      this.prisma.studentPlan.deleteMany({ where: { studentId } }),
      this.prisma.surahGate.deleteMany({ where: { studentId, status: 'PENDING' } }),
    ]);
    if (startNow) await this.startPlan(studentId);
  }

  /** Each student's standing, computed together so a list of any size runs a fixed number of queries. */
  async summaries(studentIds: string[]): Promise<Map<string, PlanSummary>> {
    const result = new Map<string, PlanSummary>(studentIds.map((id) => [id, NO_PLAN]));
    if (studentIds.length === 0) return result;

    const [plans, pending, passed, circleDays, pauses] = await Promise.all([
      this.prisma.studentPlan.findMany({
        where: { studentId: { in: studentIds } },
        include: { template: { select: { dailyUnit: true, dailyAyahs: true, wirdDays: true, consolidationDays: true } } },
      }),
      this.prisma.surahGate.findMany({
        where: { studentId: { in: studentIds }, status: 'PENDING' },
        select: { studentId: true, surah: true, openedOn: true },
      }),
      this.prisma.surahGate.groupBy({
        by: ['studentId'],
        where: { studentId: { in: studentIds }, status: { in: ['PASSED', 'SKIPPED'] } },
        _count: true,
      }),
      circleConsolidationDays(this.prisma, studentIds),
      pausesFor(this.prisma, studentIds),
    ]);
    const pendingBy = new Map(pending.map((gate) => [gate.studentId, gate]));
    const passedBy = new Map(passed.map((row) => [row.studentId, row._count]));
    const today = programDate();

    for (const plan of plans) {
      const rules = this.rulesOf(plan.template, circleDays.get(plan.studentId), pauses.get(plan.studentId));
      if (!rules) continue;
      const units = this.unitsOf(rules, plan);
      const gate = pendingBy.get(plan.studentId);
      const position = {
        startOn: plan.startOn,
        completedUnits: plan.completedUnits,
        baseUnits: plan.baseUnits,
        baseConsolidation: plan.baseConsolidation,
        creditedDays: plan.creditedDays,
        gateOpenedOn: gate?.openedOn ?? null,
      };
      const progress = computeProgress(units, rules, position, today);
      const next = units[plan.completedUnits] as PlanUnit | undefined;
      const owedToday = plan.status === 'COMPLETED' ? 0 : Math.max(0, dueUnitsToday(units, rules, position, today) - plan.completedUnits);

      const status: StudentPlanStatus =
        plan.status === 'COMPLETED' && !gate ? 'completed' : gate ? 'awaiting_gate' : progress.behindUnits > 0 ? 'late' : 'regular';

      result.set(plan.studentId, {
        ...progress,
        status,
        delay: delayLabel(progress),
        currentSurah: gate?.surah ?? next?.surah ?? null,
        nextLabel: next ? unitLabel(next, rules.dailyUnit) : null,
        gateSurah: gate?.surah ?? null,
        passedSurahs: passedBy.get(plan.studentId) ?? 0,
        owedToday,
        wirdDayToday: isWirdDate(rules, today),
      });
    }
    return result;
  }

  /** Each student's wird of today, as wirdTodayLabel words it. `summaries` are the same students'. */
  async wirdTodayLabels(studentIds: string[], summaries: Map<string, PlanSummary>): Promise<Map<string, string | null>> {
    if (studentIds.length === 0) return new Map();
    const today = programDate();
    const [plans, circleDays, pauses] = await Promise.all([
      this.prisma.studentPlan.findMany({
        where: { studentId: { in: studentIds } },
        include: {
          template: { select: { dailyUnit: true, dailyAyahs: true, wirdDays: true, consolidationDays: true, consolidationEnd: true } },
          logs: { where: { doneOn: today, source: { not: 'SKIP' } }, orderBy: { unitIndex: 'desc' }, take: 1, select: { unitIndex: true } },
        },
      }),
      circleConsolidationDays(this.prisma, studentIds),
      pausesFor(this.prisma, studentIds),
    ]);
    const labels = await Promise.all(
      plans.map(async (plan): Promise<[string, string | null]> => {
        const rules = this.rulesOf(plan.template, circleDays.get(plan.studentId), pauses.get(plan.studentId));
        if (!rules) return [plan.studentId, null];
        const owed = summaries.get(plan.studentId)?.owedToday ?? 0;
        const worked = plan.logs[0]?.unitIndex;
        // As in todayWird: a wird chosen anew for today is still to do, whatever was finished before the place it was set at.
        const settled = worked !== undefined && (worked >= plan.baseUnits || plan.startOn > today);
        const hold = await this.consolidationHold(plan, rules, plan.template.consolidationEnd, today);
        const doneUnit = settled && (owed === 0 || hold) ? worked : null;
        return [plan.studentId, wirdTodayLabel(this.unitsOf(rules, plan), rules.dailyUnit, { completedUnits: plan.completedUnits, owed, doneUnit, hold })];
      }),
    );
    return new Map(labels);
  }

  /** A student's week, for the app's plan screen and the teacher's profile page. */
  async weekFor(studentId: string) {
    const plan = await this.prisma.studentPlan.findUnique({
      where: { studentId },
      include: { template: { select: { name: true, dailyUnit: true, dailyAyahs: true, wirdDays: true, consolidationDays: true, consolidationEnd: true } } },
    });
    const today = programDate();
    const resolved = plan && (await this.rulesAndHold(plan, plan.template, today));
    if (!plan || !resolved) return null;
    const { rules, hold } = resolved;

    const gate = await this.prisma.surahGate.findFirst({ where: { studentId, status: 'PENDING' }, select: { openedOn: true } });
    const logs = await this.prisma.wirdLog.findMany({
      where: { planId: plan.id, doneOn: { gte: plusDays(today, -7) } },
      select: { doneOn: true },
    });
    const units = this.unitsOf(rules, plan);
    return {
      trackName: plan.template.name,
      startOn: plan.startOn,
      days: buildWeek(
        units,
        rules,
        { startOn: plan.startOn, completedUnits: plan.completedUnits, baseUnits: plan.baseUnits, baseConsolidation: plan.baseConsolidation, creditedDays: plan.creditedDays, gateOpenedOn: gate?.openedOn ?? null },
        today,
        new Set(logs.map(({ doneOn }) => doneOn.toISOString().slice(0, 10))),
        hold,
      ),
    };
  }

  /**
   * The unit finished today once today's wird is done, or null while it isn't. The wird is
   * daily, and a missed wird day carries over: today's wird is every portion due up to today, so the day is done
   * only once she has caught up. With nothing owed she may still do one portion ahead, and the next opens tomorrow.
   * A portion her teacher heard and marked mastered is the day's wird as much as one she finished herself: it stays
   * on show as done, and the next doesn't take its place. An approved skip doesn't use up her day, though it does
   * count toward what is owed.
   */
  async ownWirdToday(planId: string): Promise<number | null> {
    return (await this.todayWird(planId)).doneUnit;
  }

  /**
   * Refuses work on the next portion when today has none open: today's wird is done, or a surah she has just
   * finished has its consolidation days before the next one opens.
   */
  async assertWirdOpen(planId: string): Promise<void> {
    const plan = await this.prisma.studentPlan.findUnique({ where: { id: planId }, select: { startOn: true } });
    if (plan && plan.startOn > programDate()) throw new ApiError(409, 'plan_not_started');
    const wird = await this.todayWird(planId);
    if (wird.paused) throw new ApiError(409, 'plan_paused');
    if (wird.hold) throw new ApiError(409, 'consolidation_pending');
    if (wird.doneUnit !== null) throw new ApiError(409, 'wird_done_today');
  }

  /**
   * Today's wird: how many portions it holds, how many are done, and the last one finished once it is done.
   * `hold` is the surah whose consolidation keeps the next one closed today: once she finishes a surah nothing new
   * opens, even with portions still owed, until its consolidation days are over.
   */
  async todayWird(planId: string): Promise<{ doneUnit: number | null; total: number; done: number; hold: ConsolidationHold | null; paused?: boolean }> {
    const today = programDate();
    const [plan, logs] = await Promise.all([
      this.prisma.studentPlan.findUnique({
        where: { id: planId },
        include: { template: { select: { dailyUnit: true, dailyAyahs: true, wirdDays: true, consolidationDays: true, consolidationEnd: true } } },
      }),
      this.prisma.wirdLog.findMany({ where: { planId, doneOn: today }, orderBy: { unitIndex: 'desc' }, select: { unitIndex: true, source: true } }),
    ]);
    const resolved = plan && (await this.rulesAndHold(plan, plan.template, today));
    const worked = logs.find(({ source }) => source !== 'SKIP');
    if (!plan || !resolved) return { doneUnit: worked?.unitIndex ?? null, total: logs.length, done: logs.length, hold: null };
    const { rules, hold } = resolved;
    // A paused day has no wird: nothing new opens, and nothing carried over is owed until the pause ends.
    if (pauseOn(rules.pauses, today)) return { doneUnit: worked?.unitIndex ?? null, total: logs.length, done: logs.length, hold: null, paused: true };
    if (hold) return { doneUnit: worked?.unitIndex ?? null, total: logs.length, done: logs.length, hold };

    const gate = await this.prisma.surahGate.findFirst({ where: { studentId: plan.studentId, status: 'PENDING' }, select: { openedOn: true } });
    const units = this.unitsOf(rules, plan);
    const due = dueUnitsToday(
      units,
      rules,
      { startOn: plan.startOn, completedUnits: plan.completedUnits, baseUnits: plan.baseUnits, baseConsolidation: plan.baseConsolidation, creditedDays: plan.creditedDays, gateOpenedOn: gate?.openedOn ?? null },
      today,
    );
    const owed = Math.max(0, due - plan.completedUnits);
    // A wird chosen anew for today is still to do, whatever was finished today before the place it was set at.
    const settled = worked !== undefined && (worked.unitIndex >= plan.baseUnits || plan.startOn > today);
    const finished = plan.status === 'COMPLETED' || (settled && owed === 0);
    // Nothing owed and nothing done yet still leaves one portion to do today.
    const remaining = finished ? 0 : Math.max(1, owed);
    return { doneUnit: finished ? (worked?.unitIndex ?? null) : null, total: logs.length + remaining, done: logs.length, hold: null };
  }

  /**
   * Ticks the wird's session step for the portion the student is working on, when what the teacher did is
   * what the track asks of it: the voice session ending, or the recitation evaluated (or marked mastered),
   * heard the way the track recites. Nothing changes once today's wird is done, since the next portion hasn't
   * been started yet.
   *
   * One recitation finishes the step of one portion. A teacher's evaluation in the session moves the plan on before
   * the session ends, so an ending session (`startedAt`) leaves the next portion alone when one was finished since
   * it started, or by a teacher today. A recitation of a portion already done (`heard`) doesn't count for the next.
   */
  async markSessionStep(
    studentId: string,
    event: SessionEvent | { kind: 'EXCUSED' },
    { startedAt, heard }: { startedAt?: Date | null; heard?: HeardRange } = {},
  ): Promise<void> {
    const plan = await this.prisma.studentPlan.findUnique({
      where: { studentId },
      select: {
        id: true,
        status: true,
        completedUnits: true,
        startOn: true,
        surahOrder: true,
        pageRange: true,
        template: { select: { wirdSteps: true, recitationMode: true, repeatTarget: true, reviewTarget: true, listenTarget: true, dailyUnit: true, dailyAyahs: true } },
      },
    });
    if (!plan || plan.status !== 'ACTIVE' || plan.startOn > programDate()) return;
    const config = wirdConfigOf(plan.template, await studentCircleRecitation(this.prisma, studentId));
    const step = config.steps.find(({ kind }) => kind === 'SESSION');
    if (!step) return;
    // The teacher excused the step, or heard the recording she let the student send in place of the session she missed.
    const finishes =
      event.kind === 'EXCUSED' ||
      sessionEventFinishes(stepOptions(step).completion, event, config.recitationMode) ||
      (event.kind === 'EVALUATED' && event.via === 'RECORDING' && (await hasRecordingExcuse(this.prisma, studentId)));
    if (!finishes) return;
    if (event.kind === 'ENDED') {
      const spent = await this.prisma.wirdLog.count({
        where: {
          planId: plan.id,
          OR: [{ source: 'TEACHER', doneOn: programDate() }, ...(startedAt ? [{ source: { not: 'SKIP' as const }, createdAt: { gte: startedAt } }] : [])],
        },
      });
      if (spent > 0) return;
    }
    const { dailyUnit, dailyAyahs } = plan.template;
    if (heard && dailyUnit && repeatsDonePortion(this.unitsOf({ dailyUnit, dailyAyahs }, plan), plan.completedUnits, heard)) return;
    if ((await this.ownWirdToday(plan.id)) !== null) return;

    const key = { planId: plan.id, unitIndex: plan.completedUnits };
    const row = await this.prisma.wirdProgress.findUnique({ where: { planId_unitIndex: key }, select: { doneSteps: true, updatedAt: true } });
    if (row?.doneSteps.includes(step.id)) return;
    // Ticked for her, so it doesn't count as something she did (lastActivityOf).
    const updatedAt = row?.updatedAt ?? NEVER_WORKED;
    await this.prisma.wirdProgress.upsert({
      where: { planId_unitIndex: key },
      create: { ...key, doneSteps: [step.id], updatedAt },
      update: { doneSteps: { push: step.id }, updatedAt },
    });
  }

  /** Marks the next unit done. Refuses to pass a gate, or to count the same unit twice. */
  async completeNextUnit(studentId: string, source: WirdSource): Promise<void> {
    const plan = await this.prisma.studentPlan.findUnique({
      where: { studentId },
      include: {
        template: { select: { gateMode: true, stageExamMode: true, dailyUnit: true, dailyAyahs: true, dailySessions: true, wirdDays: true, consolidationDays: true, wirdSteps: true, recitationMode: true, repeatTarget: true, reviewTarget: true, listenTarget: true } },
      },
    });
    const rules = plan && this.rulesOf(plan.template);
    if (!plan || !rules) throw new ApiError(404, 'no_plan');
    if (plan.status === 'COMPLETED') throw new ApiError(409, 'plan_completed');

    const units = this.unitsOf(rules, plan);
    const index = plan.completedUnits;
    const unit = units[index];
    if (index > 0 && units[index - 1].lastOfSurah) {
      const gate = await this.prisma.surahGate.findUnique({
        where: { studentId_surah: { studentId, surah: units[index - 1].surah } },
        select: { status: true },
      });
      if (gate?.status === 'PENDING') throw new ApiError(409, 'gate_pending');
    }
    // A track may hold new memorization until the last seventh finished is tested.
    if (await this.stageExams.holdsBack(studentId, plan.template.stageExamMode)) throw new ApiError(409, 'stage_exam_pending');
    // A teacher's recitation or an approved skip stands on its own. A student's own wird needs every step.
    if (source === 'STUDENT') {
      await this.assertWirdOpen(plan.id);
      const progress = await this.prisma.wirdProgress.findUnique({
        where: { planId_unitIndex: { planId: plan.id, unitIndex: index } },
        select: { doneSteps: true, repeatCount: true, reviewCount: true, listenCount: true, doneSessions: true },
      });
      const counts = wirdCountsOf(progress);
      if (firstOpenStep(counts, wirdConfigOf(plan.template, await studentCircleRecitation(this.prisma, studentId)), index > 0)) throw new ApiError(409, 'wird_steps_incomplete');
      // A day split into sessions is done once every session is.
      const sessions = sessionsOf(unit, plan.template.dailySessions);
      if (sessions.some(({ number }) => !progress?.doneSessions.includes(number))) throw new ApiError(409, 'wird_sessions_incomplete');
    }

    const today = programDate();
    const gateSettings = await this.settings.get('gate');
    await this.prisma.$transaction(async (tx) => {
      // The index in the condition means two requests at once can't both advance past the same unit.
      const moved = await tx.studentPlan.updateMany({
        where: { id: plan.id, completedUnits: index, status: 'ACTIVE' },
        data: { completedUnits: index + 1, ...(index + 1 === units.length ? { status: 'COMPLETED', completedAt: new Date() } : {}) },
      });
      if (moved.count !== 1) throw new ApiError(409, 'already_done');

      await tx.wirdLog.create({ data: { planId: plan.id, unitIndex: index, source, doneOn: today } });

      if (unit.lastOfSurah && plan.template.gateMode !== 'PAUSED') {
        await tx.surahGate.createMany({
          data: [{ studentId, surah: unit.surah, openedOn: today, testDueOn: plusDays(today, gateSettings.examDelayDays) }],
          skipDuplicates: true,
        });
        // A tadabbur lesson on this surah she attended before reaching it counts as soon as the gate opens.
        const attended = await tx.tadabburLessonAttendance.findFirst({
          where: { studentId, lesson: { surah: unit.surah }, OR: [{ joinedAt: { not: null } }, { declaredAt: { not: null } }] },
          orderBy: { confirmedAt: { sort: 'asc', nulls: 'last' } },
          select: { joinedAt: true, declaredAt: true, confirmedAt: true },
        });
        if (attended) {
          await tx.surahGate.updateMany({
            where: { studentId, surah: unit.surah, status: 'PENDING', lessonAttendedAt: null },
            data: { lessonAttendedAt: attended.joinedAt ?? attended.declaredAt, lessonConfirmedAt: attended.joinedAt ?? attended.confirmedAt },
          });
        }
      }
    });

    if (unit.lastOfSurah && plan.template.gateMode !== 'PAUSED') await this.settleGates([studentId]);
    const waiting = unit.lastOfSurah && plan.template.gateMode !== 'PAUSED' && (await this.awaitsExam(studentId, unit.surah));
    if (waiting) {
      await this.notifications.notifyTeacherOf(studentId, {
        type: 'GENERAL',
        title: 'بوابة بانتظار الاعتماد',
        body: `{{أتمّ طالب|أتمّت طالبة}} سورة ${findSurah(unit.surah)?.name ?? unit.surah}.`,
        dedupeKey: `gate-ready:${studentId}:${unit.surah}`,
      });
    }
    await this.stageExams.onProgress(studentId, units, index, index + 1, plan.template.stageExamMode);
    await this.awardEarnedBadges(studentId);
    // Her own portion makes her present for the day it finishes, or for the day before while that one still runs.
    if (source === 'STUDENT') await this.presentForWork(studentId, 'WIRD');
  }

  /**
   * Attendance is automatic in every circle: finishing the day's wird (every portion owed), or the day's review or
   * consolidation (`DAY`), makes her present, and her teacher needn't mark it. A circle's day runs past midnight until
   * its `attendanceEndsAt`, or the end of the program's own day if later, so a wird finished before then still makes her present for the day before.
   * The teacher's sheet can still mark lateness or an excuse, which this doesn't overwrite.
   */
  async presentForWork(studentId: string, kind: 'WIRD' | 'DAY'): Promise<void> {
    const membership = await this.prisma.circleMembership.findFirst({
      where: { studentId, leftAt: null, circle: { archivedAt: null } },
      select: { circleId: true, circle: { select: { teacherId: true, attendanceEndsAt: true } } },
    });
    if (!membership) return;
    const now = new Date();
    const today = programDate(now);
    // The circle's day still running: yesterday from the new wird until its end, today otherwise.
    const day = circleAttendanceDay(membership.circle.attendanceEndsAt, now);
    const days: Date[] = [];
    if (kind === 'DAY') {
      // The review or consolidation she just recorded: for the circle's day, and for today's calendar day it is kept on.
      days.push(day);
      if (day.getTime() !== today.getTime()) days.push(today);
    } else {
      const plan = await this.prisma.studentPlan.findUnique({ where: { studentId }, select: { id: true, completedUnits: true } });
      if (!plan) return;
      // After midnight, yesterday's portions done before the circle's day ends make her present for yesterday.
      if (day.getTime() !== today.getTime()) {
        const dueBy = await this.dueUnitsOn(plan.id, day);
        if (dueBy !== null && plan.completedUnits >= dueBy) days.push(day);
      }
      // Today's own wird finished. After midnight, only when today has a portion of its own that she did too.
      if ((await this.ownWirdToday(plan.id)) !== null) {
        const ownPortion = day.getTime() === today.getTime() || ((await this.dueUnitsOn(plan.id, today)) ?? 0) > ((await this.dueUnitsOn(plan.id, day)) ?? 0);
        if (ownPortion) days.push(today);
      }
    }

    const student = await this.prisma.user.findUnique({ where: { id: studentId }, select: { fullName: true } });
    for (const attendanceOn of days) {
      const changed = await presentFromWork(this.prisma, {
        studentId,
        teacherId: membership.circle.teacherId,
        circleId: membership.circleId,
        day: attendanceOn,
        title: WIRD_DONE_TITLE,
      });
      if (!changed) continue;
      await this.notifications.checkAbsence(studentId);
      // The teacher follows attendance from her notifications: who finished the day's wird is present.
      await this.notifications.notifyTeacherOf(studentId, {
        type: 'GENERAL',
        title: `${student?.fullName ?? ''} {{حاضر|حاضرة}}`,
        body: '{{أتمّ|أتمّت}} ورد اليوم {{فسُجّل حاضرًا|فسُجّلت حاضرة}}.',
        dedupeKey: `attendance-present:${studentId}:${attendanceOn.toISOString().slice(0, 10)}`,
      });
    }
  }

  /** How many of the plan's portions are due by the end of `day`, its own included. Null without a plan to go by. */
  private async dueUnitsOn(planId: string, day: Date): Promise<number | null> {
    const plan = await this.prisma.studentPlan.findUnique({
      where: { id: planId },
      include: { template: { select: { dailyUnit: true, dailyAyahs: true, wirdDays: true, consolidationDays: true, consolidationEnd: true } } },
    });
    const resolved = plan && (await this.rulesAndHold(plan, plan.template, day));
    if (!plan || !resolved) return null;
    const gate = await this.prisma.surahGate.findFirst({ where: { studentId: plan.studentId, status: 'PENDING' }, select: { openedOn: true } });
    return dueUnitsToday(
      this.unitsOf(resolved.rules, plan),
      resolved.rules,
      { startOn: plan.startOn, completedUnits: plan.completedUnits, baseUnits: plan.baseUnits, baseConsolidation: plan.baseConsolidation, creditedDays: plan.creditedDays, gateOpenedOn: gate?.openedOn ?? null },
      day,
    );
  }

  /**
   * A teacher's recitation counts as the work when it covers what comes next. One that covers a later portion of the
   * surah counts too when those before it were mastered with a teacher in the last days: a plan set back to a portion
   * already heard would otherwise never move with what she recites after it.
   */
  async advanceFromEvaluation(studentId: string, surah: number, fromAyah: number, toAyah: number): Promise<void> {
    for (;;) {
      const plan = await this.prisma.studentPlan.findUnique({
        where: { studentId },
        include: { template: { select: { dailyUnit: true, dailyAyahs: true, wirdDays: true, consolidationDays: true } } },
      });
      const rules = plan && this.rulesOf(plan.template);
      if (!plan || !rules || plan.status !== 'ACTIVE') return;

      const units = this.unitsOf(rules, plan);
      const next = units[plan.completedUnits];
      if (next?.surah !== surah || next.toAyah > toAyah) return;
      if (next.fromAyah < fromAyah && !heardUpTo(units, plan.completedUnits, { surah, fromAyah, toAyah }, await this.masteredLately(studentId, surah))) return;

      try {
        await this.completeNextUnit(studentId, 'TEACHER');
      } catch (error) {
        // A gate or a simultaneous update just ends the advance. The recitation itself is already saved.
        if (error instanceof ApiError) return;
        throw error;
      }
    }
  }

  /** What she recited of the surah and mastered with a teacher over the last HEARD_DAYS days. */
  private async masteredLately(studentId: string, surah: number): Promise<HeardRange[]> {
    const rows = await this.prisma.evaluation.findMany({
      where: {
        studentId,
        surah,
        segmentStatus: 'MASTERED',
        fromAyah: { not: null },
        toAyah: { not: null },
        createdAt: { gte: new Date(Date.now() - HEARD_DAYS * DAY_MS) },
      },
      select: { fromAyah: true, toAyah: true },
    });
    return rows.map(({ fromAyah, toAyah }) => ({ surah, fromAyah: fromAyah!, toAyah: toAyah! }));
  }

  /** The gates' conditions, as the teacher and the student each need to see them. */
  async describeGates(gates: GateRow[]) {
    const settings = await this.settings.get('gate');
    const studentIds = [...new Set(gates.map((gate) => gate.studentId))];
    const surahs = [...new Set(gates.map((gate) => gate.surah))];
    const memberships = await this.prisma.circleMembership.findMany({
      where: { studentId: { in: studentIds }, leftAt: null },
      select: { studentId: true, circleId: true },
    });
    const circleOf = new Map(memberships.map((item) => [item.studentId, item.circleId]));
    const circleIds = [...new Set(memberships.map((item) => item.circleId))];
    const [plans, exceptions, tasks, completions, contents, reflections, students, lessons, waived] = await Promise.all([
      this.prisma.studentPlan.findMany({
        where: { studentId: { in: studentIds } },
        select: { studentId: true, template: { select: { gateMode: true } } },
      }),
      this.prisma.gateException.findMany({
        // Her own exceptions, and those of the circle she is in now.
        where: {
          AND: [
            { OR: [{ studentId: { in: studentIds } }, { circleId: { in: circleIds } }] },
            { OR: [{ expiresAt: null }, { expiresAt: { gt: new Date() } }] },
          ],
        },
        select: { studentId: true, circleId: true, type: true, expiresAt: true },
      }),
      this.prisma.tadabburTask.findMany({
        where: { surah: { in: surahs }, content: { published: true } },
        select: { id: true, surah: true },
      }),
      this.prisma.practicalCompletion.findMany({
        where: { studentId: { in: studentIds }, task: { surah: { in: surahs } } },
        select: { studentId: true, task: { select: { surah: true } } },
      }),
      this.prisma.surahTadabbur.findMany({
        where: { surah: { in: surahs }, published: true },
        select: { surah: true, journaling: true },
      }),
      this.prisma.tadabburReflection.findMany({
        where: { studentId: { in: studentIds }, surah: { in: surahs } },
        select: { studentId: true, surah: true },
      }),
      this.prisma.user.findMany({
        where: { id: { in: studentIds } },
        select: { id: true, trackTemplateId: true, section: true },
      }),
      this.prisma.tadabburLesson.findMany({
        where: { surah: { in: surahs }, status: { not: 'CANCELLED' } },
        select: { surah: true, trackTemplateId: true, section: true },
      }),
      this.prisma.circle.findMany({
        where: { id: { in: circleIds }, OR: [{ waiveGateApproval: true }, { requireExam: true }] },
        select: { id: true, waiveGateApproval: true, requireExam: true },
      }),
    ]);
    const waivedCircles = new Set(waived.filter((circle) => circle.waiveGateApproval).map((circle) => circle.id));
    const examCircles = new Set(waived.filter((circle) => circle.requireExam).map((circle) => circle.id));
    const studentOf = new Map(students.map((item) => [item.id, item]));

    return gates.map((gate) =>
      this.describeGate(gate, {
        settings,
        mode: plans.find((plan) => plan.studentId === gate.studentId)?.template.gateMode ?? 'ACTIVE',
        exceptions: exceptions.filter(
          (item) => item.studentId === gate.studentId || (item.circleId !== null && item.circleId === circleOf.get(gate.studentId)),
        ),
        tasksTotal: tasks.filter((task) => task.surah === gate.surah).length,
        tasksDone: completions.filter((item) => item.studentId === gate.studentId && item.task.surah === gate.surah).length,
        content: contents.find((item) => item.surah === gate.surah) ?? null,
        reflected: reflections.some((item) => item.studentId === gate.studentId && item.surah === gate.surah),
        hasLesson: lessons.some(
          (lesson) =>
            lesson.surah === gate.surah &&
            lesson.trackTemplateId === studentOf.get(gate.studentId)?.trackTemplateId &&
            lesson.section === studentOf.get(gate.studentId)?.section,
        ),
        approvalWaived: waivedCircles.has(circleOf.get(gate.studentId) ?? ''),
        examByTeacher: examCircles.has(circleOf.get(gate.studentId) ?? ''),
      }),
    );
  }

  /** Whether her gate on the surah is still open and waits on her teacher's exam. */
  private async awaitsExam(studentId: string, surah: number): Promise<boolean> {
    const gate = await this.prisma.surahGate.findUnique({ where: { studentId_surah: { studentId, surah } } });
    if (gate?.status !== 'PENDING') return false;
    const [described] = await this.describeGates([gate]);
    return described.exam.required;
  }

  /** Of a teacher's open gates, those that wait on her: an exam to score, or a lesson to confirm. */
  async teacherGates<T extends GateRow>(gates: T[]) {
    const described = await this.describeGates(gates);
    return gates.flatMap((gate, index) => (described[index].needsTeacher ? [{ row: gate, described: described[index] }] : []));
  }

  /** Passing opens the next surah. Waiting days are credited, so the wait doesn't count as falling behind. */
  async approveGate(actor: StaffActor, gate: GateRow, score: number | null): Promise<void> {
    const [described] = await this.describeGates([gate]);
    if (!described.conditionsMet) throw new ApiError(409, 'gate_conditions_unmet');
    if (described.lesson.required && !described.lesson.confirmedAt) throw new ApiError(409, 'lesson_not_confirmed');

    if (described.exam.required) {
      if (!described.exam.due) throw new ApiError(409, 'exam_not_due');
      if (score === null) throw new ApiError(400, 'score_required');
      if (score > described.exam.maxScore) throw new ApiError(400, 'score_above_total');
      if (score < described.exam.passScore) throw new ApiError(409, 'score_below_pass');
    }
    await this.closeGate(gate, 'PASSED', actor, score, described.exam.maxScore);
    await this.awardEarnedBadges(gate.studentId);
    await this.audit.record(actor, 'gate.approve', { type: 'student', id: gate.studentId }, { surah: gate.surah, score });
  }

  /** The student repeats the wrap and the test. The gate stays open with a new test date. */
  async returnGate(actor: StaffActor, gate: GateRow, note: string | null): Promise<void> {
    const { examDelayDays } = await this.settings.get('gate');
    const { count } = await this.prisma.surahGate.updateMany({
      where: { id: gate.id, status: 'PENDING' },
      data: { wrapCount: 0, returnNote: note, testDueOn: plusDays(programDate(), examDelayDays) },
    });
    if (count !== 1) throw new ApiError(409, 'invalid_gate_state');
    await this.audit.record(actor, 'gate.return', { type: 'student', id: gate.studentId }, { surah: gate.surah });
  }

  /** Moves a student past their current surah after an approved request, marking its units as skipped. */
  async skipCurrentSurah(actor: StaffActor, studentId: string, surah: number): Promise<void> {
    const plan = await this.prisma.studentPlan.findUnique({
      where: { studentId },
      include: { template: { select: { dailyUnit: true, dailyAyahs: true, wirdDays: true, consolidationDays: true, stageExamMode: true } } },
    });
    const rules = plan && this.rulesOf(plan.template);
    if (!plan || !rules) throw new ApiError(404, 'no_plan');

    const units = this.unitsOf(rules, plan);
    const remaining = units.slice(plan.completedUnits).filter((unit) => unit.surah === surah);
    const today = programDate();

    if (remaining.length > 0) {
      if (units[plan.completedUnits].surah !== surah) throw new ApiError(409, 'not_current_surah');
      const end = remaining.at(-1)!.index + 1;
      await this.prisma.$transaction(async (tx) => {
        const moved = await tx.studentPlan.updateMany({
          where: { id: plan.id, completedUnits: plan.completedUnits },
          data: { completedUnits: end, ...(end === units.length ? { status: 'COMPLETED', completedAt: new Date() } : {}) },
        });
        if (moved.count !== 1) throw new ApiError(409, 'already_done');
        await tx.wirdLog.createMany({
          data: remaining.map((unit) => ({ planId: plan.id, unitIndex: unit.index, source: 'SKIP' as const, doneOn: today })),
        });
        await tx.surahGate.upsert({
          where: { studentId_surah: { studentId, surah } },
          create: { studentId, surah, status: 'SKIPPED', openedOn: today, testDueOn: today, decidedById: actor.id, decidedAt: new Date() },
          update: { status: 'SKIPPED', decidedById: actor.id, decidedAt: new Date() },
        });
      });
      // A skipped surah still finishes its seventh, which is tested like any other.
      await this.stageExams.onProgress(studentId, units, plan.completedUnits, end, plan.template.stageExamMode);
      return;
    }

    // The surah is finished and waiting at its gate.
    const gate = await this.prisma.surahGate.findUnique({ where: { studentId_surah: { studentId, surah } } });
    if (gate?.status !== 'PENDING') throw new ApiError(409, 'not_current_surah');
    await this.closeGate(gate, 'SKIPPED', actor, null);
  }

  /** The surahs a teacher can send the student back to: those begun before where the student is now. */
  async rewindableSurahs(studentId: string): Promise<number[]> {
    const plan = await this.prisma.studentPlan.findUnique({
      where: { studentId },
      include: { template: { select: { dailyUnit: true, dailyAyahs: true, wirdDays: true, consolidationDays: true } } },
    });
    const rules = plan && this.rulesOf(plan.template);
    if (!plan || !rules) return [];
    return [...new Set(this.unitsOf(rules, plan).slice(0, plan.completedUnits).map(({ surah }) => surah))];
  }

  /**
   * Sends the student back to the start of a surah already memorized, to memorize it and what follows again.
   * The work from there on is undone, with its gates. The days it took are credited, so going back is the
   * teacher's decision and doesn't show as the student falling behind.
   */
  async rewindToSurah(actor: StaffActor, studentId: string, surah: number): Promise<void> {
    const plan = await this.prisma.studentPlan.findUnique({
      where: { studentId },
      include: { template: { select: { dailyUnit: true, dailyAyahs: true, wirdDays: true, consolidationDays: true } } },
    });
    const rules = plan && this.rulesOf(plan.template);
    if (!plan || !rules) throw new ApiError(404, 'no_plan');

    const units = this.unitsOf(rules, plan);
    const from = units.findIndex((unit) => unit.surah === surah);
    if (from === -1 || from >= plan.completedUnits) throw new ApiError(409, 'not_before_current');

    const undone = units.slice(from, plan.completedUnits);
    const surahs = [...new Set(undone.map((unit) => unit.surah))];
    // Going back before a set starting point moves the starting point with it, which takes the clock back by
    // itself. Only the units done since then need credited days.
    const baseUnits = Math.min(plan.baseUnits, from);
    const onClock = plan.completedUnits - Math.max(from, plan.baseUnits);
    // Each unit is a wird day, and the week has only its wird days, so this many calendar days cover them.
    const credit = Math.ceil((Math.max(0, onClock) * 7) / Math.max(1, rules.wirdDays.length));

    await this.prisma.$transaction(async (tx) => {
      const moved = await tx.studentPlan.updateMany({
        where: { id: plan.id, completedUnits: plan.completedUnits },
        data: { completedUnits: from, baseUnits, status: 'ACTIVE', completedAt: null, creditedDays: { increment: credit } },
      });
      if (moved.count !== 1) throw new ApiError(409, 'already_done');
      await tx.wirdLog.deleteMany({ where: { planId: plan.id, unitIndex: { gte: from } } });
      await tx.wirdProgress.deleteMany({ where: { planId: plan.id, unitIndex: { gte: from } } });
      await tx.surahGate.deleteMany({ where: { studentId, surah: { in: surahs } } });
    });
    await this.audit.record(actor, 'plan.rewind', { type: 'student', id: studentId }, { surah, units: undone.length });
  }

  /** The surahs of the student's plan in order, with their ayahs, and where the student is now. Null without a plan. */
  async positionOptions(studentId: string) {
    const plan = await this.prisma.studentPlan.findUnique({
      where: { studentId },
      include: { template: { select: { dailyUnit: true, dailyAyahs: true, wirdDays: true, consolidationDays: true } } },
    });
    const rules = plan && this.rulesOf(plan.template);
    if (!plan || !rules) return null;

    const units = this.unitsOf(rules, plan);
    const surahs: { surah: number; name: string; fromAyah: number; toAyah: number; portions: { fromAyah: number; toAyah: number }[] }[] = [];
    for (const unit of units) {
      const last = surahs.at(-1);
      const portion = { fromAyah: unit.fromAyah, toAyah: unit.toAyah };
      if (last?.surah === unit.surah) {
        last.toAyah = unit.toAyah;
        last.portions.push(portion);
      } else surahs.push({ surah: unit.surah, name: findSurah(unit.surah)?.name ?? String(unit.surah), ...portion, portions: [portion] });
    }
    const next = units[plan.completedUnits] as PlanUnit | undefined;
    return {
      dailyUnit: dailyUnitLabel(rules.dailyUnit, rules.dailyAyahs),
      surahs,
      /** Her wird can be set to a surah's consolidation, where her track or circle has such days. */
      consolidation: (await consolidationDaysFor(this.prisma, studentId, rules.consolidationDays)) > 0,
      current: next ? { surah: next.surah, ayah: next.fromAyah } : null,
      completed: plan.status === 'COMPLETED',
    };
  }

  /**
   * Sets where the student is in the plan, such as a student who memorized before using the app. Everything
   * before the portion that holds the ayah counts as done, without gates or stage exams, and the plan goes on
   * from that portion at the track's own daily amount. The schedule starts from today, so the student is
   * neither late nor ahead. Work recorded from there on is undone, with its gates.
   */
  async setPosition(actor: StaffActor, studentId: string, surah: number, ayah: number): Promise<{ surah: number; ayah: number }> {
    const plan = await this.prisma.studentPlan.findUnique({
      where: { studentId },
      include: { template: { select: { dailyUnit: true, dailyAyahs: true, wirdDays: true, consolidationDays: true } } },
    });
    const rules = plan && this.rulesOf(plan.template);
    if (!plan || !rules) throw new ApiError(404, 'no_plan');

    const units = this.unitsOf(rules, plan);
    const index = units.findIndex((unit) => unit.surah === surah && ayah >= unit.fromAyah && ayah <= unit.toAyah);
    if (index === -1) throw new ApiError(400, 'position_outside_plan');
    await this.moveTo(plan, units, index);
    await this.audit.record(
      actor,
      'plan.set_position',
      { type: 'student', id: studentId },
      { surah, ayah, from: plan.completedUnits, to: index },
    );
    return { surah, ayah: units[index].fromAyah };
  }

  /**
   * Puts the plan at `index`: everything before it counts as done, and the schedule starts from today, so the
   * student is neither late nor ahead. Work recorded from there on is undone, with its gates. `extra` is written
   * with the move, and `where` narrows when the move may happen; both are checked in the same update.
   */
  private async moveTo(
    plan: { id: string; studentId: string; completedUnits: number },
    units: PlanUnit[],
    index: number,
    where: Prisma.StudentPlanWhereInput = {},
    extra: Prisma.StudentPlanUpdateManyMutationInput = {},
    from: Date = programDate(),
  ): Promise<void> {
    // Gates of the surahs still to memorize go, and so does any gate still waiting before them.
    const ahead = [...new Set(units.slice(index).map((unit) => unit.surah))];
    const student = await this.prisma.user.findUnique({ where: { id: plan.studentId }, select: START_DATES });
    // A plan set to begin later still begins then. Otherwise the clock starts on `from`, today unless told otherwise.
    const startOn = laterOf(from, student ? startDateOf(student) : null);
    await this.prisma.$transaction(async (tx) => {
      const moved = await tx.studentPlan.updateMany({
        where: { ...where, id: plan.id, completedUnits: plan.completedUnits },
        data: {
          completedUnits: index,
          baseUnits: index,
          baseConsolidation: false,
          startOn,
          ...extra,
          creditedDays: 0,
          status: 'ACTIVE',
          completedAt: null,
        },
      });
      if (moved.count !== 1) throw new ApiError(409, 'already_done');
      await tx.wirdLog.deleteMany({ where: { planId: plan.id, unitIndex: { gte: index } } });
      // Steps already ticked stay only if the student stays on the same portion.
      if (index !== plan.completedUnits) await tx.wirdProgress.deleteMany({ where: { planId: plan.id, unitIndex: { gte: index } } });
      await tx.surahGate.deleteMany({ where: { studentId: plan.studentId, OR: [{ status: 'PENDING' }, { surah: { in: ahead } }] } });
    });
  }

  /**
   * The student's own choice of where her wird begins, for one who memorized before the program or who began from
   * the wrong place. She may change it as often as she needs. A finished track is left to the administration.
   */
  async ownPositionOptions(studentId: string) {
    const plan = await this.prisma.studentPlan.findUnique({
      where: { studentId },
      select: { status: true, selfPositionedAt: true },
    });
    const options = await this.positionOptions(studentId);
    if (!plan || !options) return null;
    // A finished track has its certificate, so moving it is for the administration.
    const reason = plan.status === 'COMPLETED' ? 'started' : null;
    return { ...options, allowed: reason === null, reason, setAt: plan.selfPositionedAt };
  }

  /** Where her wird would begin after memorizing up to `toAyah` of `surah`, before she confirms it. */
  async previewOwnPosition(studentId: string, surah: number, toAyah: number) {
    const { units, index } = await this.ownResume(studentId, surah, toAyah);
    const next = units[index];
    return {
      surah: next.surah,
      surahName: findSurah(next.surah)?.name ?? String(next.surah),
      fromAyah: next.fromAyah,
      toAyah: next.toAyah,
      page: next.page,
      /** Some of what she memorized falls in this portion, which starts before the next ayah, so she goes over it again. */
      overlaps: next.surah === surah && next.fromAyah <= toAyah,
    };
  }

  /**
   * Sets where her wird begins: she memorized `fromAyah` to `toAyah` of `surah`, and goes on after it. With
   * `startsOn` 'today' the portion after it is today's wird; with 'tomorrow' today is free and it is tomorrow's.
   */
  async setOwnPosition(studentId: string, { surah, fromAyah, toAyah, startsOn }: PositionRange) {
    const index = await this.resumeAfterRange(studentId, { surah, fromAyah, toAyah, startsOn }, { selfPositionedAt: new Date() });
    await this.prisma.auditLog.create({
      data: {
        actorId: studentId,
        actorRole: 'STUDENT',
        action: 'plan.self_position',
        targetType: 'student',
        targetId: studentId,
        metadata: { surah, fromAyah, toAyah, to: index, startsOn },
      },
    });
    return this.previewOwnPosition(studentId, surah, toAyah);
  }

  /** The same change made for the student by her teacher, under the teacher's name. Whose student she is is checked by the caller. */
  async setPositionByTeacher(teacher: StaffActor, studentId: string, { surah, fromAyah, toAyah, startsOn }: PositionRange) {
    const index = await this.resumeAfterRange(studentId, { surah, fromAyah, toAyah, startsOn });
    await this.audit.record(
      teacher,
      'plan.teacher_position',
      { type: 'student', id: studentId },
      { surah, fromAyah, toAyah, to: index, startsOn },
    );
    return this.previewOwnPosition(studentId, surah, toAyah);
  }

  /** Sets the student's wird to the one she chose, today's or tomorrow's. */
  async setOwnWird(studentId: string, wird: WirdPosition) {
    const { index, ...set } = await this.moveToWird(studentId, wird, { selfPositionedAt: new Date() });
    await this.prisma.auditLog.create({
      data: { actorId: studentId, actorRole: 'STUDENT', action: 'plan.self_position', targetType: 'student', targetId: studentId, metadata: { ...wird, toAyah: set.toAyah, to: index } },
    });
    return set;
  }

  /** The same, by her teacher. Whose student she is is checked by the caller. */
  async setWirdByTeacher(teacher: StaffActor, studentId: string, wird: WirdPosition) {
    const { index, ...set } = await this.moveToWird(studentId, wird);
    await this.audit.record(teacher, 'plan.teacher_position', { type: 'student', id: studentId }, { ...wird, toAyah: set.toAyah, to: index });
    return set;
  }

  /**
   * Puts the plan at the portion chosen, or at the consolidation of the surah chosen, with the next surah after it.
   * Everything before it counts as memorized.
   */
  private async moveToWird(studentId: string, wird: WirdPosition, extra: Prisma.StudentPlanUpdateManyMutationInput = {}) {
    const plan = await this.prisma.studentPlan.findUnique({
      where: { studentId },
      include: { template: { select: { dailyUnit: true, dailyAyahs: true, wirdDays: true, consolidationDays: true } } },
    });
    const rules = plan && this.rulesOf(plan.template);
    if (!plan || !rules) throw new ApiError(404, 'no_plan');
    if (plan.status === 'COMPLETED') throw new ApiError(409, 'plan_started');

    const units = this.unitsOf(rules, plan);
    const consolidates = wird.kind === 'CONSOLIDATION';
    if (consolidates && (await consolidationDaysFor(this.prisma, studentId, rules.consolidationDays)) <= 0) throw new ApiError(400, 'position_outside_plan');
    const at = units.findIndex((unit) => unit.surah === wird.surah && (consolidates ? unit.lastOfSurah : unit.fromAyah === wird.fromAyah));
    if (at === -1) throw new ApiError(400, 'position_outside_plan');
    const index = consolidates ? at + 1 : at;
    // After the last surah there is nothing to go on to: finishing the track is for the administration.
    if (index >= units.length) throw new ApiError(409, 'position_completes_plan');

    const today = programDate();
    const from = wird.startsOn === 'tomorrow' ? plusDays(today, 1) : today;
    await this.moveTo(plan, units, index, { status: { not: 'COMPLETED' } }, { ...extra, baseConsolidation: consolidates }, from);
    const { surah, fromAyah, toAyah } = units[at];
    return {
      index,
      kind: wird.kind,
      surah,
      surahName: findSurah(surah)?.name ?? String(surah),
      fromAyah: consolidates ? units.find((unit) => unit.surah === surah)!.fromAyah : fromAyah,
      toAyah,
    };
  }

  /** Moves the plan to the portion after the memorized range, and returns that portion's index. */
  private async resumeAfterRange(
    studentId: string,
    { surah, fromAyah, toAyah, startsOn }: PositionRange,
    extra: Prisma.StudentPlanUpdateManyMutationInput = {},
  ): Promise<number> {
    if (fromAyah > toAyah) throw new ApiError(400, 'invalid_range');
    const options = await this.ownPositionOptions(studentId);
    if (!options) throw new ApiError(404, 'no_plan');
    if (!options.allowed) throw new ApiError(409, 'plan_started');
    const range = options.surahs.find((item) => item.surah === surah);
    if (!range || fromAyah < range.fromAyah || toAyah > range.toAyah) throw new ApiError(400, 'position_outside_plan');

    const { plan, units, index } = await this.ownResume(studentId, surah, toAyah);
    // Work she recorded from the new place on is undone. A finished plan is checked again in the update itself.
    const today = programDate();
    const from = startsOn === 'tomorrow' ? plusDays(today, 1) : today;
    await this.moveTo(plan, units, index, { status: { not: 'COMPLETED' } }, extra, from);
    return index;
  }

  private async ownResume(studentId: string, surah: number, toAyah: number) {
    const plan = await this.prisma.studentPlan.findUnique({
      where: { studentId },
      include: { template: { select: { dailyUnit: true, dailyAyahs: true, wirdDays: true, consolidationDays: true } } },
    });
    const rules = plan && this.rulesOf(plan.template);
    if (!plan || !rules) throw new ApiError(404, 'no_plan');
    const units = this.unitsOf(rules, plan);
    const index = resumeIndexAfter(units, surah, toAyah);
    if (index === -1) throw new ApiError(400, 'position_outside_plan');
    // Memorizing the whole track already is for the administration to record, with its certificate.
    if (index >= units.length) throw new ApiError(409, 'position_completes_plan');
    return { plan, units, index };
  }

  /**
   * Passes the students' waiting gates that need no approval, where their conditions are met, and tells each student.
   * Called wherever a condition may have been met, and when a student's gate is read, so nothing waits on a teacher.
   */
  async settleGates(studentIds: string[]): Promise<void> {
    if (studentIds.length === 0) return;
    const gates = await this.prisma.surahGate.findMany({ where: { studentId: { in: studentIds }, status: 'PENDING' } });
    if (gates.length === 0) return;
    const described = await this.describeGates(gates);
    for (const [index, gate] of gates.entries()) {
      const item = described[index];
      if (item.exam.required || !item.conditionsMet) continue;
      try {
        await this.closeGate(gate, 'PASSED', null, null);
      } catch (error) {
        // Passed meanwhile by another request.
        if (error instanceof ApiError) continue;
        throw error;
      }
      await this.awardEarnedBadges(gate.studentId);
      await this.notifications.send([gate.studentId], {
        type: 'GENERAL',
        title: 'فُتحت السورة التالية',
        body: `{{أتممت|أتممتِ}} شروط سورة ${item.surahName ?? gate.surah}، {{فابدأ|فابدئي}} السورة التالية.`,
        dedupeKey: `gate-passed:${gate.id}`,
      });
    }
  }

  private async closeGate(gate: GateRow, status: 'PASSED' | 'SKIPPED', actor: StaffActor | null, score: number | null, maxScore?: number): Promise<void> {
    const today = programDate();
    const waited = Math.max(0, Math.round((today.getTime() - gate.openedOn.getTime()) / DAY_MS));
    await this.prisma.$transaction(async (tx) => {
      const { count } = await tx.surahGate.updateMany({
        where: { id: gate.id, status: 'PENDING' },
        data: { status, score, maxScore: score === null ? null : maxScore, decidedById: actor?.id ?? null, decidedAt: new Date() },
      });
      if (count !== 1) throw new ApiError(409, 'invalid_gate_state');
      await tx.studentPlan.updateMany({ where: { studentId: gate.studentId }, data: { creditedDays: { increment: waited } } });
    });
  }

  /**
   * A new daily amount applies to everyone on the track. Each plan keeps exactly what was memorized, recounted
   * in the new units. Steps in progress belong to a unit, so they start over.
   */
  async changeDailyUnit(templateId: string, from: DailyAmount, to: DailyAmount, tx: Prisma.TransactionClient): Promise<void> {
    const plans = await tx.studentPlan.findMany({
      where: { templateId },
      select: {
        id: true,
        completedUnits: true,
        baseUnits: true,
        completedAt: true,
        surahOrder: true,
        pageRange: true,
        logs: { orderBy: { createdAt: 'asc' }, select: { unitIndex: true, source: true, doneOn: true, createdAt: true } },
      },
    });
    for (const plan of plans) {
      const before = this.unitsOf(from, plan);
      const after = this.unitsOf(to, plan);
      const logs = new Map<number, (typeof plan.logs)[number]>();
      for (const log of plan.logs) {
        const unitIndex = convertCompletedUnits(before, after, log.unitIndex + 1) - 1;
        if (unitIndex >= 0) logs.set(unitIndex, log);
      }
      const completedUnits = convertCompletedUnits(before, after, plan.completedUnits);

      await tx.wirdProgress.deleteMany({ where: { planId: plan.id } });
      await tx.wirdLog.deleteMany({ where: { planId: plan.id } });
      await tx.wirdLog.createMany({
        data: [...logs].map(([unitIndex, log]) => ({ ...log, planId: plan.id, unitIndex })),
      });
      const completed = completedUnits >= after.length;
      await tx.studentPlan.update({
        where: { id: plan.id },
        data: {
          completedUnits,
          baseUnits: Math.min(convertCompletedUnits(before, after, plan.baseUnits), completedUnits),
          status: completed ? 'COMPLETED' : 'ACTIVE',
          completedAt: completed ? (plan.completedAt ?? new Date()) : null,
        },
      });
    }
  }

  /** What automatic badges count for this student. */
  async badgeMetrics(studentId: string): Promise<BadgeMetrics> {
    const [plan, surahsPassed] = await Promise.all([
      this.prisma.studentPlan.findUnique({
        where: { studentId },
        include: { template: { select: { dailyUnit: true, dailyAyahs: true, wirdDays: true, consolidationDays: true } } },
      }),
      this.prisma.surahGate.count({ where: { studentId, status: 'PASSED' } }),
    ]);
    const rules = plan && this.rulesOf(plan.template);
    if (!plan || !rules) return { ...EMPTY_METRICS, surahsPassed };

    const units = this.unitsOf(rules, plan);
    const logs = await this.prisma.wirdLog.findMany({
      where: { planId: plan.id, source: { not: 'SKIP' } },
      select: { unitIndex: true, doneOn: true },
    });
    return {
      surahsPassed,
      pages: logs.reduce((sum, { unitIndex }) => sum + (units[unitIndex]?.pages ?? 0), 0),
      wirdDays: new Set(logs.map(({ doneOn }) => doneOn.toISOString().slice(0, 10))).size,
      trackProgress: units.length > 0 ? Math.round((plan.completedUnits / units.length) * 100) : 0,
      trackCompleted: plan.status === 'COMPLETED',
    };
  }

  /** Gives the student every active automatic badge she has now reached, and tells her about each. */
  async awardEarnedBadges(studentId: string): Promise<void> {
    const candidates = await this.prisma.badge.findMany({
      where: { active: true, trigger: { not: 'MANUAL' }, audience: { in: ['STUDENTS', 'EVERYONE'] }, awards: { none: { studentId } } },
      select: { id: true, label: true, trigger: true, threshold: true },
    });
    if (candidates.length === 0) return;

    const metrics = await this.badgeMetrics(studentId);
    for (const badge of candidates) {
      if (!badgeReached(badge.trigger, badge.threshold, metrics)) continue;
      const { count } = await this.prisma.studentBadge.createMany({ data: [{ studentId, badgeId: badge.id }], skipDuplicates: true });
      if (count === 1) {
        await this.notifications.send([studentId], { type: 'BADGES', title: 'شارة جديدة', body: badge.label, dedupeKey: `badge:${badge.id}` });
      }
    }
  }

  private describeGate(gate: GateRow, context: GateContext) {
    const active = (type: string) => context.exceptions.some((item) => item.type === type);
    const mode = active('RELAXED_GATE') && context.mode === 'ACTIVE' ? 'RELAXED' : context.mode;
    const full = mode === 'ACTIVE';
    const relaxed = mode === 'RELAXED';

    const tafsirRequired = (full || relaxed) && context.settings.tafsir && !active('SKIP_TAFSIR');
    const practicalRequired = (full || relaxed) && context.tasksTotal > 0;
    // Only for whoever has a lesson on the surah, and then it can't be passed over: it counts once confirmed, by
    // entering the live room or by the lesson's staff or her teacher for a lesson on an outside link.
    const lessonRequired = (full || relaxed) && context.hasLesson;
    // Writing what they took from the surah is the heart of the gate, so it stands even before a lesson is published.
    const reflectionRequired = (full || relaxed) && (context.content?.journaling ?? true);
    const wrapRequired = full && context.settings.wrap && !active('SKIP_WRAP');
    // A teacher-led gate is decided by the teacher's score, with no waiting period. Otherwise the exam is set for every
    // circle (the gate settings), for the circles the administration chose (REQUIRE_EXAM), or by the circle's teacher,
    // and SKIP_EXAM lifts it. The teacher's waiver lifts it whatever the administration set.
    const examRequired =
      (mode === 'TEACHER' || (full && (context.settings.exam || active('REQUIRE_EXAM') || context.examByTeacher))) &&
      !active('SKIP_EXAM') &&
      !context.approvalWaived;
    // With approval waived, her own «حضرت الدرس» is enough.
    const lessonConfirmedAt = gate.lessonConfirmedAt ?? (context.approvalWaived ? gate.lessonAttendedAt : null);

    const today = programDate();
    // With both hers and her circle's, the later date holds.
    const postponedTo =
      context.exceptions
        .filter((item) => item.type === 'POSTPONE_EXAM' && item.expiresAt)
        .map((item) => item.expiresAt!)
        .sort((a, b) => b.getTime() - a.getTime())[0] ?? null;
    const dueOn = mode === 'TEACHER' ? gate.openedOn : postponedTo && postponedTo > gate.testDueOn ? postponedTo : gate.testDueOn;

    const conditionsMet =
      (!tafsirRequired || gate.tafsirDoneAt !== null) &&
      (!lessonRequired || lessonConfirmedAt !== null) &&
      (!reflectionRequired || context.reflected) &&
      (!practicalRequired || context.tasksDone >= context.tasksTotal) &&
      (!wrapRequired || gate.wrapCount >= context.settings.wrapCount);

    return {
      id: gate.id,
      studentId: gate.studentId,
      surah: gate.surah,
      surahName: findSurah(gate.surah)?.name ?? null,
      status: gate.status,
      openedOn: gate.openedOn,
      returnNote: gate.returnNote,
      score: gate.score === null ? null : Number(gate.score),
      /** What the score was out of. Null without one. */
      maxScore: gate.maxScore === null ? null : Number(gate.maxScore),
      mode,
      tafsir: { required: tafsirRequired, doneAt: gate.tafsirDoneAt },
      lesson: { required: lessonRequired, doneAt: gate.lessonAttendedAt, confirmedAt: lessonConfirmedAt },
      reflection: { required: reflectionRequired, done: context.reflected },
      practical: { required: practicalRequired, done: context.tasksDone, total: context.tasksTotal },
      wrap: { required: wrapRequired, count: gate.wrapCount, needed: context.settings.wrapCount },
      exam: { required: examRequired, dueOn, due: dueOn <= today, maxScore: context.settings.maxScore, passScore: context.settings.passScore },
      conditionsMet,
      /** Whether the teacher scores it. Without an exam, it passes by itself once its conditions are met. */
      approval: examRequired,
      /** The teacher has something to do: score the exam, or confirm a lesson the student said she attended. */
      needsTeacher: examRequired || (lessonRequired && gate.lessonAttendedAt !== null && lessonConfirmedAt === null),
      /** The teacher can enter the score and approve now. */
      readyForDecision: conditionsMet && (!examRequired || dueOn <= today),
    };
  }

  /** The track's rules, with her circle's own consolidation days in place of the track's when it sets them. */
  private rulesOf(
    template: { dailyUnit: DailyUnit | null; dailyAyahs: number | null; wirdDays: number[]; consolidationDays: number },
    circleConsolidation?: number,
    pauses: PauseRange[] = [],
  ): PlanRules | null {
    return template.dailyUnit
      ? { dailyUnit: template.dailyUnit, dailyAyahs: template.dailyAyahs, wirdDays: template.wirdDays, consolidationDays: circleConsolidation ?? template.consolidationDays, pauses }
      : null;
  }

  /** A student's rules, her circle's consolidation days and the pauses on her plan included. */
  private async studentRulesOf(
    studentId: string,
    template: { dailyUnit: DailyUnit | null; dailyAyahs: number | null; wirdDays: number[]; consolidationDays: number },
  ): Promise<PlanRules | null> {
    if (!template.dailyUnit) return null;
    const [days, pauses] = await Promise.all([
      consolidationDaysFor(this.prisma, studentId, template.consolidationDays),
      pausesFor(this.prisma, [studentId]),
    ]);
    return this.rulesOf(template, days, pauses.get(studentId));
  }

  /** Whether the surah she finished last still holds the next one back today, by her track's and circle's rules. */
  async consolidationHold(
    plan: HeldPlan & { surahOrder: number[]; pageRange: number[] },
    rules: PlanRules,
    end: ConsolidationEnd,
    today = programDate(),
  ) {
    return consolidationHoldFor(this.prisma, plan, this.unitsOf(rules, plan), rules, end, today);
  }

  /**
   * A student's rules and the consolidation holding her back today, for those outside this service that
   * lay out her days. Null without a memorization plan.
   */
  async rulesAndHold(
    plan: HeldPlan & { surahOrder: number[]; pageRange: number[] },
    template: { dailyUnit: DailyUnit | null; dailyAyahs: number | null; wirdDays: number[]; consolidationDays: number; consolidationEnd: ConsolidationEnd },
    today = programDate(),
  ): Promise<{ rules: PlanRules; hold: ConsolidationHold | null } | null> {
    const rules = await this.studentRulesOf(plan.studentId, template);
    if (!rules) return null;
    return { rules, hold: await this.consolidationHold(plan, rules, template.consolidationEnd, today) };
  }

  private unitsOf({ dailyUnit, dailyAyahs }: DailyAmount, { surahOrder, pageRange }: { surahOrder: number[]; pageRange: number[] }): PlanUnit[] {
    const key = `${dailyUnit}:${dailyAyahs ?? ''}:${surahOrder.join(',')}:${pageRange.join('-')}`;
    let units = this.unitCache.get(key);
    if (!units) {
      units = buildUnits(dailyUnit, surahOrder, pageRange, dailyAyahs);
      this.unitCache.set(key, units);
    }
    return units;
  }
}

export interface GateRow {
  id: string;
  studentId: string;
  surah: number;
  status: string;
  openedOn: Date;
  testDueOn: Date;
  tafsirDoneAt: Date | null;
  lessonAttendedAt: Date | null;
  lessonConfirmedAt: Date | null;
  wrapCount: number;
  score: { toString(): string } | null;
  maxScore: { toString(): string } | null;
  returnNote: string | null;
}
