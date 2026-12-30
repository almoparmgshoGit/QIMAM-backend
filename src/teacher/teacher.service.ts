import { Injectable, type OnModuleInit } from '@nestjs/common';
import type { StaffActor } from '../auth/staff.decorators.js';
import { ApiError } from '../common/api-error.js';
import { EXAM_TITLE, presentFromWork, WIRD_DONE_TITLE } from '../common/attendance-present.js';
import { attendanceStanding, STANDING_DAYS, type AttendanceStanding } from '../common/attendance-standing.js';
import { lastActivityOf } from '../common/last-activity.js';
import { attendanceWindow } from '../common/attendance-window.js';
import { CIRCLE_LIVE_SELECT, circleTakesLiveRecitation, studentRecitation, studentTakesLiveRecitation } from '../common/circle-recitation.js';
import { minutesIntoProgramDate, programDate } from '../common/program-day.js';
import { ATTENDANCE_DAY, attendanceRate, isUniqueViolation, pageArgs } from '../common/staff-api.js';
import { findSurah, SURAHS } from '../common/surahs.js';
import type { AttendanceStatus } from '../generated/prisma/enums.js';
import { AuditService } from '../prisma/audit.service.js';
import { PHONE_SELECT, phoneOf } from '../common/student-phone.js';
import { PrismaService } from '../prisma/prisma.service.js';
import { effectiveRecitationMode } from '../program/plan-engine.js';
import { PlanService, type PlanSummary } from '../program/plan.service.js';
import { NotificationsService } from '../program/notifications.service.js';
import { SettingsService } from '../program/settings.service.js';
import { leavesOf, type StudentLeave } from '../program/student-leave.js';
import { CircleVoiceService } from '../voice/circle-voice.service.js';
import { VoiceService } from '../voice/voice.service.js';
import { CorrectionService } from './correction.service.js';
import { IsmaService } from './isma.service.js';
import type {
  AttendanceDto,
  AttendanceSheetDto,
  CreateRecitationDto,
  CreateSessionDto,
  CreateTaskDto,
  EvaluateSessionDto,
  ListRecitationsDto,
  ListSessionsDto,
  ListStudentsDto,
  ListTasksDto,
  ReportQueryDto,
  UpdateRecitationDto,
} from './teacher.schemas.js';

const DAY_MS = 24 * 60 * 60 * 1000;

/** What was recited and how it went. Attendance is null for a recording heard after the day it was sent. */
export type EvaluationInput = Omit<EvaluateSessionDto, 'attendance'> & { attendance: EvaluateSessionDto['attendance'] | null };
// Allows for a slow request when scheduling something that starts now.
const SCHEDULE_GRACE_MS = 5 * 60 * 1000;

/** Only the id is read, so the administration can open the same views for a given teacher. */
type TeacherRef = Pick<StaffActor, 'id'>;

// Everything here reaches students only through the teacher's own circles, so the moment a student
// is transferred away, the old teacher loses access. A record outside them answers as if it didn't exist.
const notFound = () => new ApiError(404, 'not_found');

/**
 * The title of a day's attendance the program recorded itself, when the student came into a session's room. Its
 * creation time is when she came in. A teacher's later mark changes the attendance and keeps the title, so the
 * sheet still says when she came in.
 */
const ENTERED_ROOM_TITLE = 'حضور بدخول الحلقة';
/** How many days back a teacher can still correct her attendance sheet. */
const SHEET_CORRECTION_DAYS = 14;

/** Whether today is a wird day for her, where she has a plan running. Null without one, or on a past sheet. */
const wirdDayOf = (summary: PlanSummary | undefined): boolean | null =>
  !summary || summary.status === 'no_plan' || summary.status === 'completed' ? null : summary.wirdDayToday;

const runningLeaveEnd = (leave: StudentLeave | undefined): string | null => (leave?.status === 'running' ? leave.endsOn : null);

/** What a student finished on a day: the wird, the day's review, or the consolidation. */
type DayWork = 'WIRD' | 'REVIEW' | 'CONSOLIDATION';

@Injectable()
export class TeacherService implements OnModuleInit {
  constructor(
    private readonly prisma: PrismaService,
    private readonly audit: AuditService,
    private readonly plans: PlanService,
    private readonly settings: SettingsService,
    private readonly notifications: NotificationsService,
    private readonly voice: VoiceService,
    private readonly circleVoice: CircleVoiceService,
    private readonly isma: IsmaService,
    private readonly correction: CorrectionService,
  ) {}

  onModuleInit(): void {
    const entered = (sessionId: string, studentId: string) => {
      void this.enteredRoom(sessionId, studentId).catch(() => undefined);
    };
    this.voice.onStudentJoined(entered);
    this.circleVoice.onStudentJoined(entered);
  }

  surahs() {
    return SURAHS;
  }

  async home(teacher: TeacherRef) {
    const circles = await this.circles(teacher.id);
    const members = await this.prisma.circleMembership.findMany({
      where: { leftAt: null, circleId: { in: circles.map(({ id }) => id) } },
      select: { student: { select: { id: true, fullName: true, trackTemplate: { select: { name: true } } } } },
      orderBy: { joinedAt: 'asc' },
    });
    const studentIds = members.map(({ student }) => student.id);

    const summaries = await this.plans.summaries(studentIds);
    const [recorded, wirds] = await Promise.all([this.wirdDoneToday(studentIds, summaries), this.plans.wirdTodayLabels(studentIds, summaries)]);

    const tasks = await this.listTasks(teacher, {});
    const nextSession = await this.prisma.liveSession.findFirst({
      where: { teacherId: teacher.id, status: 'SCHEDULED', scheduledAt: { gte: new Date() } },
      orderBy: { scheduledAt: 'asc' },
      include: SESSION_INCLUDE,
    });
    const incomingTransfers = await this.prisma.transferRequest.count({
      where: { status: 'PENDING_TEACHER', toCircle: { teacherId: teacher.id } },
    });

    return {
      circles,
      stats: {
        totalStudents: studentIds.length,
        recordedToday: recorded.size,
        notRecorded: studentIds.length - recorded.size,
        overdueTasks: tasks.filter(({ status }) => status === 'overdue').length,
        incomingTransfers,
        // Only gates that wait on her: an exam to score or a lesson to confirm. The rest pass by themselves.
        awaitingGates: (
          await this.plans.teacherGates(
            await this.prisma.surahGate.findMany({
              where: { status: 'PENDING', student: { memberships: { some: { leftAt: null, circle: { teacherId: teacher.id, archivedAt: null } } } } },
            }),
          )
        ).length,
      },
      today: members.map(({ student }) => ({
        id: student.id,
        name: student.fullName,
        track: student.trackTemplate?.name ?? null,
        recorded: recorded.has(student.id),
        /** Portions still owed today, after one done today. The wird isn't finished until it is zero. */
        owedToday: summaries.get(student.id)?.owedToday ?? 0,
        wird: wirds.get(student.id) ?? null,
        delay: summaries.get(student.id)?.delay ?? null,
      })),
      nextSession: nextSession && toSession(nextSession),
    };
  }

