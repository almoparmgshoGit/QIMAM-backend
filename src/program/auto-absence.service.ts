import { Injectable, Logger } from '@nestjs/common';
import { Cron } from '@nestjs/schedule';
import { circleDayBounds, circleLastClosedDay } from '../common/attendance-window.js';
import { PrismaService } from '../prisma/prisma.service.js';
import { NotificationsService } from './notifications.service.js';
import { effectiveRecitationMode, isWirdDate } from './plan-engine.js';
import { pausesFor } from './plan-pause.js';

const DAY_MS = 24 * 60 * 60 * 1000;
/** The last day already settled, as YYYY-MM-DD, so each day is settled once even if a mark is cleared later. */
const SETTLED_KEY = 'attendance.autoAbsentOn';
/** Each circle's day ends at its own time, so each keeps its own last day settled: { circleId: YYYY-MM-DD }. */
const SETTLED_BY_CIRCLE_KEY = 'attendance.autoAbsentByCircle';
/** Days the server was down for are settled too, as far back as this. */
const CATCH_UP_DAYS = 3;

/** The title of an absence the program recorded because the day closed with nothing recorded for her. */
export const AUTO_ABSENT_TITLE = 'غياب تلقائي';

const iso = (day: Date) => day.toISOString().slice(0, 10);

/**
 * Once a circle's day has ended (at its attendanceEndsAt after midnight, or when the program's own day ends if later),
 * a student who had to be there that day and has nothing recorded for it is absent. She had to be there only when:
 * - it is one of her track's wird days, outside a pause. A review day such as Friday counts for whoever reviews, and
 *   against nobody.
 * - her circle met, where it recites in voice sessions alone. With no session there was nothing to miss, so the
 *   teacher marks such a day herself if she needs to. Other circles go by the wird.
 * And whoever did anything that day (a portion, a review, a recording, a stage exam) isn't absent, even with portions
 * still owed: her day stays unmarked for her teacher. The teacher may still correct an absence on the sheet, and
 * finishing the work late turns it into presence (presentFromWork).
 */
@Injectable()
export class AutoAbsenceService {
  private readonly logger = new Logger(AutoAbsenceService.name);
  private running = false;

  constructor(
    private readonly prisma: PrismaService,
    private readonly notifications: NotificationsService,
  ) {}

  @Cron('*/5 * * * *')
  async settleClosedDays(now = new Date()): Promise<void> {
    if (this.running) return;
    this.running = true;
    try {
      const [circles, row, byCircleRow] = await Promise.all([
        this.prisma.circle.findMany({ where: { archivedAt: null }, select: { id: true, attendanceEndsAt: true } }),
        this.prisma.appSetting.findUnique({ where: { key: SETTLED_KEY } }),
        this.prisma.appSetting.findUnique({ where: { key: SETTLED_BY_CIRCLE_KEY } }),
      ]);
      // Before each circle kept its own, every circle was settled up to the one day kept for all.
      const settledForAll = typeof row?.value === 'string' ? row.value : null;
      const byCircle: Record<string, string> = byCircleRow?.value && typeof byCircleRow.value === 'object' ? { ...(byCircleRow.value as Record<string, string>) } : {};
      for (const circle of circles) {
        const closed = circleLastClosedDay(circle.attendanceEndsAt, now);
        const since = byCircle[circle.id] ?? settledForAll;
        // A circle's first run only marks where to begin: the days already closed were its teacher's to mark.
        if (!since) {
          byCircle[circle.id] = iso(closed);
          continue;
        }
        const settled = new Date(`${since}T00:00:00Z`);
        const from = Math.max(settled.getTime() + DAY_MS, closed.getTime() - (CATCH_UP_DAYS - 1) * DAY_MS);
        for (let time = from; time <= closed.getTime(); time += DAY_MS) {
          const day = new Date(time);
          try {
            const absent = await this.settle(day, circle.id);
            if (absent > 0) this.logger.log(`${iso(day)} ${circle.id}: ${absent} absent`);
          } catch (error) {
            // One circle's trouble doesn't hold the others back. Its day is tried again on the next run.
            this.logger.error(`auto absence ${iso(day)} ${circle.id}: ${String(error)}`);
            break;
          }
          byCircle[circle.id] = iso(day);
        }
      }
      await this.prisma.appSetting.upsert({ where: { key: SETTLED_BY_CIRCLE_KEY }, create: { key: SETTLED_BY_CIRCLE_KEY, value: byCircle }, update: { value: byCircle } });
    } catch (error) {
      this.logger.error(`auto absence: ${String(error)}`);
    } finally {
      this.running = false;
    }
  }

