import { Injectable, Logger } from '@nestjs/common';
import { Cron } from '@nestjs/schedule';
import type { StaffActor } from '../auth/staff.decorators.js';
import { ApiError } from '../common/api-error.js';
import { findSurah } from '../common/surahs.js';
import type { Prisma } from '../generated/prisma/client.js';
import type { StudentSection } from '../generated/prisma/enums.js';
import { AuditService } from '../prisma/audit.service.js';
import { PrismaService } from '../prisma/prisma.service.js';
import { NotificationsService } from '../program/notifications.service.js';
import { LiveKitService, type RoomRole } from './livekit.service.js';
import type { LessonDto } from './tadabbur-lessons.schemas.js';

const notFound = () => new ApiError(404, 'not_found');

const MINUTE = 60_000;
/** The "starting soon" notification goes out this long before a lesson. */
const REMIND_BEFORE_MS = 15 * MINUTE;
/** A room nobody ended is closed this long after its planned end. */
const ROOM_GRACE_MS = 2 * 60 * MINUTE;
/** A student may say she attended a link lesson from its start until this long after its end. */
const DECLARE_WINDOW_MS = 7 * 24 * 60 * MINUTE;

const STAFF_ROLES = ['TEACHER', 'SUPERVISOR', 'ADMIN', 'EMPLOYEE'] as const;

/** Who a lesson is for: accepted, active students of its track and section. */
const audienceOf = (lesson: { trackTemplateId: string; section: StudentSection }): Prisma.UserWhereInput => ({
  role: 'STUDENT',
  status: 'ACTIVE',
  admissionStatus: 'ACCEPTED',
  trackTemplateId: lesson.trackTemplateId,
  section: lesson.section,
});

const LESSON_SELECT = {
  id: true,
  surah: true,
  trackTemplateId: true,
  section: true,
  title: true,
  mode: true,
  link: true,
  sheikhId: true,
  scheduledAt: true,
  durationMinutes: true,
  status: true,
  startedAt: true,
  endedAt: true,
  track: { select: { name: true } },
  sheikh: { select: { id: true, fullName: true, role: true } },
  hosts: { select: { user: { select: { id: true, fullName: true, role: true } } } },
} satisfies Prisma.TadabburLessonSelect;

type LessonRow = Prisma.TadabburLessonGetPayload<{ select: typeof LESSON_SELECT }>;

const describe = (lesson: LessonRow) => ({
  id: lesson.id,
  surah: lesson.surah,
  surahName: findSurah(lesson.surah)?.name ?? null,
  trackId: lesson.trackTemplateId,
  trackName: lesson.track.name,
  section: lesson.section,
  title: lesson.title,
  mode: lesson.mode,
  link: lesson.link,
  scheduledAt: lesson.scheduledAt,
  durationMinutes: lesson.durationMinutes,
  status: lesson.status,
  startedAt: lesson.startedAt,
  endedAt: lesson.endedAt,
  sheikh: lesson.sheikh,
  hosts: lesson.hosts.map(({ user }) => user),
});

/** Administration that manages tadabbur content runs every lesson, as its sheikh does. */
const managesContent = (staff: StaffActor) =>
  staff.role === 'ADMIN' || (staff.role === 'EMPLOYEE' && staff.permissions.includes('content.manage'));

@Injectable()
export class TadabburLessonsService {
  private readonly logger = new Logger(TadabburLessonsService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly audit: AuditService,
    private readonly notifications: NotificationsService,
    private readonly livekit: LiveKitService,
  ) {}

  // ---------- Administration ----------

  async listForSurah(surah: number) {
    const lessons = await this.prisma.tadabburLesson.findMany({
      where: { surah },
      orderBy: { scheduledAt: 'desc' },
      select: { ...LESSON_SELECT, _count: { select: { attendance: { where: { OR: [{ joinedAt: { not: null } }, { confirmedAt: { not: null } }] } } } } },
    });
    return lessons.map((lesson) => ({ ...describe(lesson), attended: lesson._count.attendance }));
  }