  async listStudents(teacher: TeacherRef, query: ListStudentsDto) {
    const where = {
      leftAt: null,
      circle: { teacherId: teacher.id, archivedAt: null },
      ...(query.search ? { student: { fullName: { contains: query.search, mode: 'insensitive' as const } } } : {}),
    };
    const [total, members, { blockRecordingCircles }] = await Promise.all([
      this.prisma.circleMembership.count({ where }),
      this.prisma.circleMembership.findMany({
        where,
        ...pageArgs(query),
        orderBy: { joinedAt: 'asc' },
        select: {
          circleId: true,
          circle: { select: CIRCLE_LIVE_SELECT },
          student: { select: { id: true, fullName: true, ...PHONE_SELECT, section: true, trackTemplate: { select: { name: true, recitationMode: true } } } },
        },
      }),
      this.settings.get('liveSessions'),
    ]);

    const ids = members.map(({ student }) => student.id);
    const [lastActivity, leaves, attendance] = await Promise.all([
      lastActivityOf(this.prisma, ids),
      leavesOf(this.prisma, ids),
      this.prisma.evaluation.groupBy({
        by: ['studentId', 'attendance'],
        where: { studentId: { in: ids }, ...ATTENDANCE_DAY },
        _count: true,
      }),
    ]);
    const [summaries, standings] = await Promise.all([this.plans.summaries(ids), this.attendanceStandings(ids)]);

    return {
      total,
      items: members.map(({ student, circleId, circle }) => ({
        id: student.id,
        name: student.fullName,
        /** So the teacher can reach her from the list. */
        phone: phoneOf(student),
        track: student.trackTemplate?.name ?? null,
        circleId,
        /** Whether she can be given a voice session for her recitation, as createSession allows it. */
        liveRecitation: studentTakesLiveRecitation(student.section, student.trackTemplate?.recitationMode, circle, blockRecordingCircles),
        lastActivityAt: lastActivity.get(student.id) ?? null,
        /** The last day of the leave she is in now, YYYY-MM-DD. */
        onLeaveUntil: runningLeaveEnd(leaves.get(student.id)),
        attendanceRate: attendanceRate(countsFor(attendance, student.id)),
        attendanceStatus: standings.get(student.id) ?? 'no_record',
        ...planFields(summaries.get(student.id)),
      })),
    };
  }

  async studentProfile(teacher: StaffActor, studentId: string) {
    const membership = await this.memberOrThrow(teacher.id, studentId);
    const { openRecord } = await this.settings.get('permissions');
    // With the record closed, a teacher sees only what was recorded in this circle.
    return {
      ...(await this.studentFile(studentId, openRecord ? null : membership.circleId)),
      circle: membership.circle,
      joinedAt: membership.joinedAt,
    };
  }

  /** A student's progress, attendance and recitations. Callers check access first; a circle id limits the recitations and attendance to it. */
  async studentFile(studentId: string, onlyCircleId: string | null) {
    const circleLimit = onlyCircleId ? { circleId: onlyCircleId } : {};
    const [student, attendance, evaluations, summaries, week, gates, standings, leaves] = await Promise.all([
      this.prisma.user.findUniqueOrThrow({
        where: { id: studentId },
        // Only what the page needs. The age stays out of it; the phone number is there so staff can reach her.
        select: { id: true, fullName: true, ...PHONE_SELECT, country: true, trackTemplate: { select: { name: true } }, trackStart: true },
      }),
      this.prisma.evaluation.groupBy({
        by: ['studentId', 'attendance'],
        where: { studentId, ...ATTENDANCE_DAY, ...circleLimit },
        _count: true,
      }),
      this.prisma.evaluation.findMany({
        where: { studentId, ...circleLimit },
        orderBy: { createdAt: 'desc' },
        take: 20,
      }),
      this.plans.summaries([studentId]),
      this.plans.weekFor(studentId),
      this.prisma.surahGate.findMany({ where: { studentId }, orderBy: { openedOn: 'desc' } }),
      this.attendanceStandings([studentId], circleLimit),
      leavesOf(this.prisma, [studentId]),
    ]);
    const counts = countsFor(attendance, studentId);

    return {
      id: student.id,
      name: student.fullName,
      phone: phoneOf(student),
      country: student.country,
      track: student.trackTemplate?.name ?? null,
      trackStart: student.trackStart?.toLowerCase() ?? null,
      attendance: {
        present: counts.PRESENT ?? 0,
        late: counts.LATE ?? 0,
        absent: counts.ABSENT ?? 0,
        rate: attendanceRate(counts),
      },
      attendanceStatus: standings.get(studentId) ?? 'no_record',
      ...planFields(summaries.get(studentId)),
      week,
      /** The leave she is in, or her next one. */
      leave: leaves.get(studentId) ?? null,
      /** The program's day now, YYYY-MM-DD: the first a leave can begin on. */
      programDay: programDate().toISOString().slice(0, 10),
      gates: await this.plans.describeGates(gates),
      evaluations: evaluations.map(toEvaluation),
      /** The latest verdict on each recited segment, for the spaced repetition list. */
      segments: evaluations.filter((row) => row.segmentStatus).slice(0, 10).map(toEvaluation),
    };
  }

  async createRecitation(teacher: StaffActor, { studentId, ...fields }: CreateRecitationDto) {
    const { circleId } = await this.memberOrThrow(teacher.id, studentId);
    return toEvaluation(await this.saveEvaluation(teacher, studentId, circleId, fields, { day: await this.attendanceDayAt(new Date()) }));
  }

  /** Corrects a recitation this teacher saved, for a student still in her circle. */
  async updateRecitation(teacher: StaffActor, id: string, dto: UpdateRecitationDto) {
    const row = await this.ownRecitation(teacher, id);
    // An absent student recited nothing, so there is nothing to score.
    if (row.attendance === 'ABSENT' && (dto.score !== undefined || (dto.segmentStatus ?? null) !== null)) {
      throw new ApiError(409, 'student_was_absent');
    }
    const updated = await this.prisma.evaluation.update({
      where: { id },
      data: {
        ...(dto.score !== undefined ? { score: dto.score } : {}),
        ...(dto.note !== undefined ? { comment: dto.note || null } : {}),
        ...(dto.segmentStatus !== undefined ? { segmentStatus: dto.segmentStatus } : {}),
      },
    });
    await this.audit.record(teacher, 'evaluation.update', { type: 'student', id: row.studentId }, {
      evaluationId: id,
      scoreFrom: row.score === null ? null : Number(row.score),
      scoreTo: dto.score ?? null,
      noteChanged: dto.note !== undefined,
    });
    return toEvaluation(updated);
  }