  /** Records the day's absences in a circle. Returns how many. */
  private async settle(day: Date, circleId: string): Promise<number> {
    const circle = await this.prisma.circle.findUniqueOrThrow({
      where: { id: circleId },
      select: { teacherId: true, attendanceEndsAt: true, hasRecitation: true, recitationMode: true, trackTemplate: { select: { recitationMode: true } }, teacher: { select: { section: true } } },
    });
    const during = circleDayBounds(circle.attendanceEndsAt, day);
    if (effectiveRecitationMode(circle.trackTemplate?.recitationMode, circle, circle.teacher?.section) === 'LIVE') {
      // A session with one student alone, or a correction session, isn't the circle meeting.
      const met = await this.prisma.liveSession.count({ where: { circleId, studentId: null, kind: { not: 'CORRECTION' }, startedAt: during } });
      if (met === 0) return 0;
    }

    const endOfDay = new Date(day.getTime() + DAY_MS);
    const members = await this.prisma.circleMembership.findMany({
      where: {
        circleId,
        leftAt: null,
        joinedAt: { lt: endOfDay },
        circle: { archivedAt: null },
        student: {
          status: 'ACTIVE',
          plan: { status: 'ACTIVE', startOn: { lte: day } },
          evaluationsGot: { none: { attendanceOn: day } },
        },
      },
      select: { studentId: true, student: { select: { plan: { select: { template: { select: { wirdDays: true } } } } } } },
    });
    if (members.length === 0) return 0;
    const ids = members.map(({ studentId }) => studentId);
    const [pauses, active] = await Promise.all([pausesFor(this.prisma, ids), this.activeOn(ids, day, during)]);
    const owing = members.filter(
      ({ studentId, student }) => !active.has(studentId) && isWirdDate({ wirdDays: student.plan?.template.wirdDays ?? [], pauses: pauses.get(studentId) }, day),
    );
    if (owing.length === 0) return 0;

    const { count } = await this.prisma.evaluation.createMany({
      data: owing.map(({ studentId }) => ({
        studentId,
        circleId,
        teacherId: circle.teacherId,
        title: AUTO_ABSENT_TITLE,
        attendance: 'ABSENT' as const,
        attendanceOn: day,
      })),
      // Recorded meanwhile by her teacher or her own work: that stands.
      skipDuplicates: true,
    });
    for (const { studentId } of owing) await this.notifications.checkAbsence(studentId);
    return count;
  }

  /** Who did any work of the program that day, finished or not. A teacher hearing an older recording isn't her work. */
  private async activeOn(studentIds: string[], day: Date, during: { gte: Date; lt: Date }): Promise<Set<string>> {
    const studentId = { in: studentIds };
    const [wirds, days, recordings, exams] = await Promise.all([
      this.prisma.wirdLog.findMany({ where: { doneOn: day, source: 'STUDENT', plan: { studentId } }, select: { plan: { select: { studentId: true } } } }),
      this.prisma.dayCompletion.findMany({ where: { studentId, doneOn: day }, select: { studentId: true } }),
      this.prisma.recitationRecording.findMany({ where: { studentId, createdAt: during }, select: { studentId: true } }),
      this.prisma.stageExam.findMany({ where: { studentId, createdAt: during }, select: { studentId: true } }),
    ]);
    return new Set([...wirds.map(({ plan }) => plan.studentId), ...[...days, ...recordings, ...exams].map((row) => row.studentId)]);
  }
}