  /** Everyone who may give or run a lesson. */
  async staffOptions() {
    return this.prisma.user.findMany({
      where: { role: { in: [...STAFF_ROLES] }, status: 'ACTIVE' },
      orderBy: [{ role: 'asc' }, { fullName: 'asc' }],
      select: { id: true, fullName: true, role: true, section: true },
    });
  }

  async create(admin: StaffActor, dto: LessonDto) {
    await this.assertParts(dto);
    const lesson = await this.prisma.tadabburLesson.create({
      data: {
        ...this.fields(dto),
        createdById: admin.id,
        hosts: { create: this.hostIds(dto).map((userId) => ({ userId })) },
      },
      select: LESSON_SELECT,
    });
    await this.audit.record(admin, 'tadabbur.lesson_create', { type: 'tadabbur_lesson', id: lesson.id }, { surah: dto.surah });
    await this.announce(lesson, 'new');
    return describe(lesson);
  }

  async update(admin: StaffActor, id: string, dto: LessonDto) {
    const current = await this.prisma.tadabburLesson.findUnique({ where: { id }, select: { status: true, scheduledAt: true } });
    if (!current) throw notFound();
    if (current.status !== 'SCHEDULED') throw new ApiError(409, 'lesson_not_editable');
    await this.assertParts(dto);
    const lesson = await this.prisma.$transaction(async (tx) => {
      await tx.tadabburLessonHost.deleteMany({ where: { lessonId: id } });
      return tx.tadabburLesson.update({
        where: { id },
        data: {
          ...this.fields(dto),
          // A new time earns a new "starting soon".
          ...(new Date(dto.scheduledAt).getTime() !== current.scheduledAt.getTime() ? { remindedAt: null } : {}),
          hosts: { create: this.hostIds(dto).map((userId) => ({ userId })) },
        },
        select: LESSON_SELECT,
      });
    });
    await this.audit.record(admin, 'tadabbur.lesson_update', { type: 'tadabbur_lesson', id }, { surah: dto.surah });
    if (lesson.scheduledAt.getTime() !== current.scheduledAt.getTime()) await this.announce(lesson, 'moved');
    return describe(lesson);
  }

  async cancel(admin: StaffActor, id: string): Promise<void> {
    const { count } = await this.prisma.tadabburLesson.updateMany({
      where: { id, status: { in: ['SCHEDULED', 'LIVE'] } },
      data: { status: 'CANCELLED', endedAt: new Date() },
    });
    if (count !== 1) throw notFound();
    await this.livekit.close(id);
    await this.audit.record(admin, 'tadabbur.lesson_cancel', { type: 'tadabbur_lesson', id });
    const lesson = await this.prisma.tadabburLesson.findUniqueOrThrow({ where: { id }, select: LESSON_SELECT });
    await this.announce(lesson, 'cancelled');
  }

  private fields(dto: LessonDto) {
    return {
      surah: dto.surah,
      trackTemplateId: dto.trackTemplateId,
      section: dto.section,
      title: dto.title,
      mode: dto.mode,
      link: dto.mode === 'LINK' ? dto.link : null,
      sheikhId: dto.sheikhId,
      scheduledAt: new Date(dto.scheduledAt),
      durationMinutes: dto.durationMinutes,
    };
  }

  /** The sheikh runs the room already, so naming her as a host too adds nothing. */
  private hostIds(dto: LessonDto): string[] {
    return [...new Set(dto.hostIds)].filter((id) => id !== dto.sheikhId);
  }

  private async assertParts(dto: LessonDto): Promise<void> {
    const track = await this.prisma.trackTemplate.findUnique({ where: { id: dto.trackTemplateId }, select: { id: true } });
    if (!track) throw new ApiError(400, 'unknown_track');
    const people = [...new Set([dto.sheikhId, ...dto.hostIds])];
    const staff = await this.prisma.user.count({ where: { id: { in: people }, role: { in: [...STAFF_ROLES] }, status: 'ACTIVE' } });
    if (staff !== people.length) throw new ApiError(400, 'unknown_staff');
  }

