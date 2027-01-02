import { TRACK_ORDER } from '../common/ordering.js';
import { Injectable, Logger, type OnModuleInit } from '@nestjs/common';
import { Cron } from '@nestjs/schedule';
import { isAdministration, type StaffActor } from '../auth/staff.decorators.js';
import { ApiError } from '../common/api-error.js';
import { hijriDateTime } from '../common/hijri.js';
import { assertTrackFitsSection, trackFitsSection } from '../common/sections.js';
import { isUniqueViolation } from '../common/staff-api.js';
import type { Prisma } from '../generated/prisma/client.js';
import { AuditService } from '../prisma/audit.service.js';
import { CIRCLE_SUPERVISOR_SELECT } from '../common/supervision.js';
import { PHONE_SELECT, phoneOf } from '../common/student-phone.js';
import { PrismaService } from '../prisma/prisma.service.js';
import { admissionRoom, VoiceService } from '../voice/voice.service.js';
import { NotificationsService } from './notifications.service.js';
import { PlanService } from './plan.service.js';
import { admissionCallText, SettingsService } from './settings.service.js';
import { ORIGINAL_TRACK } from './track-change.service.js';

export interface AdmissionDecision {
  accepted: boolean;
  score: number | null;
  note: string | null;
  /**
   * The track the tester puts the student on when accepting. Left out, the student keeps the track she has,
   * or chooses one herself in the app once accepted.
   */
  trackId?: string | null;
  /** Where the stabilization track begins. Al-Kahf when not given. */
  trackStart?: 'KAHF' | 'FATIHA' | null;
}

export interface AssignTest {
  /** The tester: a teacher, or the supervisor or administration member assigning it, to hold the test themselves. */
  teacherId: string;
  /**
   * ISO time. The supervisor and the administration may always set it, whatever the scheduling setting.
   * Null leaves it open, for the student to book from the tester's free times or for a time set later.
   */
  scheduledAt: string | null;
}

export interface AdmissionNotice {
  title: string;
  body: string;
  /** Left out, it goes to every student in `group`. */
  studentIds?: string[];
  /** Without studentIds: those waiting for the test (the default), or the waitlist (the administration only). */
  group?: 'PENDING' | 'WAITLISTED';
}

const OPEN = ['SCHEDULED', 'IN_PROGRESS'] as const;
/** Students this page acts on: waiting for the test, or not accepted. The administration also reaches the waitlist. */
const ACTIONABLE = ['PENDING', 'REJECTED'] as const;
const actionable = (staff: StaffActor) => (isAdministration(staff) ? [...ACTIONABLE, 'WAITLISTED' as const] : [...ACTIONABLE]);
const FALLBACK_TIME_ZONE = 'Asia/Riyadh';
// Allows for a slow request when picking a time that starts now.
const SCHEDULE_GRACE_MS = 5 * 60 * 1000;
const SLOT_LIMIT = 60;
const MINUTE_MS = 60 * 1000;
/** How long before the test's time the student is reminded of it. */
const REMIND_MINUTES = 10;
/** Once the test begins without her, she is called again each minute, this many times. */
const MAX_CALLS = 3;
/** The tester may also call her by hand, with this long between two calls. */
const CALL_GAP_MS = 30 * 1000;
const CALL_MESSAGE = {
  type: 'GENERAL',
  title: 'اختبار القبول بدأ وهو بانتظارك',
  body: 'غرفة الاختبار مفتوحة الآن، {{ادخل|ادخلي}} من التطبيق.',
} as const;

/** «دقيقة», «دقيقتين», «10 دقائق», after «بعد». Only up to REMIND_MINUTES. */
const minutesLabel = (minutes: number) => (minutes <= 1 ? 'دقيقة' : minutes === 2 ? 'دقيقتين' : `${minutes} دقائق`);

/** The last test held comes first: the one a result is for. */
const LATEST_TEST = [{ endedAt: { sort: 'desc', nulls: 'last' } }, { createdAt: 'desc' }] satisfies Prisma.AdmissionTestOrderByWithRelationInput[];

const notFound = () => new ApiError(404, 'not_found');

const TEST_SELECT = {
  id: true,
  status: true,
  scheduledAt: true,
  startedAt: true,
  teacher: { select: { id: true, fullName: true, role: true } },
} satisfies Prisma.AdmissionTestSelect;

type TestRow = Prisma.AdmissionTestGetPayload<{ select: typeof TEST_SELECT }>;

/**
 * `teacher` is whoever gives the test: usually the assigned teacher, or the supervisor or the administration
 * when they hold the session themselves. `role` tells the student which.
 */
const toTest = (row: TestRow) => ({
  id: row.id,
  status: row.status,
  scheduledAt: row.scheduledAt,
  startedAt: row.startedAt,
  teacher: row.teacher ? { id: row.teacher.id, name: row.teacher.fullName, role: row.teacher.role } : null,
});

/**
 * The open test, and whether one was held already: with none open, she waits for its result. `noShowAt` is when the
 * last one she didn't come to began, if none was held.
 */
function testsOf(rows: (TestRow & { noShow: boolean })[]) {
  const open = rows.find(({ status }) => status !== 'COMPLETED');
  const over = rows.filter(({ status }) => status === 'COMPLETED');
  const tested = over.some(({ noShow }) => !noShow);
  const missed = tested ? [] : over.map(({ startedAt }) => startedAt?.getTime() ?? 0);
  return { test: open ? toTest(open) : null, tested, noShowAt: missed.length > 0 ? new Date(Math.max(...missed)) : null };
}