  /**
   * Removes a recitation saved by mistake. A recitation that also holds the day's attendance keeps the
   * attendance and loses only what was recited. Plan progress it already advanced stays.
   */
  async deleteRecitation(teacher: StaffActor, id: string): Promise<void> {
    const row = await this.ownRecitation(teacher, id);
    // A recording this evaluation answered goes back to wait for a new one.
    await this.prisma.recitationRecording.updateMany({ where: { evaluationId: id }, data: { evaluationId: null, reviewedAt: null } });
    if (row.attendanceOn) {
      await this.prisma.evaluation.update({
        where: { id },
        data: { title: 'حضور', surah: null, fromAyah: null, toAyah: null, score: null, comment: null, segmentStatus: null, liveSessionId: null },
      });
    } else {
      await this.prisma.evaluation.delete({ where: { id } });
    }
    await this.audit.record(teacher, 'evaluation.delete', { type: 'student', id: row.studentId }, { surah: row.surah, fromAyah: row.fromAyah, toAyah: row.toAyah });
  }

  private async ownRecitation(teacher: StaffActor, id: string) {
    const row = await this.prisma.evaluation.findFirst({
      where: {
        id,
        teacherId: teacher.id,
        surah: { not: null },
        student: { memberships: { some: { leftAt: null, circle: { teacherId: teacher.id, archivedAt: null } } } },
      },
      select: { studentId: true, attendance: true, attendanceOn: true, score: true, surah: true, fromAyah: true, toAyah: true },
    });
    if (!row) throw notFound();
    return row;
  }

  /**
   * Attendance with nothing recited. It counts towards attendance, and is not a recitation. Saving again corrects the day's record.
   * Only while the administration's attendance window is open, when it set one.
   */
  async recordAttendance(teacher: StaffActor, { studentId, attendance }: AttendanceDto) {
    const day = await this.openAttendanceDay();
    const { circleId } = await this.memberOrThrow(teacher.id, studentId);
    const row = await this.attendanceUpsert(teacher.id, studentId, circleId, attendance, day);
    await this.audit.record(teacher, 'attendance.record', { type: 'student', id: studentId }, { attendance });
    await this.notifications.checkAbsence(studentId);
    return toEvaluation(row);
  }

  /**
   * The day's sheet for each of the teacher's circles, with what is already marked, and when each student the program
   * marked present came into a session's room. The day is the open attendance window's, and the window says whether
   * the sheet can be saved now.
   */
  async attendanceSheet(teacher: TeacherRef, date_?: string) {
    const circles = await this.circles(teacher.id);
    const members = await this.prisma.circleMembership.findMany({
      where: { leftAt: null, circleId: { in: circles.map(({ id }) => id) } },
      orderBy: [{ position: { sort: 'asc', nulls: 'last' } }, { joinedAt: 'asc' }],
      select: { circleId: true, student: { select: { id: true, fullName: true } } },
    });
    const window = attendanceWindow(await this.settings.get('attendance'));
    const date = date_ ? this.pastSheetDay(date_, window.day) : window.day;
    const current = date.getTime() === window.day.getTime();
    const marked = await this.prisma.evaluation.findMany({
      where: { studentId: { in: members.map(({ student }) => student.id) }, attendanceOn: date },
      select: { studentId: true, attendance: true, title: true, createdAt: true },
    });
    const markOf = new Map(marked.map((row) => [row.studentId, row]));
    // What was done is the sheet's day's. The current sheet reads the program's day once that has moved past it, as
    // when a window runs on after the next day's wird has begun. A sheet opened before its wird day has begun shows
    // nothing done yet.
    const programDay = programDate();
    const studentIds = members.map(({ student }) => student.id);
    const summaries = current ? await this.plans.summaries(studentIds) : null;
    const leaves = current ? await leavesOf(this.prisma, studentIds, date) : null;
    const done = await this.dayWorkOn(studentIds, current && programDay > date ? programDay : date, summaries ?? undefined);
    return {
      date,
      /** The day attendance is taken for now. Days before it, back to the oldest, can still be corrected. */
      today: window.day,
      oldest: new Date(window.day.getTime() - SHEET_CORRECTION_DAYS * DAY_MS),
      /** Whether the teacher can save this day: a past day always, the current one while the window is open. */
      editable: !current || window.open,
      window: { enabled: window.enabled, open: window.open, opensAt: window.opensAt, closesAt: window.closesAt },
      circles: circles.map(({ id, name, liveRecitation, hasRecitation }) => ({
        id,
        name,
        /** Whether isma can be scheduled for it. */
        liveRecitation,
        /** A circle without isma: a student is present once she finishes the day's wird, and the teacher marks the rest. */
        attendanceByWird: !hasRecitation,
        students: members
          .filter(({ circleId }) => circleId === id)
          .map(({ student }) => {
            const mark = markOf.get(student.id);
            return {
              id: student.id,
              name: student.fullName,
              attendance: mark?.attendance ?? null,
              enteredAt: mark?.title === ENTERED_ROOM_TITLE ? mark.createdAt : null,
              /** When the program marked her present for finishing the day's wird. */
              wirdDoneAt: mark?.title === WIRD_DONE_TITLE ? mark.createdAt : null,
              wirdDone: done.has(student.id),
              /** What she finished that day: WIRD, REVIEW or CONSOLIDATION. Null when nothing yet. */
              done: done.get(student.id) ?? null,
              /**
               * On the current sheet: whether today is a wird day for her, so what she owes is the wird, or a day
               * off it, so it is the review. Null on a past day.
               */
              wirdDay: wirdDayOf(summaries?.get(student.id)),
              /** On the current sheet: the last day of the leave she is in, YYYY-MM-DD, so nothing is asked of her. */
              onLeaveUntil: runningLeaveEnd(leaves?.get(student.id)),
            };
          }),
      })),
    };
  }

  /**
   * All or nothing, so a teacher never has to work out which part of a sheet was saved. Only while the attendance window
   * is open. A student whose day changed since the teacher's page loaded keeps what she has now: she finished her wird
   * or came into the room meanwhile, and "the rest are absent" on a page from before must not undo it. Returns those kept.
   */
  async saveAttendanceSheet(teacher: StaffActor, { entries, date }: AttendanceSheetDto): Promise<{ kept: string[] }> {
    // A past day is corrected whatever the window, such as an absence marked before her attendance came through.
    const window = attendanceWindow(await this.settings.get('attendance'));
    const past = date ? this.pastSheetDay(date, window.day) : null;
    const day = past && past.getTime() !== window.day.getTime() ? past : await this.openAttendanceDay();
    const members = await this.prisma.circleMembership.findMany({
      where: {
        studentId: { in: entries.map(({ studentId }) => studentId) },
        leftAt: null,
        circle: { teacherId: teacher.id, archivedAt: null },
      },
      select: { studentId: true, circleId: true },
    });
    const circleOf = new Map(members.map(({ studentId, circleId }) => [studentId, circleId]));
    if (entries.some(({ studentId }) => !circleOf.has(studentId))) throw notFound();

    const current = await this.prisma.evaluation.findMany({
      where: { studentId: { in: entries.map(({ studentId }) => studentId) }, attendanceOn: day },
      select: { studentId: true, attendance: true, title: true },
    });
    const now = new Map(current.map((row) => [row.studentId, row]));
    const changedSince = ({ studentId, attendance, seen }: AttendanceSheetDto['entries'][number]) => {
      const row = now.get(studentId);
      if (seen !== undefined) return (row?.attendance ?? null) !== seen;
      // An older page doesn't say what it showed: an absence still never undoes what she did herself.
      return attendance === 'ABSENT' && row?.attendance === 'PRESENT' && [WIRD_DONE_TITLE, ENTERED_ROOM_TITLE, EXAM_TITLE].includes(row.title);
    };
    const kept = entries.filter(changedSince).map(({ studentId }) => studentId);
    const written = entries.filter((entry) => !kept.includes(entry.studentId));

    await this.prisma.$transaction(
      written.map(({ studentId, attendance }) => this.attendanceUpsert(teacher.id, studentId, circleOf.get(studentId)!, attendance, day)),
    );
    await Promise.all(
      written.map(({ studentId, attendance }) =>
        this.audit.record(teacher, 'attendance.record', { type: 'student', id: studentId }, { attendance }),
      ),
    );
    await Promise.all(written.map(({ studentId }) => this.notifications.checkAbsence(studentId)));
    return { kept };
  }

