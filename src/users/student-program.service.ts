import { Injectable } from '@nestjs/common';
import { BadgesService } from '../badges/badges.service.js';
import { ApiError } from '../common/api-error.js';
import { WIRD_DONE_TITLE } from '../common/attendance-present.js';
import { programDate } from '../common/program-day.js';
import { isUniqueViolation, riyadhDate } from '../common/staff-api.js';
import { findSurah } from '../common/surahs.js';
import { PrismaService } from '../prisma/prisma.service.js';
import { NotificationsService } from '../program/notifications.service.js';
import type { WirdPosition } from '../program/plan-position.schemas.js';
import { PlanService, type PositionRange } from '../program/plan.service.js';
import { registrationStopped, SettingsService } from '../program/settings.service.js';
import { ismaStateOf } from '../teacher/isma.service.js';
import { isSupportKey, supportTicketOf, teacherChatOf } from '../common/support-keys.js';

const MAX_WRAP_COUNT = 100;

/** What a student's own app reads and records. Every query is limited to the signed-in student. */
/** How many days of her attendance she sees, today included. */
const ATTENDANCE_DAYS = 14;
const DAY_MS = 24 * 60 * 60 * 1000;

const attendanceDate = new Intl.DateTimeFormat('ar-EG-u-nu-latn', { timeZone: 'UTC', weekday: 'long', day: 'numeric', month: 'long' });

/**
 * The day's attendance row, named for the student by what it counts and the day it is for, so an old one isn't read
 * as today's. Only finishing the wird is the wird's: coming into the room or her teacher's own mark is the circle's.
 * An absence is the day's. Stored titles stay as they are, for the teacher's sheet.
 */
function attendanceTitle(title: string, attendance: string | null, day: Date): string {
  const name = attendance === 'ABSENT' ? 'الحضور' : title === WIRD_DONE_TITLE ? 'حضور الورد' : 'حضور الحلقة';
  return `${name} · ${attendanceDate.format(day)}`;
}