/** «الاثنين، 10 شعبان في 7:30 م» on the reader's own clock. */
function formatTime(at: Date, timeZone: string | null): string {
  try {
    return hijriDateTime(at, timeZone ?? FALLBACK_TIME_ZONE);
  } catch {
    return hijriDateTime(at, FALLBACK_TIME_ZONE);
  }
}

/**
 * The recitation test before a student starts. The supervisor assigns a teacher, the time is set by
 * whoever the settings allow, the teacher tests her in the admission room, and records the result.
 * A student's plan begins only once accepted.
 */
@Injectable()
export class AdmissionService implements OnModuleInit {
  /** The rooms of tests just begun that the student has come into, so she isn't called again if she drops out of one. */
  private readonly entered = new Set<string>();
  private readonly logger = new Logger(AdmissionService.name);
  /** When the tester last called the student by hand, by test. */
  private readonly calledAt = new Map<string, number>();

  constructor(
    private readonly prisma: PrismaService,
    private readonly plans: PlanService,
    private readonly notifications: NotificationsService,
    private readonly settings: SettingsService,
    private readonly voice: VoiceService,
    private readonly audit: AuditService,
  ) {}

  onModuleInit(): void {
    const prefix = admissionRoom('');
    this.voice.onStudentJoined((roomId) => {
      if (!roomId.startsWith(prefix)) return;
      this.entered.add(roomId);
      // Kept with the test too, so a server restart in the middle of it doesn't make her absent.
      this.prisma.admissionTest
        .updateMany({ where: { id: roomId.slice(prefix.length), studentJoinedAt: null }, data: { studentJoinedAt: new Date() } })
        .catch((error: unknown) => this.logger.error('Could not record a student coming into her admission test', error));
    });
  }

  /** Reminds a student shortly before her test's time, once for each time set. */
  @Cron('* * * * *')
  async remindBeforeTest(now = new Date()): Promise<number> {
    const tests = await this.prisma.admissionTest.findMany({
      where: { status: 'SCHEDULED', scheduledAt: { gt: now, lte: new Date(now.getTime() + REMIND_MINUTES * MINUTE_MS) }, student: { status: 'ACTIVE' } },
      select: { id: true, studentId: true, scheduledAt: true },
    });
    let sent = 0;
    for (const { id, studentId, scheduledAt } of tests) {
      const minutes = Math.ceil((scheduledAt!.getTime() - now.getTime()) / MINUTE_MS);
      sent += await this.notifications.send([studentId], {
        type: 'GENERAL',
        title: 'اقترب موعد اختبار القبول',
        body: `يبدأ اختبارك بعد ${minutesLabel(minutes)}. {{افتح|افتحي}} التطبيق {{وكن مستعدًا|وكوني مستعدة}}.`,
        dedupeKey: `admission-soon:${id}:${scheduledAt!.getTime()}`,
      });
    }
    return sent;
  }

  /** Calls a student whose test has begun without her, each minute until she comes into the room, MAX_CALLS times at most. */
  @Cron('* * * * *')
  async callToTest(now = new Date()): Promise<number> {
    const tests = await this.prisma.admissionTest.findMany({
      where: {
        status: 'IN_PROGRESS',
        startedAt: { gt: new Date(now.getTime() - (MAX_CALLS + 1) * MINUTE_MS), lte: new Date(now.getTime() - MINUTE_MS) },
        student: { status: 'ACTIVE' },
      },
      select: { id: true, studentId: true, startedAt: true },
    });
    let sent = 0;
    for (const { id, studentId, startedAt } of tests) {
      const room = admissionRoom(id);
      if (this.entered.has(room) || this.voice.present(room).has(studentId)) continue;
      const call = Math.floor((now.getTime() - startedAt!.getTime()) / MINUTE_MS);
      sent += await this.notifications.send([studentId], { ...CALL_MESSAGE, dedupeKey: `admission-call:${id}:${startedAt!.getTime()}:${call}` });
    }
    return sent;
  }

  // ---------- Supervisor and administration ----------

  /**
   * Waiting students first, and apart from them those accepted, with their result. The phone number is here because
   * whoever runs the test must reach them.
   */
  async list(staff: StaffActor) {
    const [circleTimeOf, { scheduling }, accepted, rows] = await Promise.all([
      this.settings.circleTimesById(),
      this.settings.get('admission'),
      this.accepted(staff),
      this.prisma.user.findMany({
        // The waitlist shows to the administration only: it holds back students the program has no room for yet.
        where: { role: 'STUDENT', status: 'ACTIVE', admissionStatus: { in: actionable(staff) } },
        orderBy: [{ admissionStatus: 'asc' }, { createdAt: 'asc' }],
        take: 1000,
        select: {
          id: true,
          fullName: true,
          ...PHONE_SELECT,
          country: true,
          ageBand: true,
          circleTime: true,
          section: true,
          createdAt: true,
          admissionStatus: true,
          admissionScore: true,
          admissionNote: true,
          admissionDecidedAt: true,
          trackTemplate: { select: { name: true } },
          admissionTests: { where: { status: { in: [...OPEN, 'COMPLETED'] } }, select: { ...TEST_SELECT, noShow: true } },
        },
      }),
    ]);
    return {
      scheduling,
      applicants: rows.map((row) => ({
        id: row.id,
        name: row.fullName,
        phone: phoneOf(row),
        country: row.country,
        ageBand: row.ageBand,
        circleTime: circleTimeOf(row.circleTime),
        section: row.section,
        track: row.trackTemplate?.name ?? null,
        createdAt: row.createdAt,
        status: row.admissionStatus,
        score: row.admissionScore === null ? null : Number(row.admissionScore),
        note: row.admissionNote,
        decidedAt: row.admissionDecidedAt,
        ...testsOf(row.admissionTests),
      })),
      accepted,
    };
  }