  async listRecitations(teacher: StaffActor, query: ListRecitationsDto) {
    const where = {
      teacherId: teacher.id,
      surah: { not: null },
      ...(query.studentId ? { studentId: query.studentId } : {}),
    };
    const [total, items] = await Promise.all([
      this.prisma.evaluation.count({ where }),
      this.prisma.evaluation.findMany({
        where,
        ...pageArgs(query),
        orderBy: { createdAt: 'desc' },
        include: { student: { select: { fullName: true } } },
      }),
    ]);
    return { total, items: items.map((item) => ({ ...toEvaluation(item), studentName: item.student.fullName })) };
  }

  async listTasks(teacher: TeacherRef, query: ListTasksDto) {
    const circles = await this.circles(teacher.id);
    const circleIds = circles.map(({ id }) => id);
    const today = programDate();

    const [tasks, memberCounts] = await Promise.all([
      this.prisma.task.findMany({
        where: { circleId: { in: circleIds }, archivedAt: null },
        orderBy: { createdAt: 'desc' },
        include: {
          student: { select: { id: true, fullName: true } },
          completions: { select: { studentId: true, dueOn: true } },
        },
      }),
      this.prisma.circleMembership.groupBy({ by: ['circleId'], where: { circleId: { in: circleIds }, leftAt: null }, _count: true }),
    ]);
    const circleSize = new Map(memberCounts.map((row) => [row.circleId, row._count]));

    const now = new Date();
    const minutesNow = minutesIntoProgramDate(now);
    const rows = tasks.map((task) => {
      const total = task.studentId ? 1 : (circleSize.get(task.circleId) ?? 0);
      // A daily task counts today's completions only.
      const completed = task.completions.filter(
        ({ dueOn }) => task.recurrence !== 'DAILY' || dueOn.getTime() === today.getTime(),
      ).length;
      const pastDue =
        task.recurrence === 'ONCE'
          ? Boolean(task.dueAt && task.dueAt < now)
          : task.deadlineMinutes !== null && minutesNow > task.deadlineMinutes;
      const status = total > 0 && completed >= total ? 'done' : pastDue ? 'overdue' : 'ongoing';

      return {
        id: task.id,
        title: task.title,
        description: task.description,
        circleId: task.circleId,
        student: task.student && { id: task.student.id, name: task.student.fullName },
        recurrence: task.recurrence,
        dueAt: task.dueAt,
        deadlineMinutes: task.deadlineMinutes,
        completed,
        total,
        status,
        createdAt: task.createdAt,
      };
    });
    return query.status ? rows.filter((row) => row.status === query.status) : rows;
  }

  async createTask(teacher: StaffActor, dto: CreateTaskDto) {
    const circleId = dto.studentId
      ? (await this.memberOrThrow(teacher.id, dto.studentId)).circleId
      : await this.resolveCircle(teacher.id, dto.circleId);

    const task = await this.prisma.task.create({
      data: {
        circleId,
        createdById: teacher.id,
        studentId: dto.studentId ?? null,
        title: dto.title,
        description: dto.description,
        recurrence: dto.recurrence,
        dueAt: dto.dueAt ? new Date(dto.dueAt) : null,
        deadlineMinutes: dto.deadlineMinutes ?? null,
      },
      select: { id: true },
    });
    await this.notifications.send(dto.studentId ? [dto.studentId] : await this.notifications.resolve({ type: 'CIRCLE', circleId }), {
      type: 'NEW_TASK',
      title: 'مهمة جديدة',
      body: dto.title,
      dedupeKey: `task:${task.id}`,
    });
    await this.audit.record(teacher, 'task.create', { type: 'task', id: task.id }, dto.studentId ? { studentId: dto.studentId } : {});
    return task;
  }

  /** Archived rather than deleted, so the students' completion history stays. */
  async archiveTask(teacher: StaffActor, taskId: string): Promise<void> {
    const { count } = await this.prisma.task.updateMany({
      where: { id: taskId, archivedAt: null, circle: { teacherId: teacher.id } },
      data: { archivedAt: new Date() },
    });
    if (count !== 1) throw notFound();
  }

  async listSessions(teacher: StaffActor, query: ListSessionsDto) {
    const where = { teacherId: teacher.id, ...(query.kind ? { kind: { in: query.kind } } : {}) };
    const [total, items] = await Promise.all([
      this.prisma.liveSession.count({ where }),
      this.prisma.liveSession.findMany({ where, ...pageArgs(query), orderBy: { scheduledAt: 'desc' }, include: SESSION_INCLUDE }),
    ]);
    return { total, items: items.map(toSession) };
  }

  async getSession(teacher: StaffActor, sessionId: string) {
    const session = await this.prisma.liveSession.findFirst({
      where: { id: sessionId, teacherId: teacher.id },
      include: SESSION_INCLUDE,
    });
    if (!session) throw notFound();
    return toSession(session);
  }

  async createSession(teacher: StaffActor, dto: CreateSessionDto) {
    const scheduledAt = new Date(dto.scheduledAt);
    if (scheduledAt.getTime() < Date.now() - SCHEDULE_GRACE_MS) throw new ApiError(400, 'scheduled_in_past');

    // The correction room is for correction teachers only.
    if (dto.kind === 'CORRECTION') await this.correction.teacherOrThrow(teacher);
    const { blockRecordingCircles } = await this.settings.get('liveSessions');
    const circleId = dto.studentId
      ? (await this.memberOrThrow(teacher.id, dto.studentId)).circleId
      : await this.resolveCircle(teacher.id, dto.circleId, blockRecordingCircles);
    // A circle without isma, or reciting by recording, takes no recitation sessions, for one student or the whole circle.
    if (dto.kind === 'RECITATION' || dto.kind === 'ISMA') await this.assertCircleTakesLiveRecitation(circleId, blockRecordingCircles);
    // A student recites in a voice session only where she recites online: her circle's own mode, or else her track's.
    if (dto.kind === 'RECITATION' && dto.studentId) {
      const { section, trackMode, circle } = await studentRecitation(this.prisma, dto.studentId);
      const mode = effectiveRecitationMode(trackMode, circle);
      if (mode !== 'LIVE' && mode !== 'BOTH') throw new ApiError(409, 'track_has_no_live_recitation');
      // Online recitation is for the women's section only.
      if (section === 'MEN') throw new ApiError(409, 'live_recitation_women_only');
    }

    const session = await this.prisma.liveSession.create({
      data: {
        kind: dto.kind,
        title: dto.title,
        scheduledAt,
        circleId,
        teacherId: teacher.id,
        studentId: dto.studentId ?? null,
        entryMode: dto.kind === 'ISMA' ? (dto.entryMode ?? 'OPEN') : null,
      },
      include: SESSION_INCLUDE,
    });
    return toSession(session);
  }