@Injectable()
export class StudentProgramService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly plans: PlanService,
    private readonly settings: SettingsService,
    private readonly notifier: NotificationsService,
    private readonly badgeService: BadgesService,
  ) {}

  async program(studentId: string) {
    await this.plans.settleGates([studentId]);
    const [summaries, week, gates] = await Promise.all([
      this.plans.summaries([studentId]),
      this.plans.weekFor(studentId),
      this.prisma.surahGate.findMany({ where: { studentId, status: 'PENDING' } }),
    ]);
    const [gate] = await this.plans.describeGates(gates);
    return {
      summary: summaries.get(studentId),
      week,
      // The teacher's decision and its score belong to the teacher's view until it is made.
      gate: gate ?? null,
      tadabbur: gate ? await this.tadabbur(studentId, gate.surah) : null,
    };
  }

  completeWird(studentId: string) {
    return this.plans.completeNextUnit(studentId, 'STUDENT');
  }

  planPosition(studentId: string) {
    return this.plans.ownPositionOptions(studentId);
  }

  previewPlanPosition(studentId: string, surah: number, toAyah: number) {
    return this.plans.previewOwnPosition(studentId, surah, toAyah);
  }

  setWird(studentId: string, wird: WirdPosition) {
    return this.plans.setOwnWird(studentId, wird);
  }

  setPlanPosition(studentId: string, body: PositionRange) {
    return this.plans.setOwnPosition(studentId, body);
  }

  async markTafsirRead(studentId: string, surah: number): Promise<void> {
    await this.openGateOrThrow(studentId, surah);
    await this.prisma.surahGate.updateMany({
      where: { studentId, surah, status: 'PENDING', tafsirDoneAt: null },
      data: { tafsirDoneAt: new Date() },
    });
    await this.plans.settleGates([studentId]);
  }

  /** Her word that she attended: it holds the gate until her teacher or the lesson's staff confirms it. */
  async markLessonAttended(studentId: string, surah: number): Promise<void> {
    await this.openGateOrThrow(studentId, surah);
    await this.prisma.surahGate.updateMany({
      where: { studentId, surah, status: 'PENDING', lessonAttendedAt: null },
      data: { lessonAttendedAt: new Date() },
    });
  }

  async addWrap(studentId: string, surah: number): Promise<{ count: number }> {
    await this.openGateOrThrow(studentId, surah);
    await this.prisma.surahGate.updateMany({
      where: { studentId, surah, status: 'PENDING', wrapCount: { lt: MAX_WRAP_COUNT } },
      data: { wrapCount: { increment: 1 } },
    });
    const { wrapCount } = await this.prisma.surahGate.findUniqueOrThrow({
      where: { studentId_surah: { studentId, surah } },
      select: { wrapCount: true },
    });
    await this.plans.settleGates([studentId]);
    return { count: wrapCount };
  }

  async completePractical(studentId: string, taskId: string): Promise<void> {
    const task = await this.prisma.tadabburTask.findFirst({
      where: { id: taskId, content: { published: true } },
      select: { id: true },
    });
    if (!task) throw new ApiError(404, 'not_found');
    await this.prisma.practicalCompletion.createMany({ data: [{ taskId, studentId }], skipDuplicates: true });
    await this.plans.settleGates([studentId]);
  }

  async tadabbur(studentId: string, surah: number) {
    const content = await this.prisma.surahTadabbur.findFirst({
      where: { surah, published: true },
      include: {
        tasks: {
          orderBy: { position: 'asc' },
          include: { completions: { where: { studentId }, select: { studentId: true } } },
        },
      },
    });
    if (!content) return null;
    return {
      surah,
      surahName: findSurah(surah)?.name ?? null,
      lessonType: content.lessonType,
      sheikh: content.sheikh,
      schedule: content.schedule,
      link: content.link,
      journaling: content.journaling,
      tasks: content.tasks.map((task) => ({
        id: task.id,
        title: task.title,
        note: task.note,
        done: task.completions.length > 0,
      })),
    };
  }

  async createSkipRequest(studentId: string, dto: { surah?: number; request: string; reason: string }) {
    try {
      const request = await this.prisma.skipRequest.create({
        data: { studentId, surah: dto.surah, request: dto.request, reason: dto.reason },
        select: { id: true, status: true },
      });
      await this.notifier.notifyTeacherOf(studentId, {
        type: 'GENERAL',
        title: 'طلب جديد من {{طالب|طالبة}}',
        body: dto.request,
        dedupeKey: `request:${request.id}`,
      });
      return request;
    } catch (error) {
      if (isUniqueViolation(error)) throw new ApiError(409, 'request_exists');
      throw error;
    }
  }

  /** The student's circle page. Only what the student's own record and circle hold. */
  async circle(studentId: string) {
    const membership = await this.prisma.circleMembership.findFirst({
      where: { studentId, leftAt: null },
      select: {
        circleId: true,
        circle: { select: { name: true, teacher: { select: { id: true, fullName: true } } } },
      },
    });
    if (!membership) return this.correctionWithoutCircle(studentId);

    const now = new Date();
    const today = programDate();
    const teacherId = membership.circle.teacher?.id;
    const since = new Date(today.getTime() - (ATTENDANCE_DAYS - 1) * DAY_MS);
    const [tasks, evaluations, nextSession, attendance, teacherBadges, attendanceRows] = await Promise.all([
      this.prisma.task.findMany({
        where: {
          circleId: membership.circleId,
          archivedAt: null,
          OR: [{ studentId: null }, { studentId }],
        },
        orderBy: { createdAt: 'desc' },
        select: {
          id: true,
          title: true,
          description: true,
          recurrence: true,
          dueAt: true,
          deadlineMinutes: true,
          completions: { where: { studentId }, select: { dueOn: true } },
        },
      }),
      this.prisma.evaluation.findMany({
        where: { studentId },
        orderBy: { createdAt: 'desc' },
        take: 10,
        select: { id: true, title: true, score: true, maxScore: true, comment: true, createdAt: true, attendance: true, attendanceOn: true },
      }),
      this.prisma.liveSession.findFirst({
        where: {
          status: { in: ['SCHEDULED', 'IN_PROGRESS'] },
          scheduledAt: { gte: new Date(now.getTime() - 3 * 60 * 60 * 1000) },
          OR: [
            { studentId },
            { circleId: membership.circleId, studentId: null },
            // A correction teacher's session she is placed in, whichever circles it is for.
            { kind: 'CORRECTION', studentId: null, correctionTurns: { some: { studentId } } },
          ],
        },
        // A session running now comes before one not started yet, and of two running, the one started last: an older
        // one the teacher never ended doesn't hide the one she is in now.
        orderBy: [{ status: 'desc' }, { startedAt: { sort: 'desc', nulls: 'last' } }, { scheduledAt: 'asc' }],
        select: {
          id: true,
          kind: true,
          title: true,
          scheduledAt: true,
          status: true,
          studentId: true,
          entryMode: true,
          correctionMode: true,
          turns: { select: { studentId: true, position: true, status: true } },
        },
      }),
      this.prisma.evaluation.findUnique({
        where: { studentId_attendanceOn: { studentId, attendanceOn: today } },
        select: { attendance: true },
      }),
      teacherId ? this.badgeService.showcaseOf([teacherId]).then((map) => map.get(teacherId) ?? null) : null,
      this.prisma.evaluation.findMany({
        where: { studentId, attendanceOn: { gte: since, lte: today }, attendance: { not: null } },
        select: { attendanceOn: true, attendance: true },
      }),
    ]);
    const statusOn = new Map(attendanceRows.map((row) => [row.attendanceOn!.getTime(), row.attendance]));

    // In a running isma with a queue, a student of the circle who has no turn, such as one added after it began,
    // takes the last place, so she can come in instead of being told she isn't in the order.
    if (nextSession?.kind === 'ISMA' && nextSession.status === 'IN_PROGRESS' && nextSession.entryMode !== 'GROUP' && !nextSession.turns.some((turn) => turn.studentId === studentId)) {
      const position = Math.max(0, ...nextSession.turns.map((turn) => turn.position)) + 1;
      await this.prisma.ismaTurn.createMany({ data: [{ sessionId: nextSession.id, studentId, position }], skipDuplicates: true });
      nextSession.turns.push({ studentId, position, status: 'WAITING' });
    }

    return {
      name: membership.circle.name,
      teacherName: membership.circle.teacher?.fullName ?? null,
      /** The badges the teacher chose to show, so her students see them. */
      teacherBadges,
      nextSession: nextSession && {
        id: nextSession.id,
        kind: nextSession.kind,
        title: nextSession.title,
        scheduledAt: nextSession.scheduledAt,
        status: nextSession.status,
        /** A session for one student has a voice room. */
        individual: nextSession.studentId !== null,
        /**
         * A session for the whole circle with no queue: one group room where everyone hears everyone. A correction
         * session, or an isma whose students all come in together.
         */
        group:
          nextSession.studentId === null &&
          (nextSession.kind === 'CORRECTION' || (nextSession.kind === 'ISMA' && nextSession.entryMode === 'GROUP')),
        /**
         * A correction teacher's session: how it runs. In a queue her microphone opens on her turn or her circle's,
         * and the room tells her where she stands. Null for any other session.
         */
        correction: nextSession.correctionMode ? { mode: nextSession.correctionMode } : null,
        /** In حلقة الإسماع with a queue: her place in it, once the session has started. */
        isma:
          nextSession.kind === 'ISMA' && nextSession.entryMode !== 'GROUP'
            ? { entryMode: nextSession.entryMode ?? 'OPEN', turn: ismaStateOf(nextSession.turns, studentId, nextSession.entryMode ?? 'OPEN') }
            : null,
      },
      todayAttendance: attendance?.attendance ?? null,
      /** Her attendance day by day, oldest first and ending today. A day with nothing recorded is null. */
      attendanceDays: Array.from({ length: ATTENDANCE_DAYS }, (_, index) => {
        const day = new Date(since.getTime() + index * DAY_MS);
        return { date: day.toISOString().slice(0, 10), status: statusOn.get(day.getTime()) ?? null };
      }),
      tasks: tasks.map(({ completions, ...task }) => ({
        ...task,
        done: completions.some(({ dueOn }) => task.recurrence !== 'DAILY' || dueOn.getTime() === today.getTime()),
      })),
      evaluations: evaluations.map(({ attendanceOn, ...row }) => ({
        ...row,
        title: attendanceOn ? attendanceTitle(row.title, row.attendance, attendanceOn) : row.title,
        score: row.score === null ? null : Number(row.score),
        maxScore: Number(row.maxScore),
      })),
    };
  }

  /**
   * A student in no circle may still be placed in a correction teacher's session, as a student of its track. She
   * sees it where a circle's session shows, under the teacher's name and with nothing else of a circle.
   */
  private async correctionWithoutCircle(studentId: string) {
    const session = await this.prisma.liveSession.findFirst({
      where: {
        kind: 'CORRECTION',
        status: { in: ['SCHEDULED', 'IN_PROGRESS'] },
        scheduledAt: { gte: new Date(Date.now() - 3 * 60 * 60 * 1000) },
        OR: [{ studentId }, { studentId: null, correctionTurns: { some: { studentId } } }],
      },
      orderBy: [{ status: 'desc' }, { startedAt: { sort: 'desc', nulls: 'last' } }, { scheduledAt: 'asc' }],
      select: {
        id: true,
        title: true,
        scheduledAt: true,
        status: true,
        studentId: true,
        correctionMode: true,
        teacher: { select: { fullName: true } },
        trackTemplate: { select: { name: true } },
      },
    });
    if (!session) return null;
    return {
      name: session.trackTemplate?.name ?? 'تصحيح التلاوة',
      teacherName: session.teacher?.fullName ?? null,
      teacherBadges: null,
      nextSession: {
        id: session.id,
        kind: 'CORRECTION' as const,
        title: session.title,
        scheduledAt: session.scheduledAt,
        status: session.status,
        individual: session.studentId !== null,
        group: session.studentId === null,
        correction: session.correctionMode ? { mode: session.correctionMode } : null,
        isma: null,
      },
      todayAttendance: null,
      tasks: [],
      evaluations: [],
    };
  }

  /** Limited to tasks of the student's own circle. The primary key makes it safe to send twice. */
  async completeTask(studentId: string, taskId: string): Promise<void> {
    const task = await this.prisma.task.findFirst({
      where: {
        id: taskId,
        archivedAt: null,
        OR: [{ studentId }, { studentId: null, circle: { memberships: { some: { studentId, leftAt: null } } } }],
      },
      select: { id: true, title: true, recurrence: true, dueAt: true },
    });
    if (!task) throw new ApiError(404, 'not_found');

    const dueOn = task.recurrence === 'DAILY' || !task.dueAt ? programDate() : riyadhDate(task.dueAt);
    const { count } = await this.prisma.taskCompletion.createMany({ data: [{ taskId, studentId, dueOn }], skipDuplicates: true });
    if (count === 1) {
      const student = await this.prisma.user.findUniqueOrThrow({ where: { id: studentId }, select: { fullName: true } });
      await this.notifier.notifyTeacherOf(studentId, {
        type: 'NEW_TASK',
        title: 'نُفّذت مهمة',
        body: `${student.fullName}: ${task.title}`,
        dedupeKey: `task-done:${task.id}:${studentId}:${dueOn.toISOString().slice(0, 10)}`,
      });
    }
  }

  async notifications(studentId: string) {
    const rows = await this.prisma.notification.findMany({
      where: { userId: studentId },
      orderBy: { createdAt: 'desc' },
      take: 50,
      select: { id: true, type: true, title: true, body: true, readAt: true, createdAt: true, dedupeKey: true },
    });
    return rows.map(({ dedupeKey, ...row }) => ({
      ...row,
      opens: dedupeKey?.startsWith('session')
        ? ('session' as const)
        : dedupeKey?.startsWith('stage-exam')
          ? ('stage-exam' as const)
          : isSupportKey(dedupeKey)
            ? ('support' as const)
            : teacherChatOf(dedupeKey)
              ? ('teacher-chat' as const)
              : null,
      /** The support conversation it opens, when it is about one. */
      ticketId: supportTicketOf(dedupeKey),
    }));
  }

  async markAllNotificationsRead(studentId: string): Promise<void> {
    await this.prisma.notification.updateMany({ where: { userId: studentId, readAt: null }, data: { readAt: new Date() } });
  }

  async markNotificationRead(studentId: string, id: string): Promise<void> {
    await this.prisma.notification.updateMany({ where: { id, userId: studentId, readAt: null }, data: { readAt: new Date() } });
  }

  /** The groups of her own section only: a student never sees the other section's links. */
  async supportGroups(studentId: string) {
    const [student, groups] = await Promise.all([
      this.prisma.user.findUniqueOrThrow({ where: { id: studentId }, select: { section: true } }),
      this.settings.get('supportGroups'),
    ]);
    return student.section === 'MEN' ? groups.men : groups.women;
  }

  /** What's showing now for this student's track, circle and supervisor. */
  async announcements(studentId: string) {
    const student = await this.prisma.user.findUniqueOrThrow({
      where: { id: studentId },
      select: {
        trackTemplateId: true,
        memberships: { where: { leftAt: null }, select: { circleId: true } },
      },
    });
    const membership = student.memberships.at(0);
    const now = new Date();
    return this.prisma.announcement.findMany({
      where: {
        kind: 'ANNOUNCEMENT',
        OR: [
          { scope: 'ALL' },
          ...(student.trackTemplateId ? [{ scope: 'TRACK' as const, trackTemplateId: student.trackTemplateId }] : []),
          ...(membership
            ? [
                { scope: 'CIRCLE' as const, circleId: membership.circleId },
                // What the supervisor of the circle's teacher sent her circles.
                { scope: 'SCOPE' as const, supervisor: { supervisedTeachers: { some: { taughtCircles: { some: { id: membership.circleId } } } } } },
              ]
            : []),
        ],
        AND: [
          { OR: [{ startsAt: null }, { startsAt: { lte: now } }] },
          { OR: [{ endsAt: null }, { endsAt: { gt: now } }] },
        ],
      },
      orderBy: { createdAt: 'desc' },
      take: 50,
      select: { id: true, title: true, body: true, startsAt: true, createdAt: true },
    });
  }

  /** What's showing now to anyone, signed in or not: the announcements to everyone the administration marked public. */
  publicAnnouncements() {
    const now = new Date();
    return this.prisma.announcement.findMany({
      where: {
        kind: 'ANNOUNCEMENT',
        scope: 'ALL',
        public: true,
        AND: [
          { OR: [{ startsAt: null }, { startsAt: { lte: now } }] },
          { OR: [{ endsAt: null }, { endsAt: { gt: now } }] },
        ],
      },
      orderBy: { createdAt: 'desc' },
      take: 10,
      select: { id: true, title: true, body: true, startsAt: true, createdAt: true },
    });
  }

  /** The codes of the closed tracks she waits for. */
  async trackWaitlist(studentId: string): Promise<string[]> {
    const rows = await this.prisma.trackWaitlistEntry.findMany({ where: { studentId }, select: { track: { select: { code: true } } } });
    return rows.map(({ track }) => track.code);
  }

  /** Waits for a closed track. She is told when it opens. An open track needs no waiting: she chooses it. */
  async joinTrackWaitlist(studentId: string, code: string): Promise<void> {
    const track = await this.prisma.trackTemplate.findFirst({
      where: { code, active: true, kind: { not: 'REVIEW' } },
      select: { id: true, enrollmentOpen: true },
    });
    if (!track) throw new ApiError(404, 'not_found');
    if (track.enrollmentOpen) throw new ApiError(409, 'track_open');
    await this.prisma.trackWaitlistEntry.upsert({
      where: { studentId_trackTemplateId: { studentId, trackTemplateId: track.id } },
      create: { studentId, trackTemplateId: track.id },
      update: {},
    });
  }

  async leaveTrackWaitlist(studentId: string, code: string): Promise<void> {
    await this.prisma.trackWaitlistEntry.deleteMany({ where: { studentId, track: { code } } });
  }

  badges(studentId: string) {
    return this.badgeService.forStudent(studentId);
  }

  pinBadges(studentId: string, badgeIds: string[]) {
    return this.badgeService.setPins(studentId, badgeIds);
  }

  /** Public settings the app reads at launch, with no account needed. */
  async appConfig() {
    const [features, pledges, pages, packs, translations, signIn, contact, enrollment, appUpdates] = await Promise.all([
      this.settings.get('features'),
      this.settings.get('pledges'),
      this.prisma.infoPage.findMany({ select: { slug: true, title: true, body: true } }),
      this.prisma.languagePack.findMany({ select: { code: true, updatedAt: true } }),
      this.prisma.translation.findMany({ where: { status: 'APPROVED' }, select: { id: true, language: true, source: true, updatedAt: true } }),
      this.settings.get('signIn'),
      this.settings.publicContact(),
      this.settings.get('enrollment'),
      this.settings.get('appUpdates'),
    ]);
    const [registration, admission, circleTimes] = await Promise.all([
      this.settings.get('registration'),
      this.settings.get('admission'),
      this.settings.openCircleTimes(),
    ]);
    const { google, apple } = signIn;
    return {
      languages: { ar: true, en: features.englishEnabled },
      /** When each uploaded interface file last changed, so the app downloads it only when it must. */
      languagePacks: packs,
      /** The approved verse translations the app can read. */
      translations,
      smartRecitation: { enabled: features.smartRecitation, offline: features.smartRecitation && features.offlineRecitation },
      /** Whether the student may write to her circle's teacher in the app. */
      teacherChat: features.teacherChat !== false,
      pledges,
      pages,
      /**
       * The sign-in buttons to show, with the public client ids they need. Null hides a button. Apple's secret key
       * never leaves the server. On the website, Apple needs its services id; in the iPhone app it needs nothing here.
       */
      signIn: {
        google: google.enabled && google.webClientId ? { webClientId: google.webClientId, iosClientId: google.iosClientId } : null,
        apple: apple.enabled ? { servicesId: apple.servicesId } : null,
      },
      /** The WhatsApp and Telegram chats of support and contact, beside «contact support». */
      contact,
      /** The circle times the sign-up form offers. With none, it doesn't ask. */
      circleTimes,
      /** Closed, a new sign-up goes on the waitlist: the sign-up screen says so before she starts. */
      enrollment,
      /** Stopped, no new account can be made, so the apps show the administration's word in place of the sign-up form. */
      registration: { open: !registrationStopped(registration, admission), message: registration.message },
      /** Over-the-air updates and the oldest store build still allowed, as the administration set them. */
      appUpdates,
    };
  }

  /** An interface file the administration uploaded. Null while there is none. */
  async languagePack(code: string) {
    const pack = await this.prisma.languagePack.findUnique({ where: { code }, select: { content: true, updatedAt: true } });
    return pack ?? { content: null, updatedAt: null };
  }

  /** One surah of an approved translation. A file under review or rejected is never served. */
  async translationSurah(id: string, surah: number) {
    const translation = await this.prisma.translation.findFirst({ where: { id, status: 'APPROVED' }, select: { id: true } });
    if (!translation) throw new ApiError(404, 'not_found');
    return this.prisma.translationVerse.findMany({
      where: { translationId: id, surah },
      orderBy: { ayah: 'asc' },
      select: { ayah: true, text: true },
    });
  }

  private async openGateOrThrow(studentId: string, surah: number): Promise<void> {
    const gate = await this.prisma.surahGate.findFirst({ where: { studentId, surah, status: 'PENDING' }, select: { id: true } });
    if (!gate) throw new ApiError(404, 'not_found');
  }
}