  /** The students accepted, latest first, with the score and who tested them. */
  private async accepted(staff: StaffActor) {
    const rows = await this.prisma.user.findMany({
      where: { role: 'STUDENT', status: 'ACTIVE', admissionStatus: 'ACCEPTED', admissionDecidedAt: { not: null } },
      orderBy: { admissionDecidedAt: 'desc' },
      take: 1000,
      select: {
        id: true,
        fullName: true,
        ...PHONE_SELECT,
        section: true,
        admissionScore: true,
        admissionNote: true,
        admissionDecidedAt: true,
        trackTemplate: { select: { name: true } },
        admissionTests: { where: { status: 'COMPLETED', noShow: false }, orderBy: LATEST_TEST, take: 1, select: { teacher: { select: { fullName: true } } } },
        memberships: { where: { leftAt: null }, take: 1, select: { circle: { select: { name: true, ...CIRCLE_SUPERVISOR_SELECT } } } },
      },
    });
    return rows.map((row) => {
      const circle = row.memberships[0]?.circle;
      return {
        id: row.id,
        name: row.fullName,
        phone: phoneOf(row),
        section: row.section,
        track: row.trackTemplate?.name ?? null,
        score: row.admissionScore === null ? null : Number(row.admissionScore),
        note: row.admissionNote,
        decidedAt: row.admissionDecidedAt,
        tested: row.admissionTests.length > 0,
        tester: row.admissionTests[0]?.teacher?.fullName ?? null,
        circle: circle?.name ?? null,
        /** A supervisor opens the files of her own circles only, and an employee needs the permission for students. */
        canOpen: staff.role === 'ADMIN' || (staff.role === 'EMPLOYEE' ? staff.permissions.includes('students.manage') : circle?.teacher?.supervisorId === staff.id),
      };
    });
  }

  /**
   * A notice from the supervisor or the administration to students on this page: those chosen, who must still be
   * waiting or not accepted, or else every one still waiting. Returns how many it reached.
   */
  async notify(staff: StaffActor, { title, body, studentIds, group = 'PENDING' }: AdmissionNotice) {
    if (group === 'WAITLISTED' && !isAdministration(staff)) throw new ApiError(403, 'forbidden');
    const rows = await this.prisma.user.findMany({
      where: {
        role: 'STUDENT',
        status: 'ACTIVE',
        ...(studentIds ? { id: { in: studentIds }, admissionStatus: { in: actionable(staff) } } : { admissionStatus: group }),
      },
      select: { id: true },
    });
    const recipients = await this.notifications.send(
      rows.map(({ id }) => id),
      { type: 'GENERAL', title, body },
    );
    const target = studentIds?.length === 1 ? { type: 'student', id: studentIds[0] } : { type: 'admissions', id: group === 'WAITLISTED' ? 'waitlist' : 'waiting' };
    await this.audit.record(staff, 'admission.notify', target, { title, recipients });
    return { recipients };
  }

  /** Teachers a supervisor may give a test to: those assigned to her. The administration sees every active teacher. */
  async teachers(staff: StaffActor) {
    const rows = await this.prisma.user.findMany({
      where: { role: 'TEACHER', status: 'ACTIVE', ...(isAdministration(staff) ? {} : { supervisorId: staff.id }) },
      orderBy: { fullName: 'asc' },
      select: { id: true, fullName: true, section: true, supervisor: { select: { fullName: true } } },
    });
    return rows.map((row) => ({ id: row.id, name: row.fullName, section: row.section, supervisor: row.supervisor?.fullName ?? null }));
  }