  // ---------- The sheikh and the hosts ----------

  /** Lessons this person gives or runs, from a day ago on. Content managers see every lesson. */
  async mine(staff: StaffActor) {
    const since = new Date(Date.now() - 24 * 60 * MINUTE);
    const lessons = await this.prisma.tadabburLesson.findMany({
      where: {
        status: { not: 'CANCELLED' },
        OR: [{ scheduledAt: { gte: since } }, { status: 'LIVE' }],
        ...(managesContent(staff) ? {} : { OR: [{ sheikhId: staff.id }, { hosts: { some: { userId: staff.id } } }] }),
      },
      orderBy: { scheduledAt: 'asc' },
      select: LESSON_SELECT,
    });
    return lessons.map((lesson) => ({ ...describe(lesson), role: this.roleIn(staff, lesson) }));
  }

  /** The lesson with every student it is for: where she is, and whether she attended. */
  async detail(staff: StaffActor, id: string) {
    const lesson = await this.runnable(staff, id);
    const [students, attendance, gates, inRoom] = await Promise.all([
      this.prisma.user.findMany({
        where: audienceOf(lesson),
        orderBy: { fullName: 'asc' },
        select: {
          id: true,
          fullName: true,
          memberships: { where: { leftAt: null }, take: 1, select: { circle: { select: { name: true } } } },
        },
      }),
      this.prisma.tadabburLessonAttendance.findMany({ where: { lessonId: id } }),
      this.prisma.surahGate.findMany({
        where: { surah: lesson.surah, student: audienceOf(lesson) },
        select: { studentId: true, status: true },
      }),
      lesson.mode === 'LIVE' && lesson.status === 'LIVE' ? this.livekit.studentsInRoom(id) : Promise.resolve([]),
    ]);
    return {
      ...describe(lesson),
      role: this.roleIn(staff, lesson),
      students: students.map((student) => {
        const record = attendance.find((item) => item.studentId === student.id);
        return {
          id: student.id,
          name: student.fullName,
          circle: student.memberships[0]?.circle.name ?? null,
          inRoom: inRoom.includes(student.id),
          joinedAt: record?.joinedAt ?? null,
          declaredAt: record?.declaredAt ?? null,
          confirmedAt: record?.confirmedAt ?? null,
          gate: gates.find((gate) => gate.studentId === student.id)?.status ?? null,
        };
      }),
    };
  }

  async start(staff: StaffActor, id: string) {
    const lesson = await this.runnable(staff, id);
    if (lesson.mode !== 'LIVE') throw new ApiError(409, 'not_a_live_lesson');
    if (!this.livekit.enabled) throw new ApiError(503, 'voice_rooms_unavailable');
    if (lesson.status === 'SCHEDULED') {
      await this.prisma.tadabburLesson.updateMany({ where: { id, status: 'SCHEDULED' }, data: { status: 'LIVE', startedAt: new Date() } });
      await this.audit.record(staff, 'tadabbur.lesson_start', { type: 'tadabbur_lesson', id });
      await this.notifyStudents(lesson, null, {
        title: `بدأ درس التدبر: ${lesson.title}`,
        body: '{{ادخل|ادخلي}} الآن إلى الدرس المباشر.',
        dedupeKey: `lesson-live:${id}`,
      });
    } else if (lesson.status !== 'LIVE') {
      throw new ApiError(409, 'lesson_over');
    }
    return this.ticketFor(staff, id);
  }

  /** The host's way back into a room already open, after a reload. */
  async hostTicket(staff: StaffActor, id: string) {
    const lesson = await this.runnable(staff, id);
    if (lesson.mode !== 'LIVE' || lesson.status !== 'LIVE') throw new ApiError(409, 'lesson_not_live');
    return this.ticketFor(staff, id);
  }

