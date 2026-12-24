import { Injectable } from '@nestjs/common';
import { Cron } from '@nestjs/schedule';
import type { StaffActor } from '../auth/staff.decorators.js';
import { ApiError } from '../common/api-error.js';
import { Prisma } from '../generated/prisma/client.js';
import type { CorrectionAudience, StudentSection as Section } from '../generated/prisma/enums.js';
import { AuditService } from '../prisma/audit.service.js';
import { PrismaService } from '../prisma/prisma.service.js';
import { NotificationsService } from '../program/notifications.service.js';
import { CircleVoiceService } from '../voice/circle-voice.service.js';
import { CLASS_OPENS_EARLY_MS, classLessonId, type ClassTeacher, classTimes, openableTime, teacherOfClass, teacherTakesClass, type WeeklyClass, weeklyClassesOf } from '../program/weekly-classes.js';
import type { AddCorrectionParticipantsDto, CreateCorrectionSessionDto } from './teacher.schemas.js';

/** Up to two minutes in the past, for a clock a little behind. */
const SCHEDULE_GRACE_MS = 2 * 60 * 1000;

const notFound = () => new ApiError(404, 'not_found');
const noQueue = () => new ApiError(409, 'correction_no_queue');

/** A public lesson shows from a while before it is due, and for a while after its time if it hasn't started. */
const PUBLIC_AHEAD_MS = 30 * 24 * 60 * 60 * 1000;
const PUBLIC_LATE_MS = 3 * 60 * 60 * 1000;

/** Before a weekly class, its teacher and the track's students are reminded once. */
const CLASS_NOTICE_MS = 60 * 60 * 1000;

interface ClassTrack {
  id: string;
  name: string;
  classes: WeeklyClass[];
  teachers: ClassTeacher[];
}

/** The students a correction teacher holds sessions for: accepted, active, of her section and of the track. */
const trackStudents = (trackId: string | { in: string[] }, section: Section) =>
  ({
    role: 'STUDENT',
    status: 'ACTIVE',
    section,
    admissionStatus: 'ACCEPTED',
    trackTemplateId: trackId,
  }) satisfies Prisma.UserWhereInput;

/** When a weekly class's session is due to end. Null for any other lesson, or a class since removed. */
const classEnd = (tracks: ClassTrack[], classId: string | null, startsAt: Date): Date | null => {
  const weeklyClass = classId ? tracks.flatMap(({ classes }) => classes).find(({ id }) => id === classId) : undefined;
  return weeklyClass ? new Date(startsAt.getTime() + weeklyClass.minutes * 60_000) : null;
};

type Participant = { studentId: string; circleId: string | null };

/**
 * غرفة تصحيح التلاوة, for correction teachers only: the administration gives a teacher the tracks she corrects,
 * and her sessions take their students. A session is for the whole track, for some of its circles or for students
 * she picks; it runs with no queue, a queue of students, a queue of circles, or with one student alone. Outside the
 * memorization tracks, so it touches no plan and no attendance.
 */