  /**
   * Gives the test to a teacher, or to the one assigning it to hold it themselves, or moves it to another tester
   * or time. A test in progress can't move.
   */
  async assign(staff: StaffActor, studentId: string, { teacherId, scheduledAt }: AssignTest) {
    const { scheduling } = await this.settings.get('admission');
    const self = teacherId === staff.id;
    const at = scheduledAt === null ? null : new Date(scheduledAt);
    if (at && at.getTime() < Date.now() - SCHEDULE_GRACE_MS) throw new ApiError(400, 'time_in_past');

    const [student, teacher] = await Promise.all([
      this.prisma.user.findFirst({
        where: { id: studentId, role: 'STUDENT', admissionStatus: { in: actionable(staff) } },
        select: { id: true, fullName: true, timeZone: true, section: true },
      }),
      this.prisma.user.findFirst({
        where: self
          ? { id: staff.id, status: 'ACTIVE' }
          : { id: teacherId, role: 'TEACHER', status: 'ACTIVE', ...(isAdministration(staff) ? {} : { supervisorId: staff.id }) },
        select: { id: true, section: true },
      }),
    ]);
    if (!student || !teacher) throw notFound();
    // A man tests the men's section, and a woman the women's. The administration holding it itself is program-wide.
    if (!(self && isAdministration(staff)) && student.section !== teacher.section) throw new ApiError(409, 'section_mismatch');

    const test = await this.prisma.$transaction(async (tx) => {
      // A test given to a student on the waitlist takes her off it, to the test, alone.
      await tx.user.updateMany({ where: { id: studentId, admissionStatus: 'WAITLISTED' }, data: { admissionStatus: 'PENDING' } });
      const open = await tx.admissionTest.findFirst({ where: { studentId, status: { in: [...OPEN] } }, select: { id: true, status: true } });
      if (open?.status === 'IN_PROGRESS') throw new ApiError(409, 'test_in_progress');
      if (open) {
        // A booked time belongs to the teacher who offered it, so a new teacher or time frees it.
        await tx.admissionSlot.updateMany({ where: { testId: open.id }, data: { testId: null } });
        return tx.admissionTest.update({ where: { id: open.id }, data: { teacherId, scheduledAt: at }, select: TEST_SELECT });
      }
      return tx.admissionTest.create({ data: { studentId, teacherId, scheduledAt: at }, select: TEST_SELECT });
    });

    const studentMayBook = at === null && scheduling !== 'SUPERVISOR';
    await this.notifications.send([studentId], {
      type: 'GENERAL',
      title: at ? 'تحدد موعد اختبار القبول' : 'اختبار القبول',
      body: at
        ? `موعد اختبار التلاوة ${formatTime(at, student.timeZone)}، {{وستدخل|وستدخلين}} غرفة الاختبار من التطبيق.`
        : studentMayBook
          ? '{{اختر|اختاري}} موعدًا مناسبًا لاختبار التلاوة من التطبيق.'
          : 'ستحدد الإدارة موعد اختبار التلاوة قريبًا.',
    });
    if (!self) {
      await this.notifications.send([teacherId], {
        type: 'GENERAL',
        title: 'أُسند إليك اختبار قبول',
        body: at ? `${student.fullName} · ${formatTime(at, null)}` : student.fullName,
      });
    }
    await this.audit.record(staff, 'admission.assign', { type: 'student', id: studentId }, { teacherId, scheduledAt });
    return toTest(test);
  }

  /** The tracks a tester may put a student on. A track with online recitation is for the women's section only. */
  async tracks() {
    const rows = await this.prisma.trackTemplate.findMany({
      // A review track is given after the test too, to a student who holds what it reviews. A closed track takes no one.
      where: { active: true, enrollmentOpen: true, kind: { in: ['MEMORIZATION', 'REVIEW'] } },
      orderBy: TRACK_ORDER,
      select: { id: true, code: true, name: true, kind: true, recitationMode: true, startChoice: true },
    });
    return rows.map((row) => ({
      id: row.id,
      code: row.code,
      name: row.name,
      kind: row.kind,
      /** Whether whoever joins it chooses to begin at Al-Kahf or at Al-Fatiha. */
      startChoice: row.startChoice,
      forMen: trackFitsSection(row.recitationMode, 'MEN'),
      forWomen: trackFitsSection(row.recitationMode, 'WOMEN'),
    }));
  }

  /** Records the result. The supervisor may, and so may the teacher who gave the test. */
  async decide(staff: StaffActor, studentId: string, { accepted, score, note, trackId, trackStart }: AdmissionDecision): Promise<void> {
    // The administration may accept a student straight from the waitlist, with or without a test.
    const from = actionable(staff);
    const student = await this.prisma.user.findFirst({
      where: { id: studentId, role: 'STUDENT', admissionStatus: { in: from } },
      select: { section: true, trackStart: true, trackTemplateId: true },
    });
    if (!student) throw notFound();

    // The tester may choose the track on acceptance. Otherwise the student chooses it in the app.
    let trackData: Pick<Prisma.UserUncheckedUpdateManyInput, 'trackTemplateId' | 'trackId' | 'trackStart'> = {};
    if (accepted && trackId) {
      const track = await this.prisma.trackTemplate.findFirst({
        where: { id: trackId, active: true, enrollmentOpen: true, kind: { in: ['MEMORIZATION', 'REVIEW'] } },
        select: { id: true, code: true, recitationMode: true, startChoice: true },
      });
      if (!track) throw new ApiError(409, 'track_closed');
      assertTrackFitsSection(track.recitationMode, student.section);
      trackData = {
        trackTemplateId: track.id,
        trackId: ORIGINAL_TRACK[track.code as keyof typeof ORIGINAL_TRACK] ?? null,
        // Only a track set to offer it has a starting point.
        trackStart: track.startChoice ? (trackStart ?? student.trackStart ?? 'KAHF') : null,
      };
    }

    const { count } = await this.prisma.user.updateMany({
      where: { id: studentId, role: 'STUDENT', admissionStatus: { in: from } },
      data: {
        admissionStatus: accepted ? 'ACCEPTED' : 'REJECTED',
        admissionScore: score,
        admissionNote: note,
        admissionDecidedAt: new Date(),
        ...trackData,
      },
    });
    if (count !== 1) throw notFound();

    await this.closeOpenTests(studentId);
    // A score means she was tested after all, by phone say.
    if (score !== null) await this.prisma.admissionTest.updateMany({ where: { studentId, teacherId: staff.id, noShow: true }, data: { noShow: false } });
    if (accepted) await this.plans.startPlan(studentId);
    const hasTrack = Boolean(trackData.trackTemplateId ?? student.trackTemplateId);
    await this.notifications.send([studentId], {
      type: 'GENERAL',
      title: accepted ? 'تم قبولك في البرنامج' : 'نتيجة اختبار القبول',
      body: accepted
        ? hasTrack
          ? '{{اجتزت|اجتزتِ}} اختبار التلاوة، وبدأت خطتك الآن. بارك الله فيك.'
          : '{{اجتزت|اجتزتِ}} اختبار التلاوة. {{اختر|اختاري}} مسارك من التطبيق لتبدأ خطتك. بارك الله فيك.'
        : (note ?? 'لم يتم القبول هذه المرة، ويمكنك إعادة الاختبار لاحقًا.'),
    });
    await this.audit.record(staff, accepted ? 'admission.accept' : 'admission.reject', { type: 'student', id: studentId }, { score, trackId: trackData.trackTemplateId ?? null });
  }