  async end(staff: StaffActor, id: string): Promise<void> {
    await this.runnable(staff, id);
    const { count } = await this.prisma.tadabburLesson.updateMany({
      where: { id, status: { in: ['SCHEDULED', 'LIVE'] } },
      data: { status: 'ENDED', endedAt: new Date() },
    });
    if (count === 1) await this.audit.record(staff, 'tadabbur.lesson_end', { type: 'tadabbur_lesson', id });
    await this.livekit.close(id);
  }

  async setSpeaking(staff: StaffActor, id: string, studentId: string, speaking: boolean): Promise<void> {
    await this.liveRoom(staff, id);
    await this.livekit.setSpeaking(id, studentId, speaking);
  }

  async lowerHand(staff: StaffActor, id: string, studentId: string): Promise<void> {
    await this.liveRoom(staff, id);
    await this.livekit.lowerHand(id, studentId);
  }

  /** Every student's microphone is taken. Hosts keep theirs. */
  async muteAll(staff: StaffActor, id: string): Promise<void> {
    await this.liveRoom(staff, id);
    const students = await this.livekit.studentsInRoom(id);
    await Promise.all(students.map((studentId) => this.livekit.setSpeaking(id, studentId, false).catch(() => undefined)));
  }

  async removeFromRoom(staff: StaffActor, id: string, studentId: string): Promise<void> {
    await this.liveRoom(staff, id);
    await this.livekit.remove(id, studentId);
    await this.audit.record(staff, 'tadabbur.lesson_remove', { type: 'student', id: studentId }, { lessonId: id });
  }

  /** To one student, or to every student of the lesson not in the room (or not yet marked) now. */
  async remind(staff: StaffActor, id: string, studentId?: string): Promise<{ sent: number }> {
    const lesson = await this.runnable(staff, id);
    if (lesson.status === 'ENDED' || lesson.status === 'CANCELLED') throw new ApiError(409, 'lesson_over');
    const live = lesson.status === 'LIVE';
    const message = {
      title: live ? `درس التدبر قائم الآن: ${lesson.title}` : `تذكير بدرس التدبر: ${lesson.title}`,
      body: live
        ? '{{نفتقد حضورك|نفتقد حضوركِ}}، {{ادخل|ادخلي}} الآن إلى الدرس.'
        : lesson.mode === 'LINK'
          ? 'لا {{تنس|تنسي}} حضور الدرس في موعده عبر الرابط.'
          : 'لا {{تنس|تنسي}} حضور الدرس المباشر في موعده.',
    };
    if (studentId) {
      const fits = await this.prisma.user.count({ where: { id: studentId, ...audienceOf(lesson) } });
      if (!fits) throw notFound();
      return { sent: await this.notifications.send([studentId], { type: 'GENERAL', ...message }) };
    }
    const present = live ? await this.livekit.studentsInRoom(id) : [];
    return { sent: await this.notifyStudents(lesson, present, message) };
  }

  /** For a link lesson the student said she attended, or one the host saw there herself. */
  async confirm(staff: StaffActor, id: string, studentId: string): Promise<void> {
    const lesson = await this.runnable(staff, id);
    const fits = await this.prisma.user.count({ where: { id: studentId, ...audienceOf(lesson) } });
    if (!fits) throw notFound();
    const now = new Date();
    await this.prisma.tadabburLessonAttendance.upsert({
      where: { lessonId_studentId: { lessonId: id, studentId } },
      create: { lessonId: id, studentId, declaredAt: now, confirmedAt: now, confirmedById: staff.id },
      update: { confirmedAt: now, confirmedById: staff.id },
    });
    await this.markGate(studentId, lesson.surah, now, true);
    await this.audit.record(staff, 'tadabbur.lesson_confirm', { type: 'student', id: studentId }, { lessonId: id });
  }