  async startSession(teacher: StaffActor, id: string) {
    // A circle set to recordings only, or without isma, after the session was scheduled can't start it either.
    const scheduled = await this.prisma.liveSession.findFirst({ where: { id, teacherId: teacher.id }, select: { kind: true, circleId: true } });
    if (scheduled?.circleId && (scheduled.kind === 'RECITATION' || scheduled.kind === 'ISMA')) {
      const { blockRecordingCircles } = await this.settings.get('liveSessions');
      await this.assertCircleTakesLiveRecitation(scheduled.circleId, blockRecordingCircles);
    }
    await this.moveSession(teacher, id, 'SCHEDULED', { status: 'IN_PROGRESS', startedAt: new Date() });
    const session = await this.prisma.liveSession.findUniqueOrThrow({
      where: { id },
      select: { id: true, title: true, studentId: true, circleId: true, kind: true },
    });
    // A correction session of a whole track or of circles takes in who joined them since it was scheduled.
    if (session.kind === 'CORRECTION') await this.correction.open(session.id);
    // An isma session tells each student her own place in the queue instead.
    if (session.kind === 'ISMA' && session.circleId) await this.isma.openQueue(session.id, session.circleId, session.title);
    else await this.notifications.sessionStarted(session);
    return this.getSession(teacher, id);
  }

  async endSession(teacher: StaffActor, id: string) {
    const session = await this.moveSession(teacher, id, 'IN_PROGRESS', { status: 'COMPLETED', endedAt: new Date() });
    this.voice.endRoom(id);
    await this.circleVoice.close(id);
    // A recitation heard in a voice session finishes the wird's session step, where the track counts attending.
    const ended = await this.prisma.liveSession.findUniqueOrThrow({
      where: { id },
      select: { kind: true, studentId: true, circleId: true, startedAt: true },
    });
    if (ended.kind === 'RECITATION' && ended.studentId) await this.plans.markSessionStep(ended.studentId, { kind: 'ENDED' }, { startedAt: ended.startedAt });
    if (ended.kind === 'CORRECTION') await this.correction.close(id);
    if (ended.kind === 'ISMA' && ended.circleId) {
      const { unmarkedPresent, recited, joined } = await this.isma.close(id);
      const day = await this.attendanceDayAt(ended.startedAt ?? new Date());
      // Whoever came in and was never marked, was there. Coming in has mostly recorded it already, and a mark the
      // teacher made on the sheet meanwhile stays.
      await this.presentUnlessMarked(teacher.id, unmarkedPresent.map((studentId) => ({ studentId, circleId: ended.circleId! })), day, 'حضور');
      await this.prisma.ismaTurn.updateMany({ where: { sessionId: id, studentId: { in: unmarkedPresent } }, data: { attendance: 'PRESENT' } });
      // Where the track counts attending, coming in is enough, recited or not.
      for (const studentId of new Set([...recited, ...joined])) await this.plans.markSessionStep(studentId, { kind: 'ENDED' }, { startedAt: ended.startedAt });
    }
    return session;
  }

  cancelSession(teacher: StaffActor, id: string) {
    return this.moveSession(teacher, id, 'SCHEDULED', { status: 'CANCELLED' });
  }

  async evaluateSession(teacher: StaffActor, sessionId: string, dto: EvaluateSessionDto) {
    const session = await this.prisma.liveSession.findFirst({ where: { id: sessionId, teacherId: teacher.id } });
    if (!session) throw notFound();
    if (session.kind !== 'RECITATION' || session.status !== 'COMPLETED' || !session.studentId) {
      throw new ApiError(409, 'invalid_session_state');
    }
    const { circleId } = await this.memberOrThrow(teacher.id, session.studentId);

    try {
      // The attendance belongs to the day the session took place, even when it is evaluated later.
      const evaluation = await this.saveEvaluation(teacher, session.studentId, circleId, dto, {
        liveSessionId: session.id,
        day: await this.attendanceDayAt(session.startedAt ?? session.scheduledAt),
      });
      await this.prisma.liveSession.update({ where: { id: session.id }, data: { attendance: dto.attendance } });
      return toEvaluation(evaluation);
    } catch (error) {
      if (isUniqueViolation(error)) throw new ApiError(409, 'already_evaluated');
      throw error;
    }
  }

  async saveSessionNotes(teacher: StaffActor, sessionId: string, notes: string) {
    const { count } = await this.prisma.liveSession.updateMany({
      where: { id: sessionId, teacherId: teacher.id, kind: 'CORRECTION', status: 'COMPLETED' },
      data: { notes },
    });
    if (count !== 1) {
      await this.getSession(teacher, sessionId);
      throw new ApiError(409, 'invalid_session_state');
    }
    await this.audit.record(teacher, 'session.notes', { type: 'session', id: sessionId });
    return this.getSession(teacher, sessionId);
  }

  /** Plan-based columns such as completion wait for the curriculum. These come from what was actually recorded. */
  async report(teacher: StaffActor, { period }: ReportQueryDto) {
    const since = new Date(Date.now() - (period === 'week' ? 7 : 30) * DAY_MS);
    const members = await this.prisma.circleMembership.findMany({
      where: { leftAt: null, circle: { teacherId: teacher.id, archivedAt: null } },
      select: { student: { select: { id: true, fullName: true, trackTemplate: { select: { name: true } } } } },
    });
    const ids = members.map(({ student }) => student.id);
    const [attendance, scores] = await Promise.all([
      this.prisma.evaluation.groupBy({
        by: ['studentId', 'attendance'],
        where: { studentId: { in: ids }, createdAt: { gte: since }, ...ATTENDANCE_DAY },
        _count: true,
      }),
      this.prisma.evaluation.groupBy({
        by: ['studentId'],
        where: { studentId: { in: ids }, createdAt: { gte: since }, score: { not: null } },
        _avg: { score: true },
        _count: true,
      }),
    ]);
    const scoreBy = new Map(scores.map((row) => [row.studentId, row]));
    const summaries = await this.plans.summaries(ids);

    return {
      period,
      rows: members.map(({ student }) => {
        const score = scoreBy.get(student.id);
        const average = score?._avg.score;
        return {
          studentId: student.id,
          name: student.fullName,
          track: student.trackTemplate?.name ?? null,
          attendanceRate: attendanceRate(countsFor(attendance, student.id)),
          averageScore: average ? Math.round(Number(average) * 10) / 10 : null,
          recitations: score?._count ?? 0,
          completion: summaries.get(student.id)?.commitment ?? null,
          delay: summaries.get(student.id)?.delay ?? null,
          nextGate: findSurah(summaries.get(student.id)?.currentSurah ?? 0)?.name ?? null,
          passedGates: summaries.get(student.id)?.passedSurahs ?? 0,
        };
      }),
    };
  }