  /**
   * Takes one student off the waitlist, as opening enrollment does for all: to the test when one is required, where
   * she books a time or waits for one, or straight into her plan when none is. The administration only.
   */
  async release(staff: StaffActor, studentId: string): Promise<{ status: 'PENDING' | 'ACCEPTED' }> {
    if (!isAdministration(staff)) throw new ApiError(403, 'forbidden');
    const { required } = await this.settings.get('admission');
    const status = required ? 'PENDING' : 'ACCEPTED';
    const { count } = await this.prisma.user.updateMany({
      where: { id: studentId, role: 'STUDENT', admissionStatus: 'WAITLISTED' },
      data: { admissionStatus: status, ...(required ? {} : { admissionDecidedAt: new Date() }) },
    });
    if (count !== 1) throw notFound();
    if (!required) await this.plans.startPlan(studentId);
    await this.notifications.send([studentId], {
      type: 'GENERAL',
      title: 'انتهت فترة الانتظار',
      body: required
        ? 'انتقل حسابك إلى اختبار القبول. {{افتح|افتحي}} التطبيق لمتابعة الخطوة التالية.'
        : 'بدأت خطتك. {{افتح|افتحي}} التطبيق {{وابدأ|وابدئي}} وردك.',
    });
    await this.audit.record(staff, 'admission.release', { type: 'student', id: studentId }, { status });
    return { status };
  }

  /**
   * Accepts a student whom staff put in a circle without the admission test. Her open tests are closed, as on a
   * decision. The caller starts her plan once she is in the circle. Does nothing for a student already accepted.
   */
  async admitWithoutTest(staff: StaffActor, studentId: string): Promise<void> {
    // The administration putting a student from the waitlist in a circle lets her through as well.
    const { count } = await this.prisma.user.updateMany({
      where: { id: studentId, role: 'STUDENT', admissionStatus: { in: actionable(staff) } },
      data: { admissionStatus: 'ACCEPTED', admissionScore: null, admissionNote: null, admissionDecidedAt: new Date() },
    });
    if (count !== 1) return;
    await this.closeOpenTests(studentId);
    await this.notifications.send([studentId], {
      type: 'GENERAL',
      title: 'تم قبولك في البرنامج',
      body: '{{انضممت|انضممتِ}} إلى حلقتك، وبدأت خطتك الآن. بارك الله فيك.',
    });
    await this.audit.record(staff, 'admission.waive', { type: 'student', id: studentId });
  }

  /**
   * The admission tests with a time, soonest first: those still to be held, including any whose time passed
   * without starting, and those in the room now. Each with its student and tester, for the schedule.
   */
  async schedule() {
    const rows = await this.prisma.admissionTest.findMany({
      where: {
        OR: [{ status: 'IN_PROGRESS' }, { status: 'SCHEDULED', scheduledAt: { not: null } }],
        student: { admissionStatus: { in: ['PENDING', 'REJECTED'] } },
      },
      orderBy: { scheduledAt: { sort: 'asc', nulls: 'last' } },
      take: 300,
      select: { ...TEST_SELECT, student: { select: { id: true, fullName: true, ...PHONE_SELECT, section: true } } },
    });
    return rows.map(({ student, ...row }) => ({
      ...toTest(row),
      studentInRoom: this.inRoom(row, student.id),
      student: { id: student.id, name: student.fullName, phone: phoneOf(student), section: student.section },
    }));
  }

