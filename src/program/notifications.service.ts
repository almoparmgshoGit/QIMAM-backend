import { Injectable } from '@nestjs/common';
import { Cron } from '@nestjs/schedule';
import { minutesAfterDayStart, programDate, programDayStartMinutes, toProgramDay } from '../common/program-day.js';
import { attendanceWindow } from '../common/attendance-window.js';
import { supervisedCircle } from '../common/supervision.js';
import { forSection, hasAlternatives } from '../common/sections.js';
import { examLabel } from './review-rules.js';
import { ATTENDANCE_DAY } from '../common/staff-api.js';
import { staffPageOf, staffUrlOf } from '../common/staff-pages.js';
import { supportTicketOf, teacherChatOf } from '../common/support-keys.js';
import type { NotificationType } from '../generated/prisma/enums.js';
import { PrismaService } from '../prisma/prisma.service.js';
import { absenceLevel, DAY_MS, pauseOn } from './plan-engine.js';
import { PushService } from './push.service.js';
import { SettingsService } from './settings.service.js';
import { pausesFor } from './plan-pause.js';
import { leavesOf } from './student-leave.js';

export type Audience =
  | { type: 'ALL' }
  | { type: 'TRACK'; trackTemplateId: string }
  | { type: 'CIRCLE'; circleId: string }
  | { type: 'SCOPE'; supervisorId: string };

const SESSION_NOTICE_MS = 2 * 60 * 60 * 1000;
const FALLBACK_TIME_ZONE = 'Asia/Riyadh';
const ENCOURAGEMENT_DAY = 6;
const ENCOURAGEMENT_MINUTES = 9 * 60;
/** Far enough back to cover the whole of "today" on any clock in the world. */
const LOOK_BACK_MS = 2 * DAY_MS;

const ABSENCE_MESSAGES: Record<1 | 2 | 3, { title: string; body: string }> = {
  1: { title: '{{بنينا|بنيتنا}}، افتقدنا حضورك', body: 'نسأل الله أن {{تكون|تكوني}} بخير، وننتظر عودتك إلى حلقتك.' },
  2: { title: 'طالت غيبتك', body: 'تكرر غيابك عن الحلقة، {{فبادر|فبادري}} بالعودة والتواصل مع {{معلمك|معلمتك}}.' },
  3: { title: 'إنذار لكثرة التسيب', body: 'كثر غيابك عن الحلقة، وقد يؤثر ذلك في بقائك في البرنامج.' },
};

/** The attendance notices go out in the window's first hour and its last. */
const ATTENDANCE_NOTICE_MS = 60 * 60 * 1000;

interface Message {
  type: NotificationType;
  title: string;
  body: string;
  dedupeKey?: string;
}

export interface LocalClock {
  /** YYYY-MM-DD on the student's own calendar. */
  date: string;
  /** Sunday is 0. */
  weekday: number;
  /** Minutes since the student's own midnight. */
  minutes: number;
  dayStart: Date;
}

const WEEKDAYS = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];
const formatters = new Map<string, Intl.DateTimeFormat>();

function formatterFor(timeZone: string): Intl.DateTimeFormat {
  let formatter = formatters.get(timeZone);
  if (!formatter) {
    formatter = new Intl.DateTimeFormat('en-US', {
      timeZone,
      hourCycle: 'h23',
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
      weekday: 'short',
      hour: '2-digit',
      minute: '2-digit',
      second: '2-digit',
    });
    formatters.set(timeZone, formatter);
  }
  return formatter;
}

/** A zone name saved long ago may no longer exist, and that must not stop anyone else's reminders. */
export function localClock(timeZone: string | null, now: Date): LocalClock {
  let formatter: Intl.DateTimeFormat;
  try {
    formatter = formatterFor(timeZone ?? FALLBACK_TIME_ZONE);
  } catch {
    formatter = formatterFor(FALLBACK_TIME_ZONE);
  }
  const parts = formatter.formatToParts(now);
  const part = (type: Intl.DateTimeFormatPartTypes) => parts.find((item) => item.type === type)!.value;
  const seconds = Number(part('hour')) * 3600 + Number(part('minute')) * 60 + Number(part('second'));
  return {
    date: `${part('year')}-${part('month')}-${part('day')}`,
    weekday: WEEKDAYS.indexOf(part('weekday')),
    minutes: Math.floor(seconds / 60),
    dayStart: new Date(now.getTime() - seconds * 1000),
  };
}