  async listIncomingTransfers(teacher: StaffActor) {
    const items = await this.prisma.transferRequest.findMany({
      where: { status: 'PENDING_TEACHER', toCircle: { teacherId: teacher.id } },
      orderBy: { createdAt: 'asc' },
      select: {
        id: true,
        createdAt: true,
        // The student's name and track only: the record opens once the teacher accepts.
        student: { select: { fullName: true, trackTemplate: { select: { name: true } } } },
        fromCircle: { select: { name: true } },
        toCircle: { select: { id: true, name: true } },
      },
    });
    return items.map((item) => ({
      id: item.id,
      studentName: item.student.fullName,
      track: item.student.trackTemplate?.name ?? null,
      fromCircleName: item.fromCircle?.name ?? null,
      toCircle: item.toCircle,
      createdAt: item.createdAt,
    }));
  }

  /** The last step of a transfer: the student leaves the old circle and joins this one, all at once. */
  async acceptTransfer(teacher: StaffActor, transferId: string): Promise<void> {
    const transfer = await this.incomingTransfer(teacher, transferId);
    await this.prisma.$transaction(async (tx) => {
      // Serializes joins to this circle, so two at once can't pass the capacity check together.
      await tx.$queryRaw`SELECT pg_advisory_xact_lock(hashtextextended(${transfer.toCircleId}::text, 0))::text`;

      const circle = await tx.circle.findUniqueOrThrow({ where: { id: transfer.toCircleId }, select: { capacity: true } });
      const size = await tx.circleMembership.count({ where: { circleId: transfer.toCircleId, leftAt: null } });
      if (size >= circle.capacity) throw new ApiError(409, 'circle_full');

      const moved = await tx.transferRequest.updateMany({
        where: { id: transfer.id, status: 'PENDING_TEACHER' },
        data: { status: 'COMPLETED' },
      });
      if (moved.count !== 1) throw new ApiError(409, 'invalid_transfer_state');

      await tx.circleMembership.updateMany({ where: { studentId: transfer.studentId, leftAt: null }, data: { leftAt: new Date() } });
      await tx.circleMembership.create({ data: { studentId: transfer.studentId, circleId: transfer.toCircleId } });
    });
    // A plan not yet begun follows the new circle's start date.
    await this.plans.followStartDate([transfer.studentId]);
    await this.audit.record(teacher, 'transfer.accept', { type: 'transfer', id: transfer.id }, { studentId: transfer.studentId });
    await this.notifications.transferDecided(transfer.id, true);
  }

  async rejectTransfer(teacher: StaffActor, transferId: string): Promise<void> {
    const transfer = await this.incomingTransfer(teacher, transferId);
    const { count } = await this.prisma.transferRequest.updateMany({
      where: { id: transfer.id, status: 'PENDING_TEACHER' },
      data: { status: 'REJECTED' },
    });
    if (count !== 1) throw new ApiError(409, 'invalid_transfer_state');
    await this.audit.record(teacher, 'transfer.reject', { type: 'transfer', id: transfer.id }, { studentId: transfer.studentId });
    await this.notifications.transferDecided(transfer.id, false);
  }

  private async incomingTransfer(teacher: StaffActor, transferId: string) {
    const transfer = await this.prisma.transferRequest.findFirst({
      where: { id: transferId, status: 'PENDING_TEACHER', toCircle: { teacherId: teacher.id } },
      select: { id: true, studentId: true, toCircleId: true },
    });
    if (!transfer) throw notFound();
    return transfer;
  }

  /** Each student's attendance over the last week, apart from where she is in her plan. No entry without a record. */
  private async attendanceStandings(studentIds: string[], circleLimit: { circleId?: string } = {}): Promise<Map<string, AttendanceStanding>> {
    if (studentIds.length === 0) return new Map();
    const today = programDate();
    const rows = await this.prisma.evaluation.groupBy({
      by: ['studentId', 'attendance'],
      where: {
        studentId: { in: studentIds },
        attendance: { not: null },
        attendanceOn: { gt: new Date(today.getTime() - STANDING_DAYS * DAY_MS), lte: today },
        ...circleLimit,
      },
      _count: true,
    });
    return new Map([...new Set(rows.map(({ studentId }) => studentId))].map((id) => [id, attendanceStanding(countsFor(rows, id))]));
  }

  /**
   * Who finished today's wird: a portion done today, herself or through a recitation the teacher heard, with nothing
   * due up to today left. A missed day carries over, so one portion of several owed isn't the day's wird. Or the
   * day's review or consolidation completed. A skipped surah or a surah's wrap isn't a wird.
   */
  private async wirdDoneToday(studentIds: string[], known?: Map<string, PlanSummary>): Promise<Set<string>> {
    return new Set((await this.dayWorkOn(studentIds, programDate(), known)).keys());
  }

  /**
   * What each student finished on `day`, for those who did: the wird (as wirdDoneToday counts it), the day's review,
   * or the consolidation. A review or consolidation shows over a portion done the same day. On a past day the wird
   * counts with any portion done, since what she owed then isn't known now.
   */
  private async dayWorkOn(studentIds: string[], day: Date, known?: Map<string, PlanSummary>): Promise<Map<string, DayWork>> {
    const result = new Map<string, DayWork>();
    if (studentIds.length === 0) return result;
    const today = day.getTime() === programDate().getTime();
    const [wirdLogs, days, summaries] = await Promise.all([
      this.prisma.wirdLog.findMany({
        where: { doneOn: day, source: { in: ['STUDENT', 'TEACHER'] }, plan: { studentId: { in: studentIds } } },
        select: { plan: { select: { studentId: true } } },
      }),
      this.prisma.dayCompletion.findMany({
        where: { studentId: { in: studentIds }, doneOn: day, kind: { in: ['REVIEW', 'CONSOLIDATION'] } },
        select: { studentId: true, kind: true },
      }),
      today ? (known ?? this.plans.summaries(studentIds)) : null,
    ]);
    for (const { plan } of wirdLogs) {
      if (!summaries || (summaries.get(plan.studentId)?.owedToday ?? 0) === 0) result.set(plan.studentId, 'WIRD');
    }
    for (const { studentId, kind } of days) result.set(studentId, kind === 'REVIEW' ? 'REVIEW' : 'CONSOLIDATION');
    return result;
  }

  /** The day's attendance of one student, from inside a session. It shows on the attendance sheet at once. */
  async markAttendance(teacher: StaffActor, studentId: string, circleId: string, attendance: AttendanceStatus, day: Date): Promise<void> {
    await this.attendanceUpsert(teacher.id, studentId, circleId, attendance, day);
    await this.audit.record(teacher, 'attendance.record', { type: 'student', id: studentId }, { attendance });
    await this.notifications.checkAbsence(studentId);
  }