  /**
   * The supervisor or the administration holds the test session with a waiting student themselves, now: the
   * student's open test becomes theirs and starts, or one is made for them. A supervisor tests her own section
   * only. Calling it again for one's own session in progress just returns it, to go back into the room.
   */
  async host(staff: StaffActor, studentId: string) {
    const [student, host] = await Promise.all([
      this.prisma.user.findFirst({
        where: { id: studentId, role: 'STUDENT', admissionStatus: { in: actionable(staff) } },
        select: { id: true, section: true },
      }),
      this.prisma.user.findUniqueOrThrow({ where: { id: staff.id }, select: { section: true, role: true } }),
    ]);
    if (!student) throw notFound();
    if (!isAdministration(staff) && host.section !== student.section) throw new ApiError(409, 'section_mismatch');

    const { test, previousTeacherId, resumed } = await this.prisma.$transaction(async (tx) => {
      await tx.user.updateMany({ where: { id: studentId, admissionStatus: 'WAITLISTED' }, data: { admissionStatus: 'PENDING' } });
      const open = await tx.admissionTest.findFirst({
        where: { studentId, status: { in: [...OPEN] } },
        select: { id: true, status: true, teacherId: true, scheduledAt: true },
      });
      if (open?.status === 'IN_PROGRESS') {
        if (open.teacherId !== staff.id) throw new ApiError(409, 'test_in_progress');
        return { test: await tx.admissionTest.findUniqueOrThrow({ where: { id: open.id }, select: TEST_SELECT }), previousTeacherId: null, resumed: true };
      }
      const startedAt = new Date();
      if (open) {
        const own = open.teacherId === staff.id;
        // A time booked with the assigned teacher is hers, so taking the test over frees it.
        if (!own) await tx.admissionSlot.updateMany({ where: { testId: open.id }, data: { testId: null } });
        const { count } = await tx.admissionTest.updateMany({
          where: { id: open.id, status: 'SCHEDULED' },
          // A session one scheduled oneself keeps its time.
          data: { teacherId: staff.id, status: 'IN_PROGRESS', startedAt, scheduledAt: own && open.scheduledAt ? open.scheduledAt : startedAt },
        });
        if (count !== 1) throw new ApiError(409, 'test_in_progress');
        return {
          test: await tx.admissionTest.findUniqueOrThrow({ where: { id: open.id }, select: TEST_SELECT }),
          previousTeacherId: open.teacherId !== staff.id ? open.teacherId : null,
          resumed: false,
        };
      }
      const created = await tx.admissionTest.create({
        data: { studentId, teacherId: staff.id, status: 'IN_PROGRESS', startedAt, scheduledAt: startedAt },
        select: TEST_SELECT,
      });
      return { test: created, previousTeacherId: null, resumed: false };
    });

    if (resumed) return toTest(test);

    const hostTitle = host.role === 'SUPERVISOR' ? '{{المشرف|المشرفة}}' : 'الإدارة';
    await this.notifications.send([studentId], {
      type: 'GENERAL',
      title: 'بدأت جلسة اختبار القبول',
      body: `${hostTitle} في غرفة الاختبار الآن، {{فادخل|فادخلي}} من التطبيق.`,
    });
    if (previousTeacherId) {
      const name = (await this.prisma.user.findUnique({ where: { id: studentId }, select: { fullName: true } }))?.fullName ?? '';
      await this.notifications.send([previousTeacherId], {
        type: 'GENERAL',
        title: 'تولّت الإدارة اختبار قبول',
        body: `${name} · لم يعد هذا الاختبار مسندًا إليك.`,
      });
    }
    await this.audit.record(staff, 'admission.host', { type: 'student', id: studentId }, { testId: test.id });
    return toTest(test);
  }

  /** Ends the session this staff member holds. The result is recorded apart, from the decision. */
  async hostEnd(staff: StaffActor, testId: string): Promise<void> {
    await this.end(staff, testId);
  }

  /** The way into the room of a session this staff member holds. */
  hostVoiceTicket(staff: StaffActor, testId: string) {
    return this.voice.ticketForAdmissionTeacher(staff.id, testId);
  }

  private closeRoom(testId: string): void {
    this.voice.endAdmissionRoom(testId);
    this.entered.delete(admissionRoom(testId));
    this.calledAt.delete(testId);
  }

  /** The tester calls the student to a test that has begun, while she isn't in its room. Also after she dropped out of it. */
  async call(staff: StaffActor, testId: string, now = Date.now()): Promise<void> {
    const test = await this.prisma.admissionTest.findFirst({
      where: { id: testId, teacherId: staff.id, status: 'IN_PROGRESS' },
      select: { studentId: true },
    });
    if (!test) throw await this.stateError(staff, testId);
    if (this.voice.present(admissionRoom(testId)).has(test.studentId)) throw new ApiError(409, 'student_in_room');
    const waitMs = (this.calledAt.get(testId) ?? 0) + CALL_GAP_MS - now;
    if (waitMs > 0) throw new ApiError(409, 'called_just_now', { retryAfterSeconds: Math.ceil(waitMs / 1000) });
    this.calledAt.set(testId, now);
    await this.notifications.send([test.studentId], { ...CALL_MESSAGE, dedupeKey: `admission-call-now:${testId}:${now}` });
  }

  /** The WhatsApp message for this test's student, as the administration wrote it for her section, with the app's link. */
  async callText(staff: StaffActor, testId: string): Promise<{ text: string }> {
    const [test, message] = await Promise.all([
      this.prisma.admissionTest.findFirst({ where: { id: testId, teacherId: staff.id }, select: { student: { select: { section: true } } } }),
      this.settings.get('admissionCall'),
    ]);
    if (!test) throw notFound();
    return { text: admissionCallText(message, test.student.section) };
  }

  /** Whether the student is in the room of a test that has begun, so her tester's list knows if she needs calling. */
  private inRoom(test: { id: string; status: string }, studentId: string): boolean {
    return test.status === 'IN_PROGRESS' && this.voice.present(admissionRoom(test.id)).has(studentId);
  }

  /** A decision ends whatever test was still open: one in the room is finished, one not yet held is cancelled. */
  private async closeOpenTests(studentId: string): Promise<void> {
    const open = await this.prisma.admissionTest.findMany({ where: { studentId, status: { in: [...OPEN] } }, select: { id: true, status: true } });
    for (const test of open) {
      if (test.status === 'IN_PROGRESS') {
        await this.prisma.admissionTest.updateMany({ where: { id: test.id, status: 'IN_PROGRESS' }, data: { status: 'COMPLETED', endedAt: new Date() } });
        this.closeRoom(test.id);
      } else {
        await this.prisma.$transaction([
          this.prisma.admissionSlot.updateMany({ where: { testId: test.id }, data: { testId: null } }),
          this.prisma.admissionTest.updateMany({ where: { id: test.id, status: 'SCHEDULED' }, data: { status: 'CANCELLED' } }),
        ]);
      }
    }
  }

  // ---------- Teacher ----------