  /** She says she attended but wasn't seen: the declaration is undone and she hears why. */
  async reject(staff: StaffActor, id: string, studentId: string): Promise<void> {
    const lesson = await this.runnable(staff, id);
    const { count } = await this.prisma.tadabburLessonAttendance.updateMany({
      where: { lessonId: id, studentId, joinedAt: null },
      data: { declaredAt: null, confirmedAt: null, confirmedById: null },
    });
    if (count !== 1) throw notFound();
    await this.prisma.surahGate.updateMany({
      where: { studentId, surah: lesson.surah, status: 'PENDING' },
      data: { lessonAttendedAt: null, lessonConfirmedAt: null },
    });
    await this.notifications.send([studentId], {
      type: 'EVALUATION',
      title: 'لم يتأكد حضورك لدرس التدبر',
      body: `لم {{يتأكد حضورك|يتأكد حضوركِ}} لدرس «${lesson.title}». يرجى حضور الدرس ثم تأكيد ذلك من جديد.`,
    });
    await this.audit.record(staff, 'tadabbur.lesson_reject', { type: 'student', id: studentId }, { lessonId: id });
  }

  private roleIn(staff: StaffActor, lesson: LessonRow): 'SHEIKH' | 'HOST' | 'ADMIN' {
    if (lesson.sheikhId === staff.id) return 'SHEIKH';
    if (lesson.hosts.some(({ user }) => user.id === staff.id)) return 'HOST';
    return 'ADMIN';
  }

  private async runnable(staff: StaffActor, id: string): Promise<LessonRow> {
    const lesson = await this.prisma.tadabburLesson.findUnique({ where: { id }, select: LESSON_SELECT });
    if (!lesson) throw notFound();
    const runs = lesson.sheikhId === staff.id || lesson.hosts.some(({ user }) => user.id === staff.id) || managesContent(staff);
    if (!runs) throw notFound();
    return lesson;
  }

  private async liveRoom(staff: StaffActor, id: string): Promise<LessonRow> {
    const lesson = await this.runnable(staff, id);
    if (lesson.mode !== 'LIVE' || lesson.status !== 'LIVE') throw new ApiError(409, 'lesson_not_live');
    return lesson;
  }

  private async ticketFor(staff: StaffActor, id: string) {
    const lesson = await this.prisma.tadabburLesson.findUniqueOrThrow({ where: { id }, select: LESSON_SELECT });
    const person = await this.prisma.user.findUniqueOrThrow({ where: { id: staff.id }, select: { fullName: true } });
    const role: RoomRole = lesson.sheikhId === staff.id ? 'SHEIKH' : 'HOST';
    return this.livekit.ticket(id, { id: staff.id, name: person.fullName, role });
  }

  // ---------- Students ----------

  /** Her track's lessons that are coming, live, or recent enough to still say she attended. */
  async forStudent(studentId: string) {
    const student = await this.prisma.user.findUnique({ where: { id: studentId }, select: { trackTemplateId: true, section: true } });
    if (!student?.trackTemplateId) return [];
    const since = new Date(Date.now() - DECLARE_WINDOW_MS);
    const lessons = await this.prisma.tadabburLesson.findMany({
      where: {
        trackTemplateId: student.trackTemplateId,
        section: student.section,
        status: { not: 'CANCELLED' },
        OR: [{ scheduledAt: { gte: since } }, { status: 'LIVE' }],
      },
      orderBy: { scheduledAt: 'asc' },
      select: { ...LESSON_SELECT, attendance: { where: { studentId }, select: { joinedAt: true, declaredAt: true, confirmedAt: true } } },
    });
    return lessons.map((lesson) => {
      const record = lesson.attendance[0];
      return {
        id: lesson.id,
        surah: lesson.surah,
        surahName: findSurah(lesson.surah)?.name ?? null,
        title: lesson.title,
        mode: lesson.mode,
        // The link is shown from a little before the lesson, so it isn't passed around days ahead.
        link: lesson.mode === 'LINK' && lesson.scheduledAt.getTime() - Date.now() <= 60 * MINUTE ? lesson.link : null,
        scheduledAt: lesson.scheduledAt,
        durationMinutes: lesson.durationMinutes,
        status: lesson.status,
        sheikh: lesson.sheikh?.fullName ?? null,
        attended: Boolean(record?.joinedAt || record?.declaredAt),
        confirmed: Boolean(record?.joinedAt || record?.confirmedAt),
      };
    });
  }