  /** The date in the key keeps one record per student per day, however many times it is saved. A later record of the day replaces it. */
  private attendanceUpsert(teacherId: string, studentId: string, circleId: string, attendance: AttendanceStatus, attendanceOn = programDate()) {
    return this.prisma.evaluation.upsert({
      where: { studentId_attendanceOn: { studentId, attendanceOn } },
      create: { studentId, teacherId, circleId, title: 'حضور', attendance, attendanceOn },
      update: { teacherId, circleId, attendance },
    });
  }

  /** The day attendance taken at a moment belongs to: the attendance window's, so a window past midnight keeps its day. */
  async attendanceDayAt(at: Date): Promise<Date> {
    return attendanceWindow(await this.settings.get('attendance'), at).day;
  }

  /** A day of the sheet the teacher asked for: the current one, or one of the days before it she may still correct. */
  private pastSheetDay(date: string, current: Date): Date {
    const day = new Date(`${date}T00:00:00Z`);
    if (day.getTime() > current.getTime() || day.getTime() < current.getTime() - SHEET_CORRECTION_DAYS * DAY_MS) {
      throw new ApiError(400, 'attendance_day_out_of_range');
    }
    return day;
  }

  /** The day a teacher's own marks go to now. Outside the administration's attendance window they are refused. */
  private async openAttendanceDay(): Promise<Date> {
    const window = attendanceWindow(await this.settings.get('attendance'));
    if (!window.open) throw new ApiError(409, 'attendance_closed', { opensAt: window.opensAt });
    return window.day;
  }

  /**
   * Present for whoever has no attendance for the day yet. Whatever is already there, the teacher's or a recitation's,
   * stays as it is. The program records this itself, so the attendance window doesn't hold it.
   */
  private async presentUnlessMarked(teacherId: string, students: { studentId: string; circleId: string }[], attendanceOn: Date, title: string) {
    if (students.length === 0) return;
    const { count } = await this.prisma.evaluation.createMany({
      data: students.map(({ studentId, circleId }) => ({ studentId, teacherId, circleId, title, attendance: 'PRESENT' as const, attendanceOn })),
      skipDuplicates: true,
    });
    if (count > 0) await Promise.all(students.map(({ studentId }) => this.notifications.checkAbsence(studentId)));
  }

  /**
   * A student came into a live session's room: an isma of any kind, a correction session, or her own recitation
   * session. She is present for the session's day, unless the day already has her attendance.
   */
  private async enteredRoom(sessionId: string, studentId: string): Promise<void> {
    // The admission test's and stage exams' rooms are named apart from sessions, and record no attendance.
    if (sessionId.includes(':')) return;
    const session = await this.prisma.liveSession.findUnique({
      where: { id: sessionId },
      select: { status: true, teacherId: true, circleId: true, startedAt: true, trackTemplateId: true },
    });
    if (!session || session.status !== 'IN_PROGRESS' || !session.teacherId) return;
    // A correction teacher's session is outside the circles' work, and their attendance sheets.
    if (session.trackTemplateId) return;
    // Her circle with this teacher: the session's own circle when it has one.
    const membership = await this.prisma.circleMembership.findFirst({
      where: {
        studentId,
        leftAt: null,
        circle: { teacherId: session.teacherId, archivedAt: null },
        ...(session.circleId ? { circleId: session.circleId } : {}),
      },
      select: { circleId: true },
    });
    if (!membership) return;
    const day = await this.attendanceDayAt(session.startedAt ?? new Date());
    await this.presentUnlessMarked(session.teacherId, [{ studentId, circleId: membership.circleId }], day, ENTERED_ROOM_TITLE);
  }

  /**
   * With how the circle recites, its own mode or else its track's, and whether it takes voice sessions, so the
   * dashboard offers only what the circle can hold.
   */
  private async circles(teacherId: string, blockRecordingCircles?: boolean) {
    const [circles, block] = await Promise.all([
      this.prisma.circle.findMany({
        where: { teacherId, archivedAt: null },
        select: { id: true, name: true, capacity: true, ...CIRCLE_LIVE_SELECT },
        orderBy: { createdAt: 'asc' },
      }),
      blockRecordingCircles ?? this.settings.get('liveSessions').then((value) => value.blockRecordingCircles),
    ]);
    return circles.map(({ trackTemplate, teacher, recitationMode, ...circle }) => ({
      ...circle,
      recitationMode: effectiveRecitationMode(trackTemplate?.recitationMode, { hasRecitation: circle.hasRecitation, recitationMode }),
      liveRecitation: circleTakesLiveRecitation({ hasRecitation: circle.hasRecitation, recitationMode, trackTemplate, teacher }, block),
    }));
  }

  /** For a session that the circle can't hold: see circleTakesLiveRecitation. */
  private async assertCircleTakesLiveRecitation(circleId: string, blockRecordingCircles: boolean): Promise<void> {
    const circle = await this.prisma.circle.findUnique({ where: { id: circleId }, select: CIRCLE_LIVE_SELECT });
    if (!circle || circleTakesLiveRecitation(circle, blockRecordingCircles)) return;
    throw new ApiError(409, circle.hasRecitation ? 'circle_recordings_only' : 'circle_has_no_recitation');
  }

  private async resolveCircle(teacherId: string, circleId?: string, blockRecordingCircles?: boolean): Promise<string> {
    const circles = await this.circles(teacherId, blockRecordingCircles);
    if (circleId) {
      if (!circles.some(({ id }) => id === circleId)) throw notFound();
      return circleId;
    }
    if (circles.length !== 1) throw new ApiError(400, 'circle_required');
    return circles[0].id;
  }

  private async memberOrThrow(teacherId: string, studentId: string) {
    const membership = await this.prisma.circleMembership.findFirst({
      where: { studentId, leftAt: null, circle: { teacherId, archivedAt: null } },
      select: { circleId: true, joinedAt: true, circle: { select: { id: true, name: true } } },
    });
    if (!membership) throw notFound();
    return membership;
  }