@Injectable()
export class CorrectionService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly circleVoice: CircleVoiceService,
    private readonly notifications: NotificationsService,
    private readonly audit: AuditService,
  ) {}

  // ---------- درس التلاوة العام ----------

  /** The public lessons coming or running, for anyone with the app: the days and times they are given. */
  async publicLessons() {
    const lessons = await this.prisma.liveSession.findMany({
      where: {
        kind: 'CORRECTION',
        correctionAudience: 'PUBLIC',
        OR: [{ status: 'IN_PROGRESS' }, { status: 'SCHEDULED', scheduledAt: { gte: new Date(Date.now() - PUBLIC_LATE_MS), lte: new Date(Date.now() + PUBLIC_AHEAD_MS) } }],
      },
      orderBy: [{ status: 'asc' }, { scheduledAt: 'asc' }],
      take: 50,
      select: { id: true, title: true, scheduledAt: true, status: true, weeklyClassId: true, teacher: { select: { fullName: true, section: true } } },
    });
    const tracks = await this.classTracks();
    const opened = lessons.map(({ teacher, weeklyClassId, ...lesson }) => ({
      ...lesson,
      teacherName: teacher?.fullName ?? null,
      /** Who it is given to: a men's teacher's lesson, or a women's. */
      section: teacher?.section ?? null,
      /** When it is due to end, for a weekly class. Null for a lesson its teacher scheduled herself. */
      endsAt: classEnd(tracks, weeklyClassId, lesson.scheduledAt),
      weekly: weeklyClassId !== null,
    }));
    const coming = await this.comingClasses(tracks);
    return [
      ...opened.filter(({ status }) => status === 'IN_PROGRESS'),
      ...[...opened.filter(({ status }) => status !== 'IN_PROGRESS'), ...coming].sort((a, b) => a.scheduledAt.getTime() - b.scheduledAt.getTime()),
    ];
  }

  // ---------- الحصص الأسبوعية ----------

  /** The correction tracks running now, with their week of classes and the teachers who may give them. */
  private async classTracks(trackIds?: string[]): Promise<ClassTrack[]> {
    const tracks = await this.prisma.trackTemplate.findMany({
      where: { kind: 'CORRECTION', active: true, enrollmentOpen: true, ...(trackIds ? { id: { in: trackIds } } : {}) },
      select: {
        id: true,
        name: true,
        weeklyClasses: true,
        correctionTeachers: { where: { teacher: { status: 'ACTIVE' } }, select: { teacher: { select: { id: true, fullName: true, section: true } } } },
      },
    });
    return tracks.flatMap(({ weeklyClasses, correctionTeachers, ...track }) => {
      const classes = weeklyClassesOf(weeklyClasses);
      return classes.length > 0 ? [{ ...track, classes, teachers: correctionTeachers.map(({ teacher }) => teacher) }] : [];
    });
  }

  /** The sessions opened for these times, by class and time. */
  private async classSessions(times: { weeklyClass: WeeklyClass; startsAt: Date }[]) {
    const sessions =
      times.length === 0
        ? []
        : await this.prisma.liveSession.findMany({
            where: { OR: times.map(({ weeklyClass, startsAt }) => ({ weeklyClassId: weeklyClass.id, scheduledAt: startsAt })) },
            select: { id: true, weeklyClassId: true, scheduledAt: true, status: true, teacherId: true },
          });
    return new Map(sessions.map((session) => [`${session.weeklyClassId}:${session.scheduledAt.getTime()}`, session]));
  }

  /** The week's classes not opened yet, as public lessons still to come. */
  private async comingClasses(tracks: ClassTrack[]) {
    const times = tracks.flatMap((track) => classTimes(track.classes).map((time) => ({ ...time, track })));
    const sessions = await this.classSessions(times);
    return times
      .filter(({ weeklyClass, startsAt }) => !sessions.has(`${weeklyClass.id}:${startsAt.getTime()}`))
      .map(({ weeklyClass, startsAt, endsAt, track }) => {
        const teacher = teacherOfClass(weeklyClass, track.teachers);
        return {
          id: classLessonId(weeklyClass, startsAt),
          title: weeklyClass.title || track.name,
          scheduledAt: startsAt,
          status: 'SCHEDULED' as const,
          teacherName: teacher?.fullName ?? null,
          section: teacher?.section ?? weeklyClass.section,
          endsAt,
          weekly: true,
        };
      });
  }

  /** The coming week's classes she may open, each with when it opens and the session already opened for it. */
  async weekClasses(teacher: StaffActor) {
    const { section, trackIds } = await this.teacherOrThrow(teacher);
    const me: ClassTeacher = { id: teacher.id, fullName: '', section };
    const times = (await this.classTracks(trackIds)).flatMap((track) =>
      classTimes(track.classes.filter((row) => teacherTakesClass(row, me, track.teachers))).map((time) => ({ ...time, track })),
    );
    const sessions = await this.classSessions(times);
    const now = Date.now();
    return times
      .sort((a, b) => a.startsAt.getTime() - b.startsAt.getTime())
      .map(({ weeklyClass, startsAt, endsAt, track }) => {
        const session = sessions.get(`${weeklyClass.id}:${startsAt.getTime()}`);
        const opensAt = new Date(startsAt.getTime() - CLASS_OPENS_EARLY_MS);
        return {
          id: weeklyClass.id,
          title: weeklyClass.title || track.name,
          track: { id: track.id, name: track.name },
          section: weeklyClass.section,
          startsAt,
          endsAt,
          opensAt,
          canOpen: !session && opensAt.getTime() <= now,
          /** Her own session of this class, once opened. */
          sessionId: session?.teacherId === teacher.id ? session.id : null,
          status: session?.status ?? null,
          /** Another teacher opened it. */
          taken: session !== undefined && session.teacherId !== teacher.id,
        };
      });
  }

  /**
   * The session of a weekly class at its time, made as its teacher opens it: a public lesson, one for each time of
   * the class. Returns whether it still has to start, since opening again returns to the same session.
   */
  async openClass(teacher: StaffActor, classId: string): Promise<{ id: string; start: boolean }> {
    const { section, trackIds } = await this.teacherOrThrow(teacher);
    const track = (await this.classTracks(trackIds)).find(({ classes }) => classes.some(({ id }) => id === classId));
    const weeklyClass = track?.classes.find(({ id }) => id === classId);
    if (!track || !weeklyClass) throw notFound();
    if (!teacherTakesClass(weeklyClass, { id: teacher.id, fullName: '', section }, track.teachers)) throw new ApiError(403, 'class_not_yours');
    const time = openableTime(weeklyClass);
    if (!time) throw new ApiError(409, 'class_not_now');

    const at = { weeklyClassId: classId, scheduledAt: time.startsAt };
    const existing = await this.prisma.liveSession.findFirst({ where: at, select: { id: true, status: true, teacherId: true } });
    if (existing) {
      if (existing.teacherId !== teacher.id) throw new ApiError(409, 'class_already_open');
      if (existing.status !== 'SCHEDULED' && existing.status !== 'IN_PROGRESS') throw new ApiError(409, 'lesson_over');
      return { id: existing.id, start: existing.status === 'SCHEDULED' };
    }
    try {
      const { id } = await this.prisma.liveSession.create({
        data: {
          ...at,
          kind: 'CORRECTION',
          title: weeklyClass.title || track.name,
          teacherId: teacher.id,
          trackTemplateId: track.id,
          correctionMode: 'GROUP',
          correctionAudience: 'PUBLIC',
        },
        select: { id: true },
      });
      await this.audit.record(teacher, 'correction.open_class', { type: 'session', id }, { classId });
      return { id, start: true };
    } catch (error) {
      // Two teachers opened it together: the first has it.
      if (error instanceof Prisma.PrismaClientKnownRequestError && error.code === 'P2002') throw new ApiError(409, 'class_already_open');
      throw error;
    }
  }

  /** The track's own students hear that the class is open. Everyone else sees it in the app. */
  async classOpened(sessionId: string): Promise<void> {
    const session = await this.prisma.liveSession.findUniqueOrThrow({
      where: { id: sessionId },
      select: { title: true, trackTemplateId: true, teacher: { select: { section: true } } },
    });
    if (!session.trackTemplateId || !session.teacher) return;
    await this.notifications.send(await this.studentsOf(session.trackTemplateId, session.teacher.section), {
      type: 'GENERAL',
      title: 'بدأت حصة تصحيح التلاوة',
      body: `${session.title}. {{ادخل|ادخلي}} الآن من «درس التلاوة».`,
      dedupeKey: `session-start:${sessionId}`,
    });
  }

  private async studentsOf(trackId: string, section: Section | null): Promise<string[]> {
    const students = await this.prisma.user.findMany({
      where: { ...trackStudents(trackId, section ?? 'WOMEN'), section: section ?? undefined },
      select: { id: true },
    });
    return students.map(({ id }) => id);
  }

  /** An hour before each class, once: to its teacher, or to all who may open it, and to the track's students. */
  @Cron('*/5 * * * *')
  async remindClasses(): Promise<void> {
    const now = Date.now();
    for (const track of await this.classTracks()) {
      for (const { weeklyClass, startsAt } of classTimes(track.classes)) {
        const wait = startsAt.getTime() - now;
        if (wait <= 0 || wait > CLASS_NOTICE_MS) continue;
        const title = weeklyClass.title || track.name;
        const dedupeKey = `class-soon:${weeklyClass.id}:${startsAt.getTime()}`;
        const teachers = track.teachers.filter((teacher) => teacherTakesClass(weeklyClass, teacher, track.teachers));
        const section = teacherOfClass(weeklyClass, track.teachers)?.section ?? weeklyClass.section;
        await this.notifications.send(teachers.map(({ id }) => id), {
          type: 'GENERAL',
          title: 'تقترب حصة تصحيح التلاوة',
          body: `خلال ساعة: ${title}. {{افتحها|افتحيها}} في موعدها من «غرفة تصحيح التلاوة».`,
          dedupeKey,
        });
        await this.notifications.send(await this.studentsOf(track.id, section), {
          type: 'GENERAL',
          title: 'تقترب حصة تصحيح التلاوة',
          body: `خلال ساعة: ${title}. يظهر زر الدخول في «درس التلاوة» حين تبدأ.`,
          dedupeKey,
        });
      }
    }
  }

  /** A ticket into a public lesson while it runs, by the name given. Everyone may speak, as in a call. */
  async publicTicket(sessionId: string, name: string) {
    const lesson = await this.prisma.liveSession.findFirst({
      where: { id: sessionId, kind: 'CORRECTION', correctionAudience: 'PUBLIC' },
      select: { title: true, status: true },
    });
    if (!lesson) throw notFound();
    if (lesson.status !== 'IN_PROGRESS') throw new ApiError(409, lesson.status === 'SCHEDULED' ? 'session_not_live' : 'lesson_over');
    return { ...(await this.circleVoice.ticketForGuest(sessionId, name)), title: lesson.title };
  }

  /** Her tracks and her section. A teacher with no tracks is not a correction teacher. */
  async teacherOrThrow(teacher: StaffActor) {
    const user = await this.prisma.user.findUniqueOrThrow({
      where: { id: teacher.id },
      select: { section: true, correctionTracks: { select: { trackTemplateId: true } } },
    });
    const trackIds = user.correctionTracks.map(({ trackTemplateId }) => trackTemplateId);
    if (trackIds.length === 0) throw new ApiError(403, 'not_correction_teacher');
    return { section: user.section, trackIds };
  }

  /** Everything she may schedule a session for: her tracks, their circles and their students. */
  async scope(teacher: StaffActor) {
    const { section, trackIds } = await this.teacherOrThrow(teacher);
    const [tracks, students] = await Promise.all([
      this.prisma.trackTemplate.findMany({
        where: { id: { in: trackIds } },
        orderBy: [{ position: { sort: 'asc', nulls: 'last' } }, { name: 'asc' }],
        select: { id: true, name: true, kind: true },
      }),
      this.prisma.user.findMany({
        where: trackStudents({ in: trackIds }, section),
        orderBy: { fullName: 'asc' },
        select: {
          id: true,
          fullName: true,
          trackTemplateId: true,
          memberships: { where: { leftAt: null }, take: 1, select: { circle: { select: { id: true, name: true, archivedAt: true } } } },
        },
      }),
    ]);

    // The circles are those its students are in, whichever track the circle itself presents.
    const circles = new Map<string, { id: string; name: string; trackId: string; students: number }>();
    const rows = students.map((student) => {
      const circle = student.memberships[0]?.circle;
      const live = circle && !circle.archivedAt ? circle : null;
      if (live) {
        const key = `${student.trackTemplateId}:${live.id}`;
        const row = circles.get(key) ?? { id: live.id, name: live.name, trackId: student.trackTemplateId!, students: 0 };
        row.students += 1;
        circles.set(key, row);
      }
      return { id: student.id, name: student.fullName, trackId: student.trackTemplateId!, circle: live && { id: live.id, name: live.name } };
    });
    return {
      tracks: tracks.map((track) => ({ ...track, students: rows.filter(({ trackId }) => trackId === track.id).length })),
      circles: [...circles.values()].sort((a, b) => a.name.localeCompare(b.name, 'ar')),
      students: rows,
    };
  }

  async createSession(teacher: StaffActor, dto: CreateCorrectionSessionDto) {
    const scheduledAt = new Date(dto.scheduledAt);
    if (scheduledAt.getTime() < Date.now() - SCHEDULE_GRACE_MS) throw new ApiError(400, 'scheduled_in_past');
    const { section, trackIds } = await this.teacherOrThrow(teacher);
    if (!trackIds.includes(dto.trackId)) throw new ApiError(403, 'not_correction_track');

    if (dto.audience === 'PUBLIC') {
      const lesson = await this.prisma.liveSession.create({
        data: { kind: 'CORRECTION', title: dto.title, scheduledAt, teacherId: teacher.id, trackTemplateId: dto.trackId, correctionMode: 'GROUP', correctionAudience: 'PUBLIC' },
        select: { id: true },
      });
      await this.audit.record(teacher, 'correction.schedule', { type: 'session', id: lesson.id }, { mode: 'GROUP', audience: 'PUBLIC' });
      return lesson;
    }
    const participants = await this.resolve(dto.trackId, section, dto.audience, dto.circleIds, dto.studentIds);
    if (participants.length === 0) throw new ApiError(409, 'correction_no_students');
    if (dto.studentIds && participants.length !== new Set(dto.studentIds).size) throw new ApiError(409, 'student_not_in_track');
    // A circle queue goes by circles, so its students must be in one.
    const queued = dto.mode === 'CIRCLE_QUEUE' ? participants.filter(({ circleId }) => circleId) : participants;
    if (queued.length === 0) throw new ApiError(409, 'correction_no_circles');

    const single = dto.mode === 'SINGLE' ? participants[0] : null;
    const session = await this.prisma.liveSession.create({
      data: {
        kind: 'CORRECTION',
        title: dto.title,
        scheduledAt,
        teacherId: teacher.id,
        trackTemplateId: dto.trackId,
        correctionMode: dto.mode,
        correctionAudience: dto.audience,
        // One student has her own voice room, as a recitation session does.
        studentId: single?.studentId ?? null,
        circleId: single?.circleId ?? null,
      },
      select: { id: true },
    });
    if (!single) await this.addTurns(session.id, queued, dto.mode === 'CIRCLE_QUEUE', dto.circleIds);
    await this.audit.record(teacher, 'correction.schedule', { type: 'session', id: session.id }, { mode: dto.mode, audience: dto.audience });
    return session;
  }

  /** More circles or students, before the session or while it runs. They go to the end of the queue. */
  async addParticipants(teacher: StaffActor, sessionId: string, dto: AddCorrectionParticipantsDto) {
    const session = await this.ownSession(teacher, sessionId);
    if (session.status !== 'SCHEDULED' && session.status !== 'IN_PROGRESS') throw new ApiError(409, 'invalid_session_state');
    if (session.correctionMode === 'SINGLE' || !session.trackTemplateId || session.correctionAudience === 'PUBLIC') throw noQueue();
    const { section } = await this.teacherOrThrow(teacher);
    const found = [
      ...(dto.circleIds ? await this.resolve(session.trackTemplateId, section, 'CIRCLES', dto.circleIds) : []),
      ...(dto.studentIds ? await this.resolve(session.trackTemplateId, section, 'STUDENTS', undefined, dto.studentIds) : []),
    ];
    const circleQueue = session.correctionMode === 'CIRCLE_QUEUE';
    const participants = circleQueue ? found.filter(({ circleId }) => circleId) : found;
    if (participants.length === 0) throw new ApiError(409, 'correction_no_students');
    // Students picked one by one make the session a session of picked students from now on.
    if (dto.studentIds && session.correctionAudience !== 'STUDENTS') {
      await this.prisma.liveSession.update({ where: { id: sessionId }, data: { correctionAudience: 'STUDENTS' } });
    } else if (dto.circleIds && session.correctionAudience === 'TRACK') {
      await this.prisma.liveSession.update({ where: { id: sessionId }, data: { correctionAudience: 'CIRCLES' } });
    }
    const added = await this.addTurns(sessionId, participants, circleQueue, dto.circleIds);
    if (session.status === 'IN_PROGRESS' && added.length > 0) {
      await this.notifications.send(added, {
        type: 'GENERAL',
        title: 'جلسة تصحيح التلاوة جارية الآن',
        body: `${session.title}. {{ادخل|ادخلي}} الجلسة من «حلقتي».`,
        dedupeKey: `session-start:${sessionId}`,
      });
      await this.circleVoice.syncCorrection(sessionId);
    }
    return { added: added.length };
  }

  /** The teacher's whole view: the circles and students, their places, and who is in the room now. */
  async room(teacher: StaffActor, sessionId: string) {
    const session = await this.ownSession(teacher, sessionId);
    const [turns, circles, present] = await Promise.all([
      this.prisma.correctionTurn.findMany({
        where: { sessionId },
        orderBy: { position: 'asc' },
        select: {
          id: true,
          position: true,
          status: true,
          joinedAt: true,
          startedAt: true,
          endedAt: true,
          student: { select: { id: true, fullName: true } },
          circle: { select: { id: true, name: true } },
        },
      }),
      this.prisma.correctionCircle.findMany({
        where: { sessionId },
        orderBy: { position: 'asc' },
        select: { id: true, position: true, status: true, startedAt: true, endedAt: true, circle: { select: { id: true, name: true } } },
      }),
      session.status === 'IN_PROGRESS' ? this.circleVoice.present(sessionId) : new Set<string>(),
    ]);
    return {
      mode: session.correctionMode,
      audience: session.correctionAudience,
      track: session.trackTemplate,
      turns: turns.map(({ student, circle, ...turn }) => ({
        ...turn,
        student: { id: student.id, name: student.fullName },
        circle,
        online: present.has(student.id),
      })),
      circles: circles.map(({ circle, ...row }) => ({
        ...row,
        circle,
        students: turns.filter((turn) => turn.circle?.id === circle.id).length,
        online: turns.filter((turn) => turn.circle?.id === circle.id && present.has(turn.student.id)).length,
      })),
    };
  }

  /** A new order for the students' queue, or the circles'. */
  async reorder(teacher: StaffActor, sessionId: string, ids: string[], of: 'turns' | 'circles'): Promise<void> {
    const session = await this.liveOrScheduled(teacher, sessionId);
    if (of === 'turns' && session.correctionMode !== 'STUDENT_QUEUE') throw noQueue();
    if (of === 'circles' && session.correctionMode !== 'CIRCLE_QUEUE') throw noQueue();
    const rows =
      of === 'turns'
        ? await this.prisma.correctionTurn.findMany({ where: { sessionId }, select: { id: true } })
        : await this.prisma.correctionCircle.findMany({ where: { sessionId }, select: { id: true } });
    if (ids.length !== rows.length || new Set(ids).size !== rows.length || ids.some((id) => !rows.some((row) => row.id === id))) {
      throw new ApiError(400, 'invalid_order');
    }
    await this.prisma.$transaction(
      ids.map((id, index) =>
        of === 'turns'
          ? this.prisma.correctionTurn.update({ where: { id }, data: { position: index + 1 } })
          : this.prisma.correctionCircle.update({ where: { id }, data: { position: index + 1 } }),
      ),
    );
    if (session.status === 'IN_PROGRESS') await this.circleVoice.syncCorrection(sessionId);
  }

  /** Gives the turn to this student: she may speak, and whoever spoke before her is done. */
  async activateTurn(teacher: StaffActor, sessionId: string, turnId: string): Promise<void> {
    const session = await this.live(teacher, sessionId);
    if (session.correctionMode !== 'STUDENT_QUEUE') throw noQueue();
    const turn = await this.prisma.correctionTurn.findFirst({ where: { id: turnId, sessionId }, select: { id: true, studentId: true } });
    if (!turn) throw notFound();
    const now = new Date();
    await this.prisma.$transaction([
      this.prisma.correctionTurn.updateMany({ where: { sessionId, status: 'ACTIVE' }, data: { status: 'DONE', endedAt: now } }),
      this.prisma.correctionTurn.update({ where: { id: turn.id }, data: { status: 'ACTIVE', startedAt: now, endedAt: null } }),
    ]);
    await this.circleVoice.syncCorrection(sessionId);
    await this.notifications.send([turn.studentId], {
      type: 'GENERAL',
      title: 'حان دورك في جلسة التصحيح',
      body: `${session.title}. {{ادخل|ادخلي}} الجلسة {{وابدأ|وابدئي}} التلاوة.`,
    });
  }

  async finishTurn(teacher: StaffActor, sessionId: string, turnId: string): Promise<void> {
    const session = await this.live(teacher, sessionId);
    if (session.correctionMode !== 'STUDENT_QUEUE') throw noQueue();
    const { count } = await this.prisma.correctionTurn.updateMany({
      where: { id: turnId, sessionId, status: 'ACTIVE' },
      data: { status: 'DONE', endedAt: new Date() },
    });
    if (count !== 1) throw new ApiError(409, 'invalid_turn_state');
    await this.circleVoice.syncCorrection(sessionId);
  }

  /** Gives the turn to this circle: its students may speak, and the circle before it is done. */
  async activateCircle(teacher: StaffActor, sessionId: string, rowId: string): Promise<void> {
    const session = await this.live(teacher, sessionId);
    if (session.correctionMode !== 'CIRCLE_QUEUE') throw noQueue();
    const row = await this.prisma.correctionCircle.findFirst({ where: { id: rowId, sessionId }, select: { id: true, circleId: true } });
    if (!row) throw notFound();
    const now = new Date();
    await this.prisma.$transaction([
      this.prisma.correctionCircle.updateMany({ where: { sessionId, status: 'ACTIVE' }, data: { status: 'DONE', endedAt: now } }),
      this.prisma.correctionCircle.update({ where: { id: row.id }, data: { status: 'ACTIVE', startedAt: now, endedAt: null } }),
    ]);
    await this.circleVoice.syncCorrection(sessionId);
    const students = await this.prisma.correctionTurn.findMany({ where: { sessionId, circleId: row.circleId }, select: { studentId: true } });
    await this.notifications.send(
      students.map(({ studentId }) => studentId),
      { type: 'GENERAL', title: 'حان دور حلقتك في جلسة التصحيح', body: `${session.title}. {{ادخل|ادخلي}} الجلسة الآن.` },
    );
  }

  async finishCircle(teacher: StaffActor, sessionId: string, rowId: string): Promise<void> {
    const session = await this.live(teacher, sessionId);
    if (session.correctionMode !== 'CIRCLE_QUEUE') throw noQueue();
    const { count } = await this.prisma.correctionCircle.updateMany({
      where: { id: rowId, sessionId, status: 'ACTIVE' },
      data: { status: 'DONE', endedAt: new Date() },
    });
    if (count !== 1) throw new ApiError(409, 'invalid_turn_state');
    await this.circleVoice.syncCorrection(sessionId);
  }

  /**
   * The session starts: a session of the whole track or of circles takes in the students who joined them since it
   * was scheduled, at the end of the queue.
   */
  async open(sessionId: string): Promise<void> {
    const session = await this.prisma.liveSession.findUniqueOrThrow({
      where: { id: sessionId },
      select: {
        trackTemplateId: true,
        correctionMode: true,
        correctionAudience: true,
        studentId: true,
        teacher: { select: { section: true } },
        correctionCircles: { select: { circleId: true } },
      },
    });
    const { trackTemplateId, correctionMode, correctionAudience, teacher } = session;
    if (!trackTemplateId || !correctionMode || session.studentId || !teacher || correctionAudience === 'STUDENTS' || correctionAudience === 'PUBLIC') return;
    const circleIds = correctionAudience === 'CIRCLES' ? session.correctionCircles.map(({ circleId }) => circleId) : undefined;
    // A session of circles with none left has nobody new to take in.
    if (circleIds?.length === 0) return;
    const found = await this.resolve(trackTemplateId, teacher.section, correctionAudience ?? 'TRACK', circleIds);
    const circleQueue = correctionMode === 'CIRCLE_QUEUE';
    await this.addTurns(sessionId, circleQueue ? found.filter(({ circleId }) => circleId) : found, circleQueue);
  }

  /** The session ended: whoever had the turn is done. */
  async close(sessionId: string): Promise<void> {
    const now = new Date();
    await this.prisma.correctionTurn.updateMany({ where: { sessionId, status: 'ACTIVE' }, data: { status: 'DONE', endedAt: now } });
    await this.prisma.correctionCircle.updateMany({ where: { sessionId, status: 'ACTIVE' }, data: { status: 'DONE', endedAt: now } });
  }

  /** The track's students in the audience, each with her circle now. In the order of circles, then of the sheet. */
  private async resolve(
    trackId: string,
    section: Section,
    audience: CorrectionAudience,
    circleIds?: string[],
    studentIds?: string[],
  ): Promise<Participant[]> {
    const students = await this.prisma.user.findMany({
      where: {
        ...trackStudents(trackId, section),
        ...(audience === 'CIRCLES' ? { memberships: { some: { leftAt: null, circleId: { in: circleIds ?? [] } } } } : {}),
        ...(audience === 'STUDENTS' ? { id: { in: studentIds ?? [] } } : {}),
      },
      select: {
        id: true,
        fullName: true,
        memberships: {
          where: { leftAt: null, circle: { archivedAt: null } },
          take: 1,
          select: { circleId: true, position: true, circle: { select: { name: true } } },
        },
      },
    });
    const circleOrder = (circleId: string | undefined) => (circleIds && circleId ? circleIds.indexOf(circleId) : -1);
    return students
      .map((student) => ({ student, membership: student.memberships[0] }))
      .sort(
        (a, b) =>
          circleOrder(a.membership?.circleId) - circleOrder(b.membership?.circleId) ||
          (a.membership?.circle.name ?? '￿').localeCompare(b.membership?.circle.name ?? '￿', 'ar') ||
          (a.membership?.position ?? Number.MAX_SAFE_INTEGER) - (b.membership?.position ?? Number.MAX_SAFE_INTEGER) ||
          a.student.fullName.localeCompare(b.student.fullName, 'ar'),
      )
      .map(({ student, membership }) => ({ studentId: student.id, circleId: membership?.circleId ?? null }));
  }

  /**
   * Adds whoever has no place yet at the end of the queue, and their circles, in the order given or found. Returns
   * the students added.
   */
  private async addTurns(sessionId: string, participants: Participant[], withCircles: boolean, circleOrder?: string[]): Promise<string[]> {
    const [turns, circles] = await Promise.all([
      this.prisma.correctionTurn.findMany({ where: { sessionId }, select: { studentId: true, position: true } }),
      this.prisma.correctionCircle.findMany({ where: { sessionId }, select: { circleId: true, position: true } }),
    ]);
    const known = new Set(turns.map(({ studentId }) => studentId));
    const fresh = participants.filter(({ studentId }) => !known.has(studentId));
    const lastTurn = Math.max(0, ...turns.map(({ position }) => position));
    await this.prisma.correctionTurn.createMany({
      data: fresh.map(({ studentId, circleId }, index) => ({ sessionId, studentId, circleId, position: lastTurn + index + 1 })),
      skipDuplicates: true,
    });

    // The circles of a session of circles, or of a circle queue, are kept with their own places.
    const circleIds = [...new Set([...(circleOrder ?? []), ...(withCircles ? participants.map(({ circleId }) => circleId) : [])])].filter(
      (circleId): circleId is string => Boolean(circleId) && !circles.some((row) => row.circleId === circleId),
    );
    const lastCircle = Math.max(0, ...circles.map(({ position }) => position));
    await this.prisma.correctionCircle.createMany({
      data: circleIds.map((circleId, index) => ({ sessionId, circleId, position: lastCircle + index + 1 })),
      skipDuplicates: true,
    });
    return fresh.map(({ studentId }) => studentId);
  }

  private async ownSession(teacher: StaffActor, sessionId: string) {
    const session = await this.prisma.liveSession.findFirst({
      where: { id: sessionId, teacherId: teacher.id, kind: 'CORRECTION', correctionMode: { not: null } },
      select: {
        status: true,
        title: true,
        trackTemplateId: true,
        correctionMode: true,
        correctionAudience: true,
        trackTemplate: { select: { id: true, name: true } },
      },
    });
    if (!session) throw notFound();
    return session;
  }

  private async liveOrScheduled(teacher: StaffActor, sessionId: string) {
    const session = await this.ownSession(teacher, sessionId);
    if (session.status !== 'IN_PROGRESS' && session.status !== 'SCHEDULED') throw new ApiError(409, 'invalid_session_state');
    return session;
  }

  private async live(teacher: StaffActor, sessionId: string) {
    const session = await this.ownSession(teacher, sessionId);
    if (session.status !== 'IN_PROGRESS') throw new ApiError(409, 'session_not_live');
    return session;
  }
}