  /** Entering the room is her attendance: it counts toward the gate at once, with no one to confirm it. */
  async join(studentId: string, id: string) {
    const lesson = await this.studentLesson(studentId, id);
    if (lesson.mode !== 'LIVE') throw new ApiError(409, 'not_a_live_lesson');
    if (lesson.status !== 'LIVE') throw new ApiError(409, lesson.status === 'SCHEDULED' ? 'lesson_not_started' : 'lesson_over');
    const ticket = await this.livekit.ticket(id, { id: studentId, name: lesson.studentName, role: 'STUDENT' });
    const now = new Date();
    await this.prisma.tadabburLessonAttendance.upsert({
      where: { lessonId_studentId: { lessonId: id, studentId } },
      create: { lessonId: id, studentId, joinedAt: now },
      update: {},
    });
    await this.prisma.tadabburLessonAttendance.updateMany({ where: { lessonId: id, studentId, joinedAt: null }, data: { joinedAt: now } });
    await this.markGate(studentId, lesson.surah, now, true);
    return { ...ticket, title: lesson.title };
  }

  /** For a lesson on an outside link: her word, for the lesson's staff or her teacher to confirm. */
  async declare(studentId: string, id: string): Promise<void> {
    const lesson = await this.studentLesson(studentId, id);
    if (lesson.mode !== 'LINK') throw new ApiError(409, 'not_a_link_lesson');
    if (lesson.status === 'CANCELLED') throw new ApiError(409, 'lesson_over');
    if (lesson.scheduledAt.getTime() > Date.now()) throw new ApiError(409, 'lesson_not_started');
    const now = new Date();
    await this.prisma.tadabburLessonAttendance.upsert({
      where: { lessonId_studentId: { lessonId: id, studentId } },
      create: { lessonId: id, studentId, declaredAt: now },
      update: { declaredAt: now },
    });
    await this.markGate(studentId, lesson.surah, now, false);
  }

  private async studentLesson(studentId: string, id: string) {
    const [lesson, student] = await Promise.all([
      this.prisma.tadabburLesson.findUnique({ where: { id }, select: LESSON_SELECT }),
      this.prisma.user.findUnique({ where: { id: studentId }, select: { fullName: true, trackTemplateId: true, section: true } }),
    ]);
    if (!lesson || !student || student.trackTemplateId !== lesson.trackTemplateId || student.section !== lesson.section) throw notFound();
    return { ...lesson, studentName: student.fullName };
  }

  /**
   * Her surah's gate takes the attendance. A gate not open yet takes it when it opens (see PlanService), from
   * the attendance kept here.
   */
  private async markGate(studentId: string, surah: number, at: Date, confirmed: boolean): Promise<void> {
    await this.prisma.surahGate.updateMany({
      where: { studentId, surah, status: 'PENDING', lessonAttendedAt: null },
      data: { lessonAttendedAt: at },
    });
    if (confirmed) {
      await this.prisma.surahGate.updateMany({
        where: { studentId, surah, status: 'PENDING', lessonConfirmedAt: null },
        data: { lessonConfirmedAt: at },
      });
    }
  }

  // ---------- Notifications and clean-up ----------