  /**
   * The tests given to this teacher: open ones by time, and those she finished without a decision yet. One the student
   * didn't come to leaves the list once she has another.
   */
  async teacherTests(teacher: StaffActor) {
    const rows = await this.prisma.admissionTest.findMany({
      where: {
        teacherId: teacher.id,
        OR: [{ status: { in: [...OPEN] } }, { status: 'COMPLETED', noShow: false, student: { admissionStatus: 'PENDING' } },
          { status: 'COMPLETED', noShow: true, student: { admissionStatus: 'PENDING', admissionTests: { none: { status: { in: [...OPEN] } } } } },
        ],
      },
      orderBy: [{ scheduledAt: { sort: 'asc', nulls: 'last' } }, { createdAt: 'asc' }],
      take: 200,
      select: {
        ...TEST_SELECT,
        endedAt: true,
        noShow: true,
        student: { select: { id: true, fullName: true, ...PHONE_SELECT, country: true, ageBand: true, section: true, trackTemplate: { select: { name: true } } } },
      },
    });
    return rows.map(({ student, endedAt, noShow, ...row }) => ({
      ...toTest(row),
      studentInRoom: this.inRoom(row, student.id),
      endedAt,
      noShow,
      student: {
        id: student.id,
        name: student.fullName,
        phone: phoneOf(student),
        country: student.country,
        ageBand: student.ageBand,
        section: student.section,
        track: student.trackTemplate?.name ?? null,
      },
    }));
  }

  /** The results of the tests this teacher gave, latest first. One tested again since by someone else is not hers. */
  async teacherResults(teacher: StaffActor) {
    const rows = await this.prisma.user.findMany({
      where: {
        role: 'STUDENT',
        admissionStatus: { in: ['ACCEPTED', 'REJECTED'] },
        admissionDecidedAt: { not: null },
        admissionTests: { some: { teacherId: teacher.id, status: 'COMPLETED' } },
      },
      orderBy: { admissionDecidedAt: 'desc' },
      take: 500,
      select: {
        id: true,
        fullName: true,
        section: true,
        admissionStatus: true,
        admissionScore: true,
        admissionNote: true,
        admissionDecidedAt: true,
        trackTemplate: { select: { name: true } },
        admissionTests: { where: { status: 'COMPLETED' }, orderBy: LATEST_TEST, take: 1, select: { teacherId: true } },
      },
    });
    return rows
      .filter(({ admissionTests }) => admissionTests[0]?.teacherId === teacher.id)
      .map((row) => ({
        id: row.id,
        name: row.fullName,
        section: row.section,
        track: row.trackTemplate?.name ?? null,
        accepted: row.admissionStatus === 'ACCEPTED',
        score: row.admissionScore === null ? null : Number(row.admissionScore),
        note: row.admissionNote,
        decidedAt: row.admissionDecidedAt,
      }));
  }

  async start(teacher: StaffActor, testId: string) {
    const { count } = await this.prisma.admissionTest.updateMany({
      where: { id: testId, teacherId: teacher.id, status: 'SCHEDULED' },
      data: { status: 'IN_PROGRESS', startedAt: new Date() },
    });
    if (count !== 1) throw await this.stateError(teacher, testId);
    const test = await this.prisma.admissionTest.findUniqueOrThrow({ where: { id: testId }, select: { studentId: true } });
    await this.notifications.send([test.studentId], {
      type: 'GENERAL',
      title: 'بدأ اختبار القبول',
      body: '{{المعلم|المعلمة}} في غرفة الاختبار الآن، {{فادخل|فادخلي}} من التطبيق.',
    });
  }

  /**
   * Ends the test. One the student never came into has no result to wait for: it is a no-show, or, if it was begun and
   * ended before its time, still hers to come to, so it goes back to being scheduled.
   */
  async end(teacher: StaffActor, testId: string) {
    const where = { id: testId, teacherId: teacher.id, status: 'IN_PROGRESS' as const };
    const test = await this.prisma.admissionTest.findFirst({ where, select: { studentId: true, scheduledAt: true, studentJoinedAt: true } });
    if (!test) throw await this.stateError(teacher, testId);
    const room = admissionRoom(testId);
    const noShow = test.studentJoinedAt === null && !this.entered.has(room) && !this.voice.present(room).has(test.studentId);
    const now = new Date();
    const stillToCome = noShow && test.scheduledAt !== null && test.scheduledAt > now;
    const { count } = await this.prisma.admissionTest.updateMany({
      where,
      data: stillToCome ? { status: 'SCHEDULED', startedAt: null } : { status: 'COMPLETED', endedAt: now, noShow },
    });
    if (count !== 1) throw await this.stateError(teacher, testId);
    this.closeRoom(testId);
  }

  /** The teacher who gave the test records its result, during it or after. */
  async teacherDecide(teacher: StaffActor, testId: string, decision: AdmissionDecision) {
    const test = await this.prisma.admissionTest.findFirst({
      where: { id: testId, teacherId: teacher.id, status: { in: ['IN_PROGRESS', 'COMPLETED'] } },
      select: { studentId: true },
    });
    if (!test) throw await this.stateError(teacher, testId);
    await this.decide(teacher, test.studentId, decision);
    await this.prisma.admissionTest.updateMany({ where: { id: testId, noShow: true }, data: { noShow: false } });
  }