  /**
   * Saves a recitation's evaluation. Callers check access first. A null attendance is for a recording the student
   * sent from the app: it was heard later, so it says nothing about the day's attendance.
   */
  async saveEvaluation(
    teacher: StaffActor,
    studentId: string,
    circleId: string,
    dto: EvaluationInput,
    {
      liveSessionId,
      day = programDate(),
      fromRecording = false,
    }: { liveSessionId?: string; day?: Date; fromRecording?: boolean } = {},
  ) {
    const surah = findSurah(dto.surah);
    if (!surah || dto.toAyah > surah.ayahCount) throw new ApiError(400, 'ayah_out_of_range');

    // Attendance is counted from the day's record alone, so a recitation and the attendance sheet on the same day
    // count once. The sheet is where the teacher marks attendance: a recitation only makes the day present when it
    // has no mark yet, or replaces an absence. An absence sent with it, from an older dashboard, is still written.
    const attendance = dto.attendance;
    const evaluation = await this.prisma.evaluation.create({
        data: {
          studentId,
          teacherId: teacher.id,
          circleId,
          liveSessionId,
          title: `${surah.name} · ${dto.fromAyah}-${dto.toAyah}`,
          surah: dto.surah,
          fromAyah: dto.fromAyah,
          toAyah: dto.toAyah,
          score: dto.score,
          comment: dto.note || null,
          segmentStatus: dto.segmentStatus,
          attendance,
        },
      });
    if (attendance === 'ABSENT') await this.attendanceUpsert(teacher.id, studentId, circleId, attendance, day);
    else if (attendance) await presentFromWork(this.prisma, { studentId, teacherId: teacher.id, circleId, day, title: 'حضور' });
    await this.audit.record(
      teacher,
      'evaluation.create',
      { type: 'student', id: studentId },
      { surah: dto.surah, fromAyah: dto.fromAyah, toAyah: dto.toAyah, score: dto.score, attendance: dto.attendance, hasNote: Boolean(dto.note) },
    );
    if (dto.attendance !== 'ABSENT') {
      await this.notifications.send([studentId], {
        type: 'EVALUATION',
        title: 'تقييم جديد من {{معلمك|معلمتك}}',
        body: dto.note ? `${evaluation.title}: ${dto.note}` : evaluation.title,
        dedupeKey: `evaluation:${evaluation.id}`,
      });
    }
    if (attendance) await this.notifications.checkAbsence(studentId);
    // Before the plan can move on, so the step lands on the portion that was recited.
    if (dto.attendance !== 'ABSENT') {
      await this.plans.markSessionStep(
        studentId,
        {
          kind: 'EVALUATED',
          mastered: dto.segmentStatus === 'MASTERED',
          via: fromRecording ? 'RECORDING' : liveSessionId ? 'SESSION' : 'DIRECT',
        },
        { heard: { surah: dto.surah, fromAyah: dto.fromAyah, toAyah: dto.toAyah } },
      );
    }
    if (dto.attendance !== 'ABSENT' && dto.segmentStatus === 'MASTERED') {
      await this.plans.advanceFromEvaluation(studentId, dto.surah, dto.fromAyah, dto.toAyah);
    }
    return evaluation;
  }

  private async moveSession(
    teacher: StaffActor,
    sessionId: string,
    from: 'SCHEDULED' | 'IN_PROGRESS',
    data: { status: 'IN_PROGRESS' | 'COMPLETED' | 'CANCELLED'; startedAt?: Date; endedAt?: Date },
  ) {
    // The status in the condition means two simultaneous requests can't both make the same move.
    const { count } = await this.prisma.liveSession.updateMany({
      where: { id: sessionId, teacherId: teacher.id, status: from },
      data,
    });
    if (count !== 1) {
      await this.getSession(teacher, sessionId);
      throw new ApiError(409, 'invalid_session_state');
    }
    return this.getSession(teacher, sessionId);
  }
}

const SESSION_INCLUDE = {
  student: { select: { id: true, fullName: true } },
  circle: { select: { id: true, name: true } },
  evaluations: { select: { id: true } },
  trackTemplate: { select: { id: true, name: true } },
  correctionCircles: { orderBy: { position: 'asc' }, select: { circle: { select: { id: true, name: true } } } },
  _count: { select: { correctionTurns: true } },
} as const;

type SessionRow = {
  id: string;
  kind: 'RECITATION' | 'CORRECTION' | 'ISMA';
  title: string;
  notes: string | null;
  scheduledAt: Date;
  status: string;
  attendance: AttendanceStatus | null;
  circleId: string | null;
  startedAt: Date | null;
  endedAt: Date | null;
  student: { id: string; fullName: string } | null;
  circle: { id: string; name: string } | null;
  entryMode: 'OPEN' | 'TURN' | 'GROUP' | null;
  evaluations: { id: string }[];
  correctionMode: 'GROUP' | 'STUDENT_QUEUE' | 'CIRCLE_QUEUE' | 'SINGLE' | null;
  correctionAudience: 'TRACK' | 'CIRCLES' | 'STUDENTS' | 'PUBLIC' | null;
  trackTemplate: { id: string; name: string } | null;
  correctionCircles: { circle: { id: string; name: string } }[];
  _count: { correctionTurns: number };
};

function toSession(session: SessionRow) {
  return {
    id: session.id,
    kind: session.kind,
    title: session.title,
    notes: session.notes,
    scheduledAt: session.scheduledAt,
    status: session.status,
    attendance: session.attendance,
    circleId: session.circleId,
    startedAt: session.startedAt,
    endedAt: session.endedAt,
    /** Null means the whole circle. */
    student: session.student && { id: session.student.id, name: session.student.fullName },
    evaluated: session.evaluations.length > 0,
    circle: session.circle,
    /** An isma session's: who may be in the room. */
    entryMode: session.entryMode,
    /** A correction teacher's session: its track, who it is for, and how it runs. Null for any other. */
    correction: session.correctionMode && {
      mode: session.correctionMode,
      audience: session.correctionAudience,
      track: session.trackTemplate,
      circles: session.correctionCircles.map(({ circle }) => circle),
      students: session._count.correctionTurns,
    },
  };
}

type EvaluationRow = {
  id: string;
  studentId: string;
  title: string;
  surah: number | null;
  fromAyah: number | null;
  toAyah: number | null;
  score: { toString(): string } | null;
  maxScore: { toString(): string };
  comment: string | null;
  segmentStatus: string | null;
  attendance: AttendanceStatus | null;
  liveSessionId: string | null;
  createdAt: Date;
};

function toEvaluation(row: EvaluationRow) {
  return {
    id: row.id,
    studentId: row.studentId,
    title: row.title,
    surah: row.surah,
    fromAyah: row.fromAyah,
    toAyah: row.toAyah,
    score: row.score === null ? null : Number(row.score),
    maxScore: Number(row.maxScore),
    note: row.comment,
    segmentStatus: row.segmentStatus,
    attendance: row.attendance,
    sessionId: row.liveSessionId,
    createdAt: row.createdAt,
  };
}

/** What the teacher's lists show about a student's plan. */
function planFields(summary: PlanSummary | undefined) {
  return {
    status: summary?.status ?? ('no_plan' as const),
    /** Portions whose day has passed and aren't done. */
    behindUnits: summary?.behindUnits ?? 0,
    progress: summary?.status === 'no_plan' ? null : (summary?.progress ?? null),
    commitment: summary?.commitment ?? null,
    delay: summary?.delay ?? null,
    wird: summary?.nextLabel ?? null,
    passedSurahs: summary?.passedSurahs ?? 0,
    nextGate: findSurah(summary?.currentSurah ?? 0)?.name ?? null,
  };
}

function countsFor(rows: { studentId: string; attendance: AttendanceStatus | null; _count: number }[], studentId: string) {
  const counts: Partial<Record<AttendanceStatus, number>> = {};
  for (const row of rows) {
    if (row.studentId === studentId && row.attendance) counts[row.attendance] = row._count;
  }
  return counts;
}