  private async announce(lesson: LessonRow, what: 'new' | 'moved' | 'cancelled'): Promise<void> {
    const when = lesson.scheduledAt.toLocaleString('ar-SA', {
      timeZone: 'Asia/Riyadh',
      weekday: 'long',
      day: 'numeric',
      month: 'long',
      hour: 'numeric',
      minute: '2-digit',
    });
    const sheikh = lesson.sheikh ? ` مع ${lesson.sheikh.fullName}` : '';
    const message =
      what === 'new'
        ? { title: `درس تدبر جديد: ${lesson.title}`, body: `سورة ${findSurah(lesson.surah)?.name ?? lesson.surah}${sheikh}، ${when}.` }
        : what === 'moved'
          ? { title: `تغيّر موعد درس التدبر: ${lesson.title}`, body: `الموعد الجديد ${when}.` }
          : { title: `أُلغي درس التدبر: ${lesson.title}`, body: `أُلغي الدرس الذي كان موعده ${when}.` };
    await this.notifyStudents(lesson, null, message);
    if (what !== 'cancelled') {
      const staff = [lesson.sheikhId, ...lesson.hosts.map(({ user }) => user.id)].filter((id): id is string => Boolean(id));
      await this.notifications.send(staff, {
        type: 'GENERAL',
        title: what === 'new' ? `{{أُسند إليك|أُسند إليكِ}} درس تدبر: ${lesson.title}` : message.title,
        body: `${lesson.track.name}، ${when}.`,
      });
    }
  }

  private async notifyStudents(
    lesson: { trackTemplateId: string; section: StudentSection },
    except: string[] | null,
    message: { title: string; body: string; dedupeKey?: string },
  ): Promise<number> {
    const students = await this.prisma.user.findMany({
      where: { ...audienceOf(lesson), ...(except?.length ? { id: { notIn: except } } : {}) },
      select: { id: true },
    });
    return this.notifications.send(
      students.map(({ id }) => id),
      { type: 'GENERAL', ...message },
    );
  }

  @Cron('* * * * *')
  async tick(now = new Date()): Promise<void> {
    try {
      const soon = await this.prisma.tadabburLesson.findMany({
        where: { status: 'SCHEDULED', remindedAt: null, scheduledAt: { gt: now, lte: new Date(now.getTime() + REMIND_BEFORE_MS) } },
        select: LESSON_SELECT,
      });
      for (const lesson of soon) {
        const { count } = await this.prisma.tadabburLesson.updateMany({ where: { id: lesson.id, remindedAt: null }, data: { remindedAt: now } });
        if (count !== 1) continue;
        await this.notifyStudents(lesson, null, {
          title: `يبدأ درس التدبر قريبًا: ${lesson.title}`,
          body: lesson.mode === 'LINK' ? 'رابط الدرس متاح الآن في صفحة التدبر.' : 'يبدأ الدرس المباشر بعد قليل في التطبيق.',
          dedupeKey: `lesson-soon:${lesson.id}`,
        });
      }

      // A link lesson ends with its time. A room someone forgot to end closes after a grace period.
      const open = await this.prisma.tadabburLesson.findMany({
        where: { status: { in: ['SCHEDULED', 'LIVE'] }, scheduledAt: { lt: now } },
        select: { id: true, mode: true, scheduledAt: true, durationMinutes: true },
      });
      for (const lesson of open) {
        const end = lesson.scheduledAt.getTime() + lesson.durationMinutes * MINUTE + (lesson.mode === 'LIVE' ? ROOM_GRACE_MS : 0);
        if (end >= now.getTime()) continue;
        await this.prisma.tadabburLesson.updateMany({
          where: { id: lesson.id, status: { in: ['SCHEDULED', 'LIVE'] } },
          data: { status: 'ENDED', endedAt: now },
        });
        if (lesson.mode === 'LIVE') await this.livekit.close(lesson.id);
      }
    } catch (error) {
      this.logger.error(`Tadabbur lesson upkeep failed: ${(error as Error).message}`);
    }
  }
}