  async slots(teacher: StaffActor) {
    const rows = await this.prisma.admissionSlot.findMany({
      where: {
        teacherId: teacher.id,
        OR: [
          { startsAt: { gte: new Date() } },
          { test: { status: { in: [...OPEN] } } },
          { stageSession: { status: { in: ['WAITING', 'SCHEDULED', 'IN_PROGRESS'] } } },
        ],
      },
      orderBy: { startsAt: 'asc' },
      select: {
        id: true,
        startsAt: true,
        test: { select: { student: { select: { fullName: true } } } },
        stageSession: { select: { stage: true, student: { select: { fullName: true } } } },
      },
    });
    // A time is shared by admission tests and stage exams, so it shows whichever booked it.
    return rows.map((row) => ({
      id: row.id,
      startsAt: row.startsAt,
      bookedBy: row.test?.student.fullName ?? row.stageSession?.student.fullName ?? null,
      bookedFor: row.test ? ('ADMISSION' as const) : row.stageSession ? ('STAGE_EXAM' as const) : null,
    }));
  }

  async addSlot(teacher: StaffActor, startsAt: string) {
    const at = new Date(startsAt);
    if (at.getTime() < Date.now()) throw new ApiError(400, 'time_in_past');
    const upcoming = await this.prisma.admissionSlot.count({ where: { teacherId: teacher.id, startsAt: { gte: new Date() } } });
    if (upcoming >= SLOT_LIMIT) throw new ApiError(409, 'too_many_slots');
    try {
      const slot = await this.prisma.admissionSlot.create({ data: { teacherId: teacher.id, startsAt: at }, select: { id: true, startsAt: true } });
      return { ...slot, bookedBy: null, bookedFor: null };
    } catch (error) {
      if (isUniqueViolation(error)) throw new ApiError(409, 'slot_exists');
      throw error;
    }
  }

  /** Only a free time can be removed. A booked one has a student counting on it. */
  async removeSlot(teacher: StaffActor, slotId: string): Promise<void> {
    const { count } = await this.prisma.admissionSlot.deleteMany({ where: { id: slotId, teacherId: teacher.id, testId: null, stageSessionId: null } });
    if (count === 1) return;
    const exists = await this.prisma.admissionSlot.count({ where: { id: slotId, teacherId: teacher.id } });
    throw exists ? new ApiError(409, 'slot_booked') : notFound();
  }

  voiceTicketForTeacher(teacher: StaffActor, testId: string) {
    return this.voice.ticketForAdmissionTeacher(teacher.id, testId);
  }

  private async stateError(teacher: StaffActor, testId: string): Promise<ApiError> {
    const exists = await this.prisma.admissionTest.count({ where: { id: testId, teacherId: teacher.id } });
    return exists ? new ApiError(409, 'invalid_test_state') : notFound();
  }

  // ---------- Student ----------

  /** The student's own test, and the teacher's free times when she may book one. */
  async forStudent(studentId: string) {
    const [{ scheduling }, row] = await Promise.all([
      this.settings.get('admission'),
      this.prisma.admissionTest.findFirst({
        where: { studentId, status: { in: [...OPEN] } },
        orderBy: { createdAt: 'desc' },
        select: { ...TEST_SELECT, teacherId: true },
      }),
    ]);
    const canBook = Boolean(row && row.status === 'SCHEDULED' && row.scheduledAt === null && row.teacherId && scheduling !== 'SUPERVISOR');
    const slots = canBook
      ? await this.prisma.admissionSlot.findMany({
          where: { teacherId: row!.teacherId!, testId: null, stageSessionId: null, startsAt: { gt: new Date() } },
          orderBy: { startsAt: 'asc' },
          take: 30,
          select: { id: true, startsAt: true },
        })
      : [];
    return { test: row ? toTest(row) : null, canBook, slots };
  }

  /** Books one of the teacher's free times. Two students taking the same time can't both get it. */
  async book(studentId: string, slotId: string) {
    const { scheduling } = await this.settings.get('admission');
    if (scheduling === 'SUPERVISOR') throw new ApiError(409, 'supervisor_picks_time');

    // She tests for a track, so she chooses it first.
    const student = await this.prisma.user.findUnique({ where: { id: studentId }, select: { trackTemplateId: true } });
    if (!student?.trackTemplateId) throw new ApiError(409, 'track_required');

    const booked = await this.prisma.$transaction(async (tx) => {
      const test = await tx.admissionTest.findFirst({
        where: { studentId, status: 'SCHEDULED', scheduledAt: null, teacherId: { not: null } },
        select: { id: true, teacherId: true },
      });
      if (!test) throw new ApiError(409, 'nothing_to_book');
      const slot = await tx.admissionSlot.findFirst({
        where: { id: slotId, teacherId: test.teacherId!, startsAt: { gt: new Date() } },
        select: { startsAt: true },
      });
      if (!slot) throw notFound();
      const { count } = await tx.admissionSlot.updateMany({ where: { id: slotId, testId: null, stageSessionId: null }, data: { testId: test.id } });
      if (count !== 1) throw new ApiError(409, 'slot_taken');
      return tx.admissionTest.update({ where: { id: test.id }, data: { scheduledAt: slot.startsAt }, select: { ...TEST_SELECT, student: { select: { fullName: true } } } });
    });

    if (booked.teacher) {
      await this.notifications.send([booked.teacher.id], {
        type: 'GENERAL',
        title: 'حُجز موعد اختبار قبول',
        body: `${booked.student.fullName} · ${formatTime(booked.scheduledAt!, null)}`,
      });
    }
    const { student: _student, ...test } = booked;
    return toTest(test);
  }

  voiceTicketForStudent(studentId: string, testId: string) {
    return this.voice.ticketForAdmissionStudent(studentId, testId);
  }
}