/**
 * The student's clock in the program's day, whose `minutes` and `dayStart` count from the hour the day begins: at 02:00
 * with the day beginning at 04:00, it is still the day before, late in it.
 */
export function programClock(timeZone: string | null, now: Date): LocalClock {
  const clock = localClock(timeZone, toProgramDay(now));
  return { ...clock, dayStart: new Date(clock.dayStart.getTime() + programDayStartMinutes() * 60_000) };
}

@Injectable()
export class NotificationsService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly settings: SettingsService,
    private readonly push: PushService,
  ) {}

  /** Active students in the audience. A student's own notification settings apply in send(). */
  async resolve(audience: Audience): Promise<string[]> {
    const student = { role: 'STUDENT' as const, status: 'ACTIVE' as const };
    const where =
      audience.type === 'ALL'
        ? student
        : audience.type === 'TRACK'
          ? { ...student, trackTemplateId: audience.trackTemplateId }
          : audience.type === 'CIRCLE'
            ? { ...student, memberships: { some: { leftAt: null, circleId: audience.circleId } } }
            : { ...student, memberships: { some: { leftAt: null, circle: supervisedCircle(audience.supervisorId) } } };
    const rows = await this.prisma.user.findMany({ where, select: { id: true } });
    return rows.map(({ id }) => id);
  }

  /**
   * Stores what each person sees in the app, pushes it to their phones, and returns how many it reached.
   * Every kind always goes out: students can't turn notifications off, only their device can block them.
   */
  async send(userIds: string[], message: Message): Promise<number> {
    const recipients = [...new Set(userIds)];
    if (recipients.length === 0) return 0;
    // Each reader gets the wording of her own section.
    const gendered = hasAlternatives(message.title) || hasAlternatives(message.body);
    const sections = gendered
      ? new Map(
          (await this.prisma.user.findMany({ where: { id: { in: recipients } }, select: { id: true, section: true } })).map(
            ({ id, section }) => [id, section],
          ),
        )
      : null;
    const data = recipients.map((userId) => {
      const section = sections?.get(userId) ?? 'WOMEN';
      return sections
        ? { userId, ...message, title: forSection(message.title, section), body: forSection(message.body, section) }
        : { userId, ...message };
    });
    // The dedupe key means a repeat of the same message to the same person does nothing, so it is never pushed twice.
    const created = await this.prisma.notification.createManyAndReturn({
      data,
      skipDuplicates: true,
      select: { id: true, userId: true, type: true, title: true, body: true, dedupeKey: true },
    });
    // Staff read their notices in the dashboard: a click on the browser's notice opens the page it is about.
    const staffRoles = new Map(
      created.length === 0
        ? []
        : (
            await this.prisma.user.findMany({
              where: { id: { in: [...new Set(created.map(({ userId }) => userId))] }, role: { not: 'STUDENT' } },
              select: { id: true, role: true },
            })
          ).map(({ id, role }) => [id, role as Exclude<typeof role, 'STUDENT'>]),
    );
    const pushes = created.map(({ dedupeKey, ...row }) => {
      const staffRole = staffRoles.get(row.userId);
      const url = staffRole ? staffUrlOf(staffRole, dedupeKey) : undefined;
      const ticketId = supportTicketOf(dedupeKey);
      if (ticketId) return { ...row, url, opens: { opens: 'support', ticketId } };
      // A message from the teacher opens the conversation with her. ticketId carries the conversation's id.
      const chatId = teacherChatOf(dedupeKey);
      return { ...row, url, opens: chatId ? { opens: 'teacher-chat', ticketId: chatId } : null };
    });
    // Not awaited: a slow push service must not hold up the request or the reminder job.
    void this.push.deliver(pushes).catch(() => undefined);
    return created.length;
  }

  /** Tells the teacher of the student's current circle, if there is one. */
  async notifyTeacherOf(studentId: string, message: Message): Promise<void> {
    const membership = await this.prisma.circleMembership.findFirst({
      where: { studentId, leftAt: null },
      select: { circle: { select: { teacherId: true } } },
    });
    if (membership?.circle.teacherId) await this.send([membership.circle.teacherId], message);
  }

  /** A transfer now waits on the receiving teacher: she hears of it. */
  async transferAwaitsTeacher(transferId: string): Promise<void> {
    const transfer = await this.prisma.transferRequest.findUnique({
      where: { id: transferId },
      select: { status: true, toCircle: { select: { name: true, teacherId: true } } },
    });
    if (transfer?.status !== 'PENDING_TEACHER' || !transfer.toCircle.teacherId) return;
    await this.send([transfer.toCircle.teacherId], {
      type: 'GENERAL',
      title: '{{طالب منقول|طالبة منقولة}} بانتظار قبولك',
      body: `إلى حلقة ${transfer.toCircle.name}. {{افتح|افتحي}} «الاعتماد والطلبات» للقبول أو الاعتذار.`,
      dedupeKey: `transfer-pending:${transferId}`,
    });
  }

  /** The teacher decided: whoever asked for the transfer hears the result, and an accepted student hears of her new circle. */
  async transferDecided(transferId: string, accepted: boolean): Promise<void> {
    const transfer = await this.prisma.transferRequest.findUnique({
      where: { id: transferId },
      select: { studentId: true, requestedById: true, student: { select: { fullName: true } }, toCircle: { select: { name: true } } },
    });
    if (!transfer) return;
    if (transfer.requestedById) {
      await this.send([transfer.requestedById], {
        type: 'GENERAL',
        title: accepted ? 'قُبل النقل' : 'رُفض النقل',
        body: `${transfer.student.fullName} · حلقة ${transfer.toCircle.name}`,
        dedupeKey: `transfer-decided:${transferId}`,
      });
    }
    if (accepted) {
      await this.send([transfer.studentId], {
        type: 'GENERAL',
        title: '{{انتقلت|انتقلتِ}} إلى حلقة جديدة',
        body: `حلقتك الآن ${transfer.toCircle.name}.`,
        dedupeKey: `transfer-moved:${transferId}`,
      });
    }
  }

  /** Tells a circle's supervisor, if its teacher has one and she is active. */
  async notifySupervisor(supervisorId: string | null | undefined, message: Message): Promise<void> {
    if (!supervisorId) return;
    const supervisor = await this.prisma.user.findFirst({ where: { id: supervisorId, role: 'SUPERVISOR', status: 'ACTIVE' }, select: { id: true } });
    if (supervisor) await this.send([supervisor.id], message);
  }

  async inbox(userId: string) {
    const [items, unread] = await Promise.all([
      this.prisma.notification.findMany({
        where: { userId },
        orderBy: { createdAt: 'desc' },
        take: 30,
        select: { id: true, type: true, title: true, body: true, readAt: true, createdAt: true, dedupeKey: true },
      }),
      this.prisma.notification.count({ where: { userId, readAt: null } }),
    ]);
    return {
      unread,
      items: items.map(({ dedupeKey, ...item }) => ({
        ...item,
        /** The dashboard page this notice is about, under the role's own path. */
        opens: staffPageOf(dedupeKey),
        /** The support conversation it opens, when it is about one. */
        ticketId: supportTicketOf(dedupeKey),
      })),
    };
  }

  async markAllRead(userId: string): Promise<void> {
    await this.prisma.notification.updateMany({ where: { userId, readAt: null }, data: { readAt: new Date() } });
  }

  async markRead(userId: string, id: string): Promise<void> {
    await this.prisma.notification.updateMany({ where: { id, userId, readAt: null }, data: { readAt: new Date() } });
  }

  /** One student, or the whole circle for a session with no one student. */
  private async sessionAudience(session: { id: string; studentId: string | null; circleId: string | null }): Promise<string[]> {
    if (session.studentId) return [session.studentId];
    // A correction teacher's session is for the students placed in it.
    const turns = await this.prisma.correctionTurn.findMany({ where: { sessionId: session.id }, select: { studentId: true } });
    if (turns.length > 0) return turns.map(({ studentId }) => studentId);
    return session.circleId ? this.resolve({ type: 'CIRCLE', circleId: session.circleId }) : [];
  }

  async sessionStarted(session: { id: string; title: string; studentId: string | null; circleId: string | null }): Promise<void> {
    await this.send(await this.sessionAudience(session), {
      type: 'GENERAL',
      title: 'بدأت جلستك الآن',
      body: session.title,
      dedupeKey: `session-start:${session.id}`,
    });
  }

  /** Two hours before a session. The dedupe key means each student hears once, however often this runs. */
  @Cron('*/5 * * * *')
  async sendSessionReminders(): Promise<void> {
    const now = new Date();
    const sessions = await this.prisma.liveSession.findMany({
      where: { status: 'SCHEDULED', scheduledAt: { gt: now, lte: new Date(now.getTime() + SESSION_NOTICE_MS) } },
      select: { id: true, title: true, studentId: true, circleId: true },
    });
    for (const session of sessions) {
      await this.send(await this.sessionAudience(session), {
        type: 'GENERAL',
        title: 'تقترب جلستك',
        body: `خلال ساعتين: ${session.title}`,
        dedupeKey: `session-soon:${session.id}`,
      });
    }

    // A stage exam reminds both of its two people.
    const exams = await this.prisma.stageExamSession.findMany({
      where: { status: 'SCHEDULED', scheduledAt: { gt: now, lte: new Date(now.getTime() + SESSION_NOTICE_MS) } },
      select: { id: true, studentId: true, examinerId: true, stage: true, finalKind: true, student: { select: { fullName: true } } },
    });
    for (const exam of exams) {
      await this.send([exam.studentId], {
        type: 'EVALUATION',
        title: exam.finalKind ? 'يقترب موعد اختبارك' : 'يقترب اختبارك المرحلي',
        body: `خلال ساعتين: ${examLabel(exam.stage, exam.finalKind)}`,
        dedupeKey: `stage-exam-soon:${exam.id}`,
      });
      if (exam.examinerId) {
        await this.send([exam.examinerId], {
          type: 'GENERAL',
          title: exam.finalKind ? 'يقترب موعد اختبار' : 'يقترب اختبار مرحلي',
          body: `خلال ساعتين: ${exam.student.fullName} · ${examLabel(exam.stage, exam.finalKind)}`,
          dedupeKey: `stage-exam-soon:${exam.id}`,
        });
      }
    }
  }

  /** Each date's message goes to the students for whom it is that date now. */
  private async sendByLocalDate(due: Map<string, string[]>, message: (date: string) => Message): Promise<number> {
    let reached = 0;
    for (const [date, ids] of due) reached += await this.send(ids, message(date));
    return reached;
  }

  /** At the student's chosen time, to those whose wird today is still open. A student waiting at a gate has none. */
  @Cron('*/5 * * * *')
  async sendWirdReminders(now = new Date()): Promise<number> {
    const plans = await this.prisma.studentPlan.findMany({
      where: { status: 'ACTIVE', student: { status: 'ACTIVE', gates: { none: { status: 'PENDING' } } } },
      select: {
        studentId: true,
        template: { select: { wirdDays: true } },
        student: { select: { timeZone: true, reminderMinutes: true } },
        logs: { where: { createdAt: { gte: new Date(now.getTime() - LOOK_BACK_MS) } }, select: { createdAt: true } },
      },
    });
    // A paused plan has no wird to remind of.
    const pauses = await pausesFor(this.prisma, plans.map(({ studentId }) => studentId));
    const due = new Map<string, string[]>();
    for (const plan of plans) {
      // The student is read after the plan, so an account deleted in between leaves its plan without one.
      if (!(plan.student as typeof plan.student | null)) continue;
      const clock = programClock(plan.student.timeZone, now);
      if (clock.minutes < minutesAfterDayStart(plan.student.reminderMinutes) || !plan.template.wirdDays.includes(clock.weekday)) continue;
      if (pauseOn(pauses.get(plan.studentId), new Date(`${clock.date}T00:00:00Z`))) continue;
      if (plan.logs.some(({ createdAt }) => createdAt >= clock.dayStart)) continue;
      due.set(clock.date, [...(due.get(clock.date) ?? []), plan.studentId]);
    }
    return this.sendByLocalDate(due, (date) => ({
      type: 'DAILY_WIRD',
      title: 'تذكير بورد اليوم',
      body: 'لم يكتمل وردك اليوم بعد، أعانك الله.',
      dedupeKey: `wird:${date}`,
    }));
  }

  /** At the student's chosen time on the track's review days, to those who haven't recorded today's review. */
  @Cron('*/5 * * * *')
  async sendReviewReminders(now = new Date()): Promise<number> {
    const plans = await this.prisma.studentPlan.findMany({
      where: { status: 'ACTIVE', student: { status: 'ACTIVE' } },
      select: {
        studentId: true,
        template: { select: { wirdDays: true } },
        student: {
          select: {
            timeZone: true,
            reminderMinutes: true,
            dayCompletions: { where: { kind: 'REVIEW', createdAt: { gte: new Date(now.getTime() - LOOK_BACK_MS) } }, select: { createdAt: true } },
          },
        },
      },
    });
    // A pause of the program keeps its review days. A student on leave is away from them too.
    const leaves = await leavesOf(this.prisma, plans.map(({ studentId }) => studentId), programDate(now));
    const due = new Map<string, string[]>();
    for (const plan of plans) {
      // The student is read after the plan, so an account deleted in between leaves its plan without one.
      if (!(plan.student as typeof plan.student | null)) continue;
      const clock = programClock(plan.student.timeZone, now);
      if (clock.minutes < minutesAfterDayStart(plan.student.reminderMinutes) || plan.template.wirdDays.includes(clock.weekday)) continue;
      if (leaves.get(plan.studentId)?.status === 'running') continue;
      if (plan.student.dayCompletions.some(({ createdAt }) => createdAt >= clock.dayStart)) continue;
      due.set(clock.date, [...(due.get(clock.date) ?? []), plan.studentId]);
    }
    return this.sendByLocalDate(due, (date) => ({
      type: 'WEEKLY_REVIEW',
      title: 'تذكير بالمراجعة الأسبوعية',
      body: 'اليوم يوم مراجعة، {{فاكتب|فاكتبي}} سور مراجعتك {{وعوّض|وعوّضي}} ما فاتك.',
      dedupeKey: `review:${date}`,
    }));
  }

  /**
   * The teacher takes attendance from her notifications: one as the day's attendance opens, and one in its last hour
   * with how many of her students are still without attendance. Only with the administration's window.
   */
  @Cron('*/5 * * * *')
  async remindAttendance(now = new Date()): Promise<number> {
    const window = attendanceWindow(await this.settings.get('attendance'), now);
    if (!window.enabled || !window.open || !window.opensAt || !window.closesAt) return 0;
    const day = window.day.toISOString().slice(0, 10);
    const circles = await this.prisma.circle.findMany({
      where: { archivedAt: null, teacherId: { not: null }, memberships: { some: { leftAt: null } } },
      select: { teacherId: true, memberships: { where: { leftAt: null }, select: { studentId: true } } },
    });
    const studentsOf = new Map<string, string[]>();
    for (const { teacherId, memberships } of circles) {
      studentsOf.set(teacherId!, [...(studentsOf.get(teacherId!) ?? []), ...memberships.map(({ studentId }) => studentId)]);
    }
    let sent = 0;
    if (now.getTime() - window.opensAt.getTime() < ATTENDANCE_NOTICE_MS) {
      for (const teacherId of studentsOf.keys()) {
        sent += await this.send([teacherId], {
          type: 'GENERAL',
          title: 'بدأ وقت التحضير',
          body: '{{سجّل|سجّلي}} حضور {{طلابك|طالباتك}} من كشف الحضور. {{ويُسجَّل حاضرًا من يتمّ|وتُسجَّل حاضرة من تتمّ}} ورد اليوم.',
          dedupeKey: `attendance-open:${day}`,
        });
      }
    }
    if (window.closesAt.getTime() - now.getTime() <= ATTENDANCE_NOTICE_MS) {
      const marked = new Set(
        (
          await this.prisma.evaluation.findMany({
            where: { studentId: { in: [...studentsOf.values()].flat() }, attendanceOn: window.day },
            select: { studentId: true },
          })
        ).map(({ studentId }) => studentId),
      );
      const leaves = await leavesOf(this.prisma, [...studentsOf.values()].flat(), window.day);
      for (const [teacherId, studentIds] of studentsOf) {
        const missing = studentIds.filter((id) => !marked.has(id) && leaves.get(id)?.status !== 'running').length;
        if (missing === 0) continue;
        sent += await this.send([teacherId], {
          type: 'GENERAL',
          title: 'يقترب انتهاء وقت التحضير',
          body: `${missing} {{من طلابك|من طالباتك}} بلا حضور اليوم. {{أكمل|أكملي}} كشف الحضور قبل إغلاقه.`,
          dedupeKey: `attendance-close:${day}`,
        });
      }
    }
    return sent;
  }

  /** Saturday morning on each student's own clock. */
  @Cron('*/5 * * * *')
  async sendWeeklyEncouragement(now = new Date()): Promise<number> {
    const { encouragementEnabled } = await this.settings.get('features');
    if (!encouragementEnabled) return 0;

    const messages = await this.prisma.encouragementMessage.findMany({ select: { text: true } });
    if (messages.length === 0) return 0;
    const { text } = messages[Math.floor(Math.random() * messages.length)];

    const students = await this.prisma.user.findMany({
      where: { role: 'STUDENT', status: 'ACTIVE', admissionStatus: 'ACCEPTED' },
      select: { id: true, timeZone: true },
    });
    const due = new Map<string, string[]>();
    for (const student of students) {
      const clock = localClock(student.timeZone, now);
      if (clock.weekday !== ENCOURAGEMENT_DAY || clock.minutes < ENCOURAGEMENT_MINUTES) continue;
      due.set(clock.date, [...(due.get(clock.date) ?? []), student.id]);
    }
    return this.sendByLocalDate(due, (date) => ({
      type: 'ENCOURAGEMENT',
      title: 'رسالة تشجيعية',
      body: text,
      dedupeKey: `encouragement:${date}`,
    }));
  }

  /**
   * Sends one incentive from the administration to its teachers. Claiming the row first means
   * two runs at once, or a request and the job, never send it twice. Returns null if it was already sent.
   */
  async sendTeacherIncentive(id: string, now = new Date()): Promise<number | null> {
    const { count } = await this.prisma.teacherIncentive.updateMany({ where: { id, sentAt: null }, data: { sentAt: now } });
    if (count !== 1) return null;
    const incentive = await this.prisma.teacherIncentive.findUniqueOrThrow({
      where: { id },
      select: { title: true, body: true, teacherId: true },
    });
    const teachers = await this.prisma.user.findMany({
      where: { role: 'TEACHER', status: 'ACTIVE', ...(incentive.teacherId ? { id: incentive.teacherId } : {}) },
      select: { id: true },
    });
    const recipients = await this.send(
      teachers.map((teacher) => teacher.id),
      { type: 'ENCOURAGEMENT', title: incentive.title, body: incentive.body, dedupeKey: `teacher-incentive:${id}` },
    );
    await this.prisma.teacherIncentive.update({ where: { id }, data: { recipients } });
    return recipients;
  }

  /** Scheduled teacher incentives whose time has come. */
  @Cron('* * * * *')
  async sendDueTeacherIncentives(now = new Date()): Promise<number> {
    const due = await this.prisma.teacherIncentive.findMany({
      where: { sentAt: null, sendAt: { lte: now } },
      orderBy: { sendAt: 'asc' },
      select: { id: true },
    });
    let reached = 0;
    for (const { id } of due) reached += (await this.sendTeacherIncentive(id, now)) ?? 0;
    return reached;
  }

  /**
   * Called when attendance is recorded. Each warning is sent once, and a higher level sends its own.
   * Attending again closes the warnings, so a later run of absences starts from the beginning.
   */
  async checkAbsence(studentId: string): Promise<void> {
    const rows = await this.prisma.evaluation.findMany({
      where: { studentId, ...ATTENDANCE_DAY, createdAt: { gte: new Date(Date.now() - 30 * DAY_MS) } },
      orderBy: { attendanceOn: 'desc' },
      select: { attendance: true },
    });
    const level = absenceLevel(rows.flatMap(({ attendance }) => (attendance ? [attendance] : [])));
    if (level === null) {
      await this.prisma.absenceWarning.updateMany({ where: { studentId, resolvedAt: null }, data: { resolvedAt: new Date() } });
      return;
    }
    const open = await this.prisma.absenceWarning.findFirst({
      where: { studentId, resolvedAt: null },
      orderBy: { level: 'desc' },
      select: { level: true },
    });
    if (open && open.level >= level) return;

    const warning = await this.prisma.absenceWarning.create({ data: { studentId, level }, select: { id: true } });
    await this.send([studentId], { type: 'GENERAL', ...ABSENCE_MESSAGES[level], dedupeKey: `absence:${warning.id}` });
  }
}
