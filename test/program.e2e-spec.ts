import zlib from 'node:zlib';
import argon2 from 'argon2';
import request from 'supertest';
import { randomId } from '../src/common/ids.js';
import { SURAHS } from '../src/common/surahs.js';
import { AdmissionService } from '../src/program/admission.service.js';
import { VoiceService } from '../src/voice/voice.service.js';
import { NotificationsService } from '../src/program/notifications.service.js';
import { programDate } from '../src/common/program-day.js';
import { createTestApp, keepStaffSignedIn, newPhone, nextWirdDay, register, type TestApp, finishWirdSteps, trackIdOf } from './helpers.js';

const ORIGIN = 'http://localhost:3000';
const PASSWORD = 'Sturdy-Pass-9271-xyz';
const MASTERED = { score: 9, segmentStatus: 'MASTERED', attendance: 'PRESENT' };
type Agent = ReturnType<typeof request.agent>;

const uniqueEmail = () => `${randomId().replace(/[^A-Za-z0-9]/g, 'x').toLowerCase()}@qimam.test`;
const dateOnly = (daysFromToday: number) => new Date(Date.now() + daysFromToday * 86_400_000);

describe('program', () => {
  let t: TestApp;
  let admin: Agent;
  /** The supervisors' ids: a teacher is assigned to one of them. */
  let supervisorAId: string;
  let supervisorBId: string;
  let supervisorA: Agent;
  let supervisorB: Agent;
  const agent = (): Agent => request.agent(t.app.getHttpServer()).set('Origin', ORIGIN);

  async function enroll(email: string): Promise<Agent> {
    const client = agent();
    await client.post('/v1/staff/auth/login').send({ identifier: email, password: PASSWORD }).expect(200);
    return client;
  }

  async function newStaff(role: 'TEACHER' | 'SUPERVISOR', supervisorId?: string, section: 'WOMEN' | 'MEN' = 'WOMEN') {
    const email = uniqueEmail();
    const { body } = await admin.post('/v1/admin/staff').send({ fullName: `${role} اختبار`, email, role, supervisorId, section }).expect(201);
    const created = body as { staff: { id: string }; setupToken: string };
    await agent().post('/v1/staff/auth/password/set').send({ token: created.setupToken, password: PASSWORD }).expect(204);
    if (role === 'SUPERVISOR') return { id: created.staff.id, client: await enroll(email), email };
    const client = agent();
    await client.post('/v1/staff/auth/login').send({ identifier: email, password: PASSWORD }).expect(200);
    return { id: created.staff.id, client, email };
  }

  const bearer = (token: string) => ({ Authorization: `Bearer ${token}` });

  async function newStudent(section: 'women' | 'men' = 'women') {
    const reg = await register(t, newPhone(), section);
    const { id } = (await t.http().get('/v1/me').set(bearer(reg.accessToken)).expect(200)).body as { id: string };
    return { ...reg, id };
  }

  /** A copy of the REGISTRATION track whose students recite by recording, so it is open to the men's section. */
  async function recordedTrack() {
    const { id: _id, code: _code, createdAt: _createdAt, updatedAt: _updatedAt, ...steady } = await t.prisma.trackTemplate.findUniqueOrThrow({ where: { code: 'steady' } });
    const code = `recorded-${randomId().slice(0, 8)}`;
    return t.prisma.trackTemplate.create({
      data: { ...steady, code, name: `مسار ${code}`, recitationMode: 'RECORDING', wirdSteps: steady.wirdSteps ?? undefined, encouragements: steady.encouragements ?? undefined, restDayTasks: steady.restDayTasks ?? undefined, weeklyClasses: undefined, page: steady.page ?? undefined },
      select: { id: true, code: true },
    });
  }

  /** A teacher of supervisor A and her circle, with one student on a plan. */
  async function classroom() {
    const teacher = await newStaff('TEACHER', supervisorAId);
    const { id: circleId } = (await supervisorA.post('/v1/supervisor/circles').send({ name: `حلقة ${randomId().slice(0, 6)}`, teacherId: teacher.id, trackId: await trackIdOf(t) }).expect(201)).body as { id: string };
    const student = await newStudent();
    await supervisorA.post(`/v1/supervisor/circles/${circleId}/students`).send({ studentId: student.id }).expect(204);
    // These tests decide gates themselves, so the circle has the exam after each surah, which the administration chooses.
    await admin.post('/v1/admin/gate-exceptions').send({ circleIds: [circleId], type: 'REQUIRE_EXAM', reason: 'اختبار' }).expect(201);
    return { teacher, circleId, student };
  }

  /** The student's next surah is the given short one, and the track is surah by surah. */
  async function onShortPlan(studentId: string, surahs: number[], gateMode: 'ACTIVE' | 'RELAXED' | 'TEACHER' | 'PAUSED' = 'ACTIVE') {
    const { body } = await admin
      .post('/v1/admin/tracks')
      .send({ kind: 'MEMORIZATION', name: `مسار ${randomId().slice(0, 6)}`, audience: 'اختبار', durationMonths: 1, memorizationOrder: 'FORWARD', dailyUnit: 'SURAH', wirdDays: [0, 1, 2, 3, 4, 5, 6], consolidationDays: 0 })
      .expect(201);
    const { id: templateId } = body as { id: string };
    await admin.patch(`/v1/admin/gate-rules/tracks/${templateId}`).send({ mode: gateMode }).expect(204);
    await t.prisma.studentPlan.update({ where: { studentId }, data: { templateId, surahOrder: surahs, completedUnits: 0 } });
    return templateId;
  }

  const completeNow = (token: string) => t.http().post('/v1/me/wird/complete').set(bearer(token));
  const complete = (token: string) => ({
    expect: async (status: number) => {
      await finishWirdSteps(t, token);
      return completeNow(token).expect(status);
    },
  });
  const program = async (token: string) => (await t.http().get('/v1/me/program').set(bearer(token)).expect(200)).body as ProgramBody;

  keepStaffSignedIn(() => [admin, supervisorA, supervisorB]);

  beforeAll(async () => {
    t = await createTestApp();
    const email = uniqueEmail();
    await t.prisma.user.create({
      data: {
        email,
        fullName: 'مديرة الاختبار',
        role: 'ADMIN',
        staffCredential: { create: { passwordHash: await argon2.hash(PASSWORD, { type: argon2.argon2id }) } },
      },
    });
    admin = await enroll(email);
    const a = await newStaff('SUPERVISOR');
    const b = await newStaff('SUPERVISOR');
    supervisorA = a.client;
    supervisorAId = a.id;
    supervisorB = b.client;
    supervisorBId = b.id;
  }, 180_000);
  afterAll(async () => {
    await t.app.close();
  });

  describe('plans', () => {
    it('begins at sign-up, on the student\'s track, from the track\'s first surah', async () => {
      const student = await newStudent();
      const { summary, week } = await program(student.accessToken);
      expect(summary.status).toBe('regular');
      expect(summary.nextLabel).toContain('الكهف');
      expect(week?.days).toHaveLength(7);
    });

    it('begins at Al-Fatiha when a student on the stabilization track chose to', async () => {
      const phone = newPhone();
      await t.http().post('/v1/auth/otp/request').send({ phone, purpose: 'register' }).expect(202);
      const { body } = await t
        .http()
        .post('/v1/auth/otp/verify')
        .send({ phone, code: t.codeFor(phone), registration: { fullName: 'سارة علي أحمد', country: 'مصر', ageBand: '20', circleTime: 'isha', section: 'women', trackId: 'stabilization', trackStart: 'fatiha', pledgesAccepted: true } })
        .expect(200);
      const { accessToken } = body as { accessToken: string };
      expect((await program(accessToken)).summary.nextLabel).toContain('الفاتحة');
    });

    it('releases a plan waiting for its day when the date is cleared, even with work recorded on it', async () => {
      const { circleId, student } = await classroom();
      const later = new Date(programDate().getTime() + 10 * 86_400_000);
      const startsOn = later.toISOString().slice(0, 10);
      const plan = () => t.prisma.studentPlan.findUniqueOrThrow({ where: { studentId: student.id }, select: { id: true, startOn: true, completedUnits: true } });
      const setCircle = (value: string | null) => admin.post(`/v1/admin/circles/${circleId}/plan-start`).send({ startsOn: value });
      const setHers = (value: string | null) => admin.post(`/v1/admin/students/${student.id}/plan-start`).send({ startsOn: value });

      await setCircle(startsOn);
      expect((await plan()).startOn).toEqual(later);
      const { id } = await plan();
      await t.prisma.studentPlan.update({ where: { id }, data: { completedUnits: 1 } });
      await t.prisma.wirdLog.create({ data: { planId: id, unitIndex: 0, source: 'STUDENT', doneOn: programDate() } });

      await setCircle(null);
      expect(await plan()).toMatchObject({ startOn: programDate(), completedUnits: 1 });

      // From her own file too, while the plan waits. Once it runs with work on it, its start holds.
      await t.prisma.studentPlan.update({ where: { id }, data: { startOn: later } });
      expect((await setHers(null)).status).toBeLessThan(300);
      expect(await plan()).toMatchObject({ startOn: programDate(), completedUnits: 1 });
      await setHers(startsOn).expect(409);
    });

    it('advances one unit at a time, and a double tap counts once', async () => {
      const { student } = await classroom();
      const before = (await program(student.accessToken)).summary.nextLabel;
      await finishWirdSteps(t, student.accessToken);
      const results = await Promise.all([completeNow(student.accessToken), completeNow(student.accessToken)]);
      expect(results.map(({ status }) => status).sort()).toEqual([204, 409]);
      const { summary } = await program(student.accessToken);
      expect(summary.completedUnits).toBe(1);
      expect(summary.nextLabel).not.toBe(before);
    });

    it('counts a teacher\'s mastered recitation that covers the next unit, and nothing else', async () => {
      const { teacher, student } = await classroom();
      const record = (body: object) => teacher.client.post('/v1/teacher/recitations').send({ studentId: student.id, surah: 18, fromAyah: 1, toAyah: 10, ...MASTERED, ...body }).expect(201);
      const done = async () => (await program(student.accessToken)).summary.completedUnits;

      await record({ segmentStatus: 'NEEDS_REVIEW' });
      expect(await done()).toBe(0);
      await record({ score: null, segmentStatus: null, attendance: 'ABSENT' });
      expect(await done()).toBe(0);
      await record({ surah: 19 });
      expect(await done()).toBe(0);
      await record({});
      expect(await done()).toBeGreaterThan(0);
    });

    it('keeps today\'s portion on show once her teacher has heard it, and opens the next one tomorrow', async () => {
      const { teacher, student } = await classroom();
      await onShortPlan(student.id, [108, 112, 113], 'PAUSED');
      type Plan = { wirdDoneToday: boolean; next: { surah: number }; steps: { done: boolean }[]; todayPortions: { total: number; done: number } };
      const plan = async () => ((await t.http().get('/v1/me/dashboard').set(bearer(student.accessToken)).expect(200)).body as { plan: Plan }).plan;
      const hear = (surah: number, toAyah: number) =>
        teacher.client.post('/v1/teacher/recitations').send({ studentId: student.id, surah, fromAyah: 1, toAyah, ...MASTERED }).expect(201);

      await hear(108, 3);
      const heard = await plan();
      expect(heard).toMatchObject({ wirdDoneToday: true, next: { surah: 108 }, todayPortions: { total: 1, done: 1 } });
      expect(heard.steps.every(({ done }) => done)).toBe(true);
      expect((await completeNow(student.accessToken).expect(409)).body).toMatchObject({ code: 'wird_done_today' });

      // The day after, the next portion opens.
      await t.prisma.studentPlan.update({ where: { studentId: student.id }, data: { startOn: dateOnly(-1) } });
      await t.prisma.wirdLog.updateMany({ where: { plan: { studentId: student.id } }, data: { doneOn: dateOnly(-1) } });
      expect(await plan()).toMatchObject({ wirdDoneToday: false, next: { surah: 112 } });

      // A portion left from yesterday and heard only today leaves today's own still to do.
      await t.prisma.studentPlan.update({ where: { studentId: student.id }, data: { startOn: dateOnly(-2) } });
      await hear(112, 4);
      expect(await plan()).toMatchObject({ wirdDoneToday: false, next: { surah: 113 }, todayPortions: { total: 2, done: 1 } });
    });

    it('opens a wird chosen for today at once after her teacher has heard one, even on a day off the wird', async () => {
      const { teacher, student } = await classroom();
      const templateId = await onShortPlan(student.id, [108, 112, 113], 'PAUSED');
      const plan = async () => ((await t.http().get('/v1/me/dashboard').set(bearer(student.accessToken)).expect(200)).body as { plan: { wirdDoneToday: boolean; next: { surah: number } } }).plan;
      const change = (surah: number) => teacher.client.post(`/v1/teacher/students/${student.id}/plan-position/wird`).send({ kind: 'MEMORIZE', surah, fromAyah: 1, startsOn: 'today' }).expect(201);
      for (const wirdDays of [[0, 1, 2, 3, 4, 5, 6], [0, 1, 2, 3, 4, 5, 6].filter((weekday) => weekday !== programDate().getUTCDay())]) {
        await t.prisma.trackTemplate.update({ where: { id: templateId }, data: { wirdDays } });
        await change(108);
        await teacher.client.post('/v1/teacher/recitations').send({ studentId: student.id, surah: 108, fromAyah: 1, toAyah: 3, ...MASTERED }).expect(201);
        expect(await plan()).toMatchObject({ wirdDoneToday: true, next: { surah: 108 } });
        await change(113);
        expect(await plan()).toMatchObject({ wirdDoneToday: false, next: { surah: 113 } });
      }
    });

    it("shows the teacher today's own wird, and counts a portion heard after one the plan was set back to", async () => {
      const { teacher, student } = await classroom();
      const templateId = await onShortPlan(student.id, [32, 33], 'PAUSED');
      await t.prisma.trackTemplate.update({ where: { id: templateId }, data: { dailyUnit: 'PAGE', consolidationDays: 1 } });
      const hear = (fromAyah: number, toAyah: number) =>
        teacher.client.post('/v1/teacher/recitations').send({ studentId: student.id, surah: 32, fromAyah, toAyah, ...MASTERED }).expect(201);
      const row = async () => ((await teacher.client.get('/v1/teacher/home').expect(200)).body as { today: { wird: string; recorded: boolean; owedToday: number }[] }).today[0];
      const setBack = async () => {
        await teacher.client.post(`/v1/teacher/students/${student.id}/plan-position/wird`).send({ kind: 'MEMORIZE', surah: 32, fromAyah: 12, startsOn: 'today' }).expect(201);
        await t.prisma.studentPlan.update({ where: { studentId: student.id }, data: { startOn: new Date(programDate().getTime() - 86_400_000) } });
      };

      await setBack();
      expect(await row()).toMatchObject({ wird: 'السجدة · 12-30', recorded: false, owedToday: 2 });
      // Nothing of 12-20 was heard, so the portion after it doesn't pass it.
      await hear(21, 30);
      expect(await row()).toMatchObject({ wird: 'السجدة · 12-30', recorded: false });

      await hear(12, 21);
      expect(await row()).toMatchObject({ wird: 'السجدة · 21-30', recorded: false, owedToday: 1 });
      await setBack();
      await hear(21, 30);
      // The surah is finished: its last portion stays today's wird, not Al-Ahzab.
      expect(await row()).toMatchObject({ wird: 'السجدة · 21-30', recorded: true, owedToday: 0 });

      // The day after is the surah's consolidation.
      await t.prisma.wirdLog.updateMany({ where: { plan: { studentId: student.id } }, data: { doneOn: new Date(programDate().getTime() - 86_400_000) } });
      expect(await row()).toMatchObject({ wird: 'تثبيت السجدة', recorded: false });
    });

    it('measures how far behind a student is and shows it to the teacher and supervisor', async () => {
      const { teacher, student, circleId } = await classroom();
      await t.prisma.studentPlan.update({ where: { studentId: student.id }, data: { startOn: dateOnly(-14) } });

      const { items } = (await teacher.client.get('/v1/teacher/students').expect(200)).body as { items: { status: string; delay: string; commitment: number }[] };
      expect(items[0]).toMatchObject({ status: 'late', commitment: 0 });
      expect(items[0].delay).toBeTruthy();

      const plans = (await supervisorA.get(`/v1/supervisor/plans?circleId=${circleId}`).expect(200)).body as PlansBody;
      expect(plans.stats).toMatchObject({ onPlan: 1, behind: 1, committed: 0 });
      expect(plans.behind[0].studentId).toBe(student.id);
      expect(plans.circles[0].commitment).toBe(0);
    });

    it('gives no plan on the correction track, which has no memorization', async () => {
      const student = await newStudent();
      const tracks = (await admin.get('/v1/admin/tracks').expect(200)).body as { id: string; code: string }[];
      const correction = tracks.find(({ code }) => code === 'correction')!;
      await t.prisma.studentPlan.delete({ where: { studentId: student.id } });
      await t.prisma.user.update({ where: { id: student.id }, data: { trackTemplateId: correction.id, trackId: null } });
      expect((await program(student.accessToken)).summary).toMatchObject({ status: 'no_plan', commitment: null });
      const { body } = await t.http().get('/v1/me/dashboard').set(bearer(student.accessToken)).expect(200);
      expect((body as { plan: object | null }).plan).toBeNull();
    });

    it('lets a student change track until work has begun', async () => {
      const student = await newStudent();
      await t.http().patch('/v1/me').set(bearer(student.accessToken)).send({ track: { trackId: 'advanced', trackStart: null } }).expect(200);
      const before = (await program(student.accessToken)).summary;
      expect(before.completedUnits).toBe(0);
      await complete(student.accessToken).expect(204);
      await t.http().patch('/v1/me').set(bearer(student.accessToken)).send({ track: { trackId: 'steady', trackStart: null } }).expect(409);
    });

    it('takes the plan with the account when it is deleted', async () => {
      const { student } = await classroom();
      await complete(student.accessToken).expect(204);
      await t.http().delete('/v1/me').set(bearer(student.accessToken)).expect(204);
      expect(await t.prisma.studentPlan.count({ where: { studentId: student.id } })).toBe(0);
    });
  });

  describe('circle settings', () => {
    it('opens the next surah by itself in a circle without the exam', async () => {
      const room = await classroom();
      await onShortPlan(room.student.id, [113, 114], 'TEACHER');
      await admin.post('/v1/admin/gate-exceptions').send({ circleIds: [room.circleId], type: 'SKIP_EXAM', reason: 'بلا اختبار' }).expect(201);
      await complete(room.student.accessToken).expect(204);
      expect((await program(room.student.accessToken)).gate).toBeNull();
      expect(await t.prisma.surahGate.findFirst({ where: { studentId: room.student.id, surah: 113 }, select: { status: true } })).toEqual({ status: 'PASSED' });
      expect((await room.teacher.client.get('/v1/teacher/gates').expect(200)).body).toEqual([]);
    });

    it('opens the next surah by itself once the teacher waives approval, even with the exam set', async () => {
      const room = await classroom();
      await onShortPlan(room.student.id, [113, 114], 'TEACHER');
      const { body } = await room.teacher.client.patch(`/v1/teacher/circle-settings/${room.circleId}`).send({ gateApproval: false }).expect(200);
      expect(body).toMatchObject({ gateApproval: false, examSet: true });
      // Back on, it follows the administration's exam again rather than her own.
      await room.teacher.client.patch(`/v1/teacher/circle-settings/${room.circleId}`).send({ gateApproval: true }).expect(200);
      expect(await t.prisma.circle.findUnique({ where: { id: room.circleId }, select: { waiveGateApproval: true, requireExam: true } })).toEqual({ waiveGateApproval: false, requireExam: false });
      await room.teacher.client.patch(`/v1/teacher/circle-settings/${room.circleId}`).send({ gateApproval: false }).expect(200);
      await complete(room.student.accessToken).expect(204);
      expect((await program(room.student.accessToken)).gate).toBeNull();
      expect(await t.prisma.surahGate.findFirst({ where: { studentId: room.student.id, surah: 113 }, select: { status: true } })).toEqual({ status: 'PASSED' });
      expect((await room.teacher.client.get('/v1/teacher/gates').expect(200)).body).toEqual([]);
    });

    it('lets the teacher choose how she hears her circle, and only her own circles', async () => {
      const room = await classroom();
      const other = await classroom();
      await other.teacher.client.patch(`/v1/teacher/circle-settings/${room.circleId}`).send({ live: false }).expect(404);
      const { body } = await room.teacher.client
        .patch(`/v1/teacher/circle-settings/${room.circleId}`)
        .send({ live: false, recording: false, selfConfirm: true })
        .expect(200);
      expect(body).toMatchObject({ live: false, recording: false, selfConfirm: true });
      // «سمّعتُ» alone keeps the step, with neither sessions nor recordings.
      expect(await t.prisma.circle.findUnique({ where: { id: room.circleId }, select: { hasRecitation: true, selfConfirm: true } })).toEqual({ hasRecitation: false, selfConfirm: true });
      const listed = (await room.teacher.client.get('/v1/teacher/circle-settings').expect(200)).body as { id: string; recording: boolean }[];
      expect(listed.find(({ id }) => id === room.circleId)).toMatchObject({ recording: false });
      await room.teacher.client.patch(`/v1/teacher/circle-settings/${room.circleId}`).send({ recording: true }).expect(200);
      expect(await t.prisma.circle.findUnique({ where: { id: room.circleId }, select: { hasRecitation: true, recitationMode: true } })).toEqual({ hasRecitation: true, recitationMode: 'RECORDING' });
    });

    it('takes a request from a student before the day\'s session or after missing it, for her teacher to decide', async () => {
      const room = await classroom();
      const excuse = () => t.http().post('/v1/me/wird/session-excuse').set(bearer(room.student.accessToken));
      // Before the session she may ask to record instead, once a day.
      await excuse().expect(201);
      await excuse().expect(409);
      const pending = (await room.teacher.client.get('/v1/teacher/session-excuses').expect(200)).body as { id: string; student: { id: string } }[];
      expect(pending.map(({ student }) => student.id)).toEqual([room.student.id]);
      await room.teacher.client.post(`/v1/teacher/session-excuses/${pending[0].id}/decide`).send({ decision: 'RECORDING' }).expect(204);
      await room.teacher.client.post(`/v1/teacher/session-excuses/${pending[0].id}/decide`).send({ decision: 'EXCUSED' }).expect(409);
      expect((await room.teacher.client.get('/v1/teacher/session-excuses').expect(200)).body).toEqual([]);
    });
  });

  describe('the session step', () => {
    it('takes a recitation to a companion only where the teacher allows it, and shows her who heard it', async () => {
      const room = await classroom();
      const templateId = await onShortPlan(room.student.id, [108, 112, 113], 'PAUSED');
      await t.prisma.trackTemplate.update({
        where: { id: templateId },
        data: { recitationMode: 'LIVE', wirdSteps: [{ id: 1, kind: 'SESSION', title: 'جلسة', subtitle: '', options: { completion: 'ATTENDED' } }] },
      });
      const recite = (name: string) => t.http().post('/v1/me/wird/companion').set(bearer(room.student.accessToken)).send({ name });
      await recite('سارة').expect(409);
      const { body } = await room.teacher.client.patch(`/v1/teacher/circle-settings/${room.circleId}`).send({ companion: true }).expect(200);
      expect(body).toMatchObject({ companion: true, live: true });
      await recite('  ').expect(400);
      await completeNow(room.student.accessToken).expect(409);
      await recite('سارة').expect(204);
      // A second tap changes nothing.
      await recite('منى').expect(204);
      const record = (await room.teacher.client.get(`/v1/teacher/students/${room.student.id}/record`).expect(200)).body as { companions: object[] };
      expect(record.companions).toMatchObject([{ companionName: 'سارة', title: 'الكوثر · 1-3' }]);
      const { plan } = (await t.http().get('/v1/me/dashboard').set(bearer(room.student.accessToken)).expect(200)).body as { plan: { lastCompanion: string; steps: { done: boolean; options: object }[] } };
      expect(plan.lastCompanion).toBe('سارة');
      expect(plan.steps[0]).toMatchObject({ done: true, options: { companion: true, selfConfirm: false } });
      expect(await t.prisma.notification.count({ where: { userId: room.teacher.id, title: { contains: 'رفيقة' } } })).toBe(1);
      await completeNow(room.student.accessToken).expect((response) => expect(response.status).toBeLessThan(300));
    });

    it('counts one class for one portion, and not for the next one the evaluation opened', async () => {
      const room = await classroom();
      const templateId = await onShortPlan(room.student.id, [108, 112, 113], 'PAUSED');
      await t.prisma.trackTemplate.update({
        where: { id: templateId },
        data: { recitationMode: 'LIVE', wirdSteps: [{ id: 1, kind: 'SESSION', title: 'جلسة', subtitle: '', options: { completion: 'ATTENDED' } }] },
      });
      const doneSteps = async () => {
        const plan = await t.prisma.studentPlan.findUniqueOrThrow({ where: { studentId: room.student.id }, select: { id: true, completedUnits: true } });
        const row = await t.prisma.wirdProgress.findUnique({ where: { planId_unitIndex: { planId: plan.id, unitIndex: plan.completedUnits } } });
        return { unit: plan.completedUnits, done: row?.doneSteps ?? [] };
      };
      const hold = async (during: () => Promise<unknown>) => {
        const { id } = (await room.teacher.client
          .post('/v1/teacher/sessions')
          .send({ kind: 'ISMA', title: 'حلقة', scheduledAt: new Date().toISOString(), circleId: room.circleId, entryMode: 'GROUP' })
          .expect(201)).body as { id: string };
        await room.teacher.client.post(`/v1/teacher/sessions/${id}/start`).expect(200);
        await t.prisma.ismaTurn.updateMany({ where: { sessionId: id, studentId: room.student.id }, data: { joinedAt: new Date() } });
        await during();
        await room.teacher.client.post(`/v1/teacher/sessions/${id}/end`).expect(200);
      };
      const evaluate = (surah: number, toAyah: number) =>
        room.teacher.client.post('/v1/teacher/recitations').send({ studentId: room.student.id, surah, fromAyah: 1, toAyah, ...MASTERED }).expect(201);

      // Attended without an evaluation: the class counts for the portion she is on.
      await hold(async () => {});
      expect(await doneSteps()).toEqual({ unit: 0, done: [1] });
      // Evaluated in class, which finishes the portion: the next one still waits to be recited.
      await hold(() => evaluate(108, 3));
      expect(await doneSteps()).toEqual({ unit: 1, done: [] });
      // Hearing the finished portion again doesn't stand for the next one either.
      await evaluate(108, 3);
      expect(await doneSteps()).toEqual({ unit: 1, done: [] });
      await completeNow(room.student.accessToken).expect(409);
    });
  });

  describe('gates', () => {
    async function atGate(mode: 'ACTIVE' | 'RELAXED' | 'TEACHER' | 'PAUSED' = 'ACTIVE') {
      const room = await classroom();
      await onShortPlan(room.student.id, [113, 114], mode);
      await complete(room.student.accessToken).expect(204);
      const gates = (await room.teacher.client.get('/v1/teacher/gates').expect(200)).body as GateBody[];
      // A gate with nothing for the teacher to do isn't in her list: the student still sees it.
      return { ...room, gate: gates[0] ?? ((await program(room.student.accessToken)).gate as unknown as GateBody) };
    }
    const wrapAll = async (token: string, surah: number, times: number) => {
      for (let i = 0; i < times; i++) await t.http().post(`/v1/me/gates/${surah}/wrap`).set(bearer(token)).expect(200);
    };
    const approve = (room: { teacher: { client: Agent } }, id: string, score: number | null) =>
      room.teacher.client.post(`/v1/teacher/gates/${id}/approve`).send({ score });
    const makeDue = (id: string) => t.prisma.surahGate.update({ where: { id }, data: { testDueOn: dateOnly(-1) } });

    it('opens after the last unit of a surah and blocks the next one', async () => {
      const room = await atGate();
      expect(room.gate).toMatchObject({ surah: 113, surahName: 'الفلق', conditionsMet: false, readyForDecision: false });
      expect((await complete(room.student.accessToken).expect(409)).body).toMatchObject({ code: 'gate_pending' });
      expect((await program(room.student.accessToken)).summary.status).toBe('awaiting_gate');
    });

    it('needs tafsir, the reflection, the wrap count, the exam date and a passing score, in that order', async () => {
      const room = await atGate();
      const token = room.student.accessToken;
      const { id } = room.gate;

      expect((await approve(room, id, 9).expect(409)).body).toMatchObject({ code: 'gate_conditions_unmet' });
      await t.http().post('/v1/me/gates/113/tafsir').set(bearer(token)).expect(204);
      await wrapAll(token, 113, 5);
      expect((await approve(room, id, 9).expect(409)).body).toMatchObject({ code: 'gate_conditions_unmet' });
      await t.http().post('/v1/me/reflections/113').set(bearer(token)).send({ body: 'ما استفدته من الدرس' }).expect(204);
      await t.prisma.surahGate.update({ where: { id }, data: { wrapCount: 4 } });
      expect((await approve(room, id, 9).expect(409)).body).toMatchObject({ code: 'gate_conditions_unmet' });
      await wrapAll(token, 113, 1);
      expect((await approve(room, id, 9).expect(409)).body).toMatchObject({ code: 'exam_not_due' });

      await makeDue(id);
      await approve(room, id, null).expect(400);
      expect((await approve(room, id, 6).expect(409)).body).toMatchObject({ code: 'score_below_pass' });
      await approve(room, id, 7).expect(204);

      // Decided once, and the next surah opens, on the next day.
      await approve(room, id, 9).expect(404);
      await nextWirdDay(t, token);
      await complete(token).expect(204);
      const { summary } = await program(token);
      expect(summary).toMatchObject({ passedSurahs: 1 });

      const badges = (await t.http().get('/v1/me/badges').set(bearer(token)).expect(200)).body as { code: string; awardedAt: string | null }[];
      expect(badges.find(({ code }) => code === 'surahComplete')?.awardedAt).toBeTruthy();
    });

    it('is examined out of the total the administration sets', async () => {
      const conditions = { tafsir: true, wrap: true, wrapCount: 5, exam: true, examDelayDays: 14 };
      const save = (body: object) => admin.put('/v1/admin/gate-rules/conditions').send({ ...conditions, ...body });
      await save({ maxScore: 50, passScore: 51 }).expect(400);
      const room = await atGate('TEACHER');
      await save({ maxScore: 100, passScore: 80 }).expect(204);
      try {
        expect((await approve(room, room.gate.id, 101).expect(400)).body).toMatchObject({ code: 'score_above_total' });
        expect((await approve(room, room.gate.id, 79).expect(409)).body).toMatchObject({ code: 'score_below_pass' });
        await approve(room, room.gate.id, 80).expect(204);
      } finally {
        await save({ maxScore: 10, passScore: 7 }).expect(204);
      }
      const gate = await t.prisma.surahGate.findUniqueOrThrow({ where: { id: room.gate.id } });
      expect([Number(gate.score), Number(gate.maxScore)]).toEqual([80, 100]);
    });

    it('takes one decision from simultaneous approvals', async () => {
      const room = await atGate('TEACHER');
      const results = await Promise.all([approve(room, room.gate.id, 8), approve(room, room.gate.id, 8)]);
      expect(results.map(({ status }) => status).sort()).toEqual([204, 409]);
    });

    it('is decided by the teacher\'s score alone in teacher mode', async () => {
      const room = await atGate('TEACHER');
      expect(room.gate).toMatchObject({ mode: 'TEACHER', conditionsMet: true, readyForDecision: true });
      await approve(room, room.gate.id, 8).expect(204);
    });

    it('needs no exam or wrap in relaxed mode', async () => {
      const room = await atGate('RELAXED');
      expect(room.gate.exam.required).toBe(false);
      expect(room.gate.wrap.required).toBe(false);
      await t.http().post('/v1/me/gates/113/tafsir').set(bearer(room.student.accessToken)).expect(204);
      expect(await t.prisma.surahGate.findUnique({ where: { id: room.gate.id }, select: { status: true } })).toEqual({ status: 'PENDING' });
      // With no exam, the last condition opens the next surah by itself.
      await t.http().post('/v1/me/reflections/113').set(bearer(room.student.accessToken)).send({ body: 'فائدة' }).expect(204);
      expect(await t.prisma.surahGate.findUnique({ where: { id: room.gate.id }, select: { status: true } })).toEqual({ status: 'PASSED' });
    });

    it('does not exist in paused mode', async () => {
      const room = await classroom();
      await onShortPlan(room.student.id, [113, 114], 'PAUSED');
      await complete(room.student.accessToken).expect(204);
      await nextWirdDay(t, room.student.accessToken);
      await complete(room.student.accessToken).expect(204);
      expect((await room.teacher.client.get('/v1/teacher/gates').expect(200)).body).toEqual([]);
      expect((await program(room.student.accessToken)).summary.status).toBe('completed');
    });

    it('requires a surah\'s practical tasks, and no lesson where none is scheduled', async () => {
      const room = await atGate('RELAXED');
      const saved = (await admin
        .put('/v1/admin/tadabbur/113')
        .send({ lessonType: 'مسجل', sheikh: 'الشيخ', schedule: 'الخميس', link: 'https://example.com/a', journaling: true, published: true, tasks: [{ title: 'مهمة', note: 'ملاحظة' }] })
        .expect(200)).body as { content: { tasks: { id: string }[] } };
      try {
        const token = room.student.accessToken;
        const status = async () => (await t.prisma.surahGate.findUniqueOrThrow({ where: { id: room.gate.id }, select: { status: true } })).status;
        await t.http().post('/v1/me/gates/113/tafsir').set(bearer(token)).expect(204);
        await t.http().post('/v1/me/reflections/113').set(bearer(token)).send({ body: 'فائدة' }).expect(204);
        expect(await status()).toBe('PENDING');
        await t.http().post(`/v1/me/practical/${saved.content.tasks[0].id}`).set(bearer(token)).expect(204);
        await t.http().post(`/v1/me/practical/${saved.content.tasks[0].id}`).set(bearer(token)).expect(204);
        // Without a lesson scheduled for her track, there is nothing to attend.
        expect(await status()).toBe('PASSED');
      } finally {
        await admin.put('/v1/admin/tadabbur/113').send({ lessonType: 'مسجل', sheikh: 'الشيخ', schedule: 'الخميس', link: null, journaling: true, published: false, tasks: [] }).expect(200);
      }
    });

    it('holds the gate until a scheduled lesson is attended, and her word alone does not count', async () => {
      const room = await classroom();
      await onShortPlan(room.student.id, [113, 114], 'RELAXED');
      const student = await t.prisma.user.findUniqueOrThrow({ where: { id: room.student.id }, select: { trackTemplateId: true, section: true } });
      await t.prisma.tadabburLesson.create({
        data: { surah: 113, trackTemplateId: student.trackTemplateId!, section: student.section!, title: 'درس الفلق', mode: 'LINK', link: 'https://example.com/l', scheduledAt: new Date(Date.now() - 60_000) },
      });
      await complete(room.student.accessToken).expect(204);
      const token = room.student.accessToken;
      const gate = (await program(token)).gate as unknown as GateBody & { lesson: { required: boolean } };
      expect(gate.lesson.required).toBe(true);
      const status = async () => (await t.prisma.surahGate.findUniqueOrThrow({ where: { id: gate.id }, select: { status: true } })).status;
      await t.http().post('/v1/me/gates/113/tafsir').set(bearer(token)).expect(204);
      await t.http().post('/v1/me/reflections/113').set(bearer(token)).send({ body: 'فائدة' }).expect(204);
      expect(await status()).toBe('PENDING');
      // Her word puts the gate before her teacher, and only the teacher's confirmation opens it.
      expect((await room.teacher.client.get('/v1/teacher/gates').expect(200)).body).toEqual([]);
      await t.http().post('/v1/me/gates/113/lesson').set(bearer(token)).expect(204);
      expect(await status()).toBe('PENDING');
      expect(((await room.teacher.client.get('/v1/teacher/gates').expect(200)).body as GateBody[]).map(({ id }) => id)).toEqual([gate.id]);
      await room.teacher.client.post(`/v1/teacher/gates/${gate.id}/lesson/confirm`).expect(204);
      expect(await status()).toBe('PASSED');
    });

    it('shows the teacher what the student wrote about the lesson', async () => {
      const room = await atGate('TEACHER');
      await t.http().post('/v1/me/reflections/113').set(bearer(room.student.accessToken)).send({ body: 'تدبرتُ الآية الأولى' }).expect(204);
      const gates = (await room.teacher.client.get('/v1/teacher/gates').expect(200)).body as { reflection: { done: boolean }; reflectionText: string | null }[];
      expect(gates[0].reflection.done).toBe(true);
      expect(gates[0].reflectionText).toBe('تدبرتُ الآية الأولى');
    });

    it('can be returned, which resets the wrap and the test date, and stays open', async () => {
      const room = await atGate();
      await wrapAll(room.student.accessToken, 113, 2);
      await makeDue(room.gate.id);
      await room.teacher.client.post(`/v1/teacher/gates/${room.gate.id}/return`).send({ note: 'راجعي الآية الثالثة' }).expect(204);
      const { gate } = await program(room.student.accessToken);
      expect(gate).toMatchObject({ returnNote: 'راجعي الآية الثالثة', status: 'PENDING', wrap: { count: 0 }, exam: { due: false } });
    });

    it('applies an exception only to its student, and only until it expires', async () => {
      const room = await atGate();
      const other = await atGate();
      const add = (body: object) => admin.post('/v1/admin/gate-exceptions').send({ studentId: room.student.id, reason: 'ظرف صحي', ...body }).expect(201);

      await add({ type: 'SKIP_WRAP' });
      const skipped = (await room.teacher.client.get('/v1/teacher/gates').expect(200)).body as GateBody[];
      expect(skipped[0].wrap.required).toBe(false);
      expect(((await other.teacher.client.get('/v1/teacher/gates').expect(200)).body as GateBody[])[0].wrap.required).toBe(true);

      await add({ type: 'SKIP_TAFSIR', expiresAt: new Date(Date.now() - 1000).toISOString() });
      expect(((await room.teacher.client.get('/v1/teacher/gates').expect(200)).body as GateBody[])[0].tafsir.required).toBe(true);

      await makeDue(room.gate.id);
      await add({ type: 'POSTPONE_EXAM', expiresAt: new Date(Date.now() + 5 * 86_400_000).toISOString() });
      expect(((await room.teacher.client.get('/v1/teacher/gates').expect(200)).body as GateBody[])[0].exam.due).toBe(false);
    });

    it('requires a date for a postponed exam', async () => {
      const student = await newStudent();
      await admin.post('/v1/admin/gate-exceptions').send({ studentId: student.id, reason: 'x', type: 'POSTPONE_EXAM' }).expect(400);
    });

    it('answers 404 to another teacher, and a student can only touch their own gate', async () => {
      const room = await atGate('TEACHER');
      const other = await classroom();
      expect((await other.teacher.client.get('/v1/teacher/gates').expect(200)).body).toEqual([]);
      await approve(other, room.gate.id, 9).expect(404);
      await other.teacher.client.post(`/v1/teacher/gates/${room.gate.id}/return`).send({ note: null }).expect(404);
      await t.http().post('/v1/me/gates/113/tafsir').set(bearer(other.student.accessToken)).expect(404);
      await t.http().post('/v1/me/gates/113/wrap').set(bearer(other.student.accessToken)).expect(404);
    });

    it('takes no score over the total, no negative one and no unknown surah', async () => {
      const room = await atGate('TEACHER');
      await approve(room, room.gate.id, -1).expect(400);
      await approve(room, room.gate.id, 100_000).expect(400);
      expect((await approve(room, room.gate.id, 25).expect(400)).body).toMatchObject({ code: 'score_above_total' });
      await approve(room, room.gate.id, 10).expect(204);
      expect(Number((await t.prisma.surahGate.findUniqueOrThrow({ where: { id: room.gate.id }, select: { score: true } })).score)).toBe(10);
      await t.http().post('/v1/me/gates/115/tafsir').set(bearer(room.student.accessToken)).expect(400);
    });
  });

  describe('skip requests', () => {
    const ask = (token: string, body: object) => t.http().post('/v1/me/skip-requests').set(bearer(token)).send(body);

    it('moves the student past the surah when approved', async () => {
      const room = await classroom();
      await onShortPlan(room.student.id, [113, 114]);
      const { id } = (await ask(room.student.accessToken, { surah: 113, request: 'تجاوز الفلق', reason: 'حفظتها سابقًا' }).expect(201)).body as { id: string };
      await ask(room.student.accessToken, { surah: 113, request: 'مرة أخرى', reason: 'x' }).expect(409);

      const list = (await room.teacher.client.get('/v1/teacher/skip-requests').expect(200)).body as { id: string }[];
      expect(list.map((item) => item.id)).toEqual([id]);

      const other = await classroom();
      await other.teacher.client.post(`/v1/teacher/skip-requests/${id}/approve`).expect(404);

      await room.teacher.client.post(`/v1/teacher/skip-requests/${id}/approve`).expect(204);
      const { summary } = await program(room.student.accessToken);
      expect(summary).toMatchObject({ completedUnits: 1, passedSurahs: 1, status: 'regular' });
      expect(summary.nextLabel).toContain('الناس');
      await room.teacher.client.post(`/v1/teacher/skip-requests/${id}/approve`).expect(404);
    });

    it('leaves the plan alone when rejected', async () => {
      const room = await classroom();
      await onShortPlan(room.student.id, [113, 114]);
      const { id } = (await ask(room.student.accessToken, { surah: 113, request: 'تجاوز', reason: 'x' }).expect(201)).body as { id: string };
      await room.teacher.client.post(`/v1/teacher/skip-requests/${id}/reject`).expect(204);
      expect((await program(room.student.accessToken)).summary.completedUnits).toBe(0);
    });

    it('refuses a surah that is not the current one', async () => {
      const room = await classroom();
      await onShortPlan(room.student.id, [113, 114]);
      const { id } = (await ask(room.student.accessToken, { surah: 114, request: 'تجاوز الناس', reason: 'x' }).expect(201)).body as { id: string };
      expect((await room.teacher.client.post(`/v1/teacher/skip-requests/${id}/approve`).expect(409)).body).toMatchObject({ code: 'not_current_surah' });
    });
  });

  describe('tracks', () => {
    const memorization = { kind: 'MEMORIZATION', name: 'مسار جديد', audience: 'الجميع', durationMonths: 12, memorizationOrder: 'FORWARD', dailyUnit: 'PAGE', wirdDays: [0, 1], consolidationDays: 1 };

    it('starts with the four original tracks, with counts', async () => {
      const tracks = (await admin.get('/v1/admin/tracks').expect(200)).body as { code: string; reviewDays: number[]; enrollment: { total: number } }[];
      for (const code of ['advanced', 'steady', 'stabilization', 'correction']) {
        expect(tracks.some((track) => track.code === code)).toBe(true);
      }
      const steady = tracks.find(({ code }) => code === 'steady');
      expect(steady?.reviewDays).toEqual([5, 6]);
      expect(steady?.enrollment.total).toBeGreaterThan(0);
    });

    it.each([
      ['no wird days', { wirdDays: [] }],
      ['a repeated day', { wirdDays: [1, 1] }],
      ['a day that does not exist', { wirdDays: [7] }],
      ['an extra field', { code: 'advanced' }],
      ['a correction field on a memorization track', { focus: 'x' }],
    ])('rejects %s', async (_name, change) => {
      await admin.post('/v1/admin/tracks').send({ ...memorization, ...change }).expect(400);
    });

    it('keeps the order the administrator dragged the tracks into, everywhere they are listed', async () => {
      const listed = async () => ((await admin.get('/v1/admin/tracks').expect(200)).body as { id: string; code: string; kind: string; active: boolean }[]);
      const before = await listed();
      const reversed = before.map(({ id }) => id).reverse();

      await admin.put('/v1/admin/tracks/order').send({ trackIds: reversed }).expect(204);
      expect((await listed()).map(({ id }) => id)).toEqual(reversed);

      // The students' list of tracks follows it too.
      const shown = [...before].reverse().filter((track) => track.active && track.kind !== 'REVIEW').map(({ code }) => code);
      const { body } = await t.http().get('/v1/tracks').expect(200);
      expect((body as { code: string }[]).map(({ code }) => code)).toEqual(shown);

      // A list that leaves a track out, or names one twice, came from an out-of-date page.
      expect((await admin.put('/v1/admin/tracks/order').send({ trackIds: reversed.slice(1) }).expect(409)).body).toMatchObject({ code: 'order_out_of_date' });
      await admin.put('/v1/admin/tracks/order').send({ trackIds: [reversed[0], reversed[0]] }).expect(400);

      await admin.put('/v1/admin/tracks/order').send({ trackIds: before.map(({ id }) => id) }).expect(204);
    });

    it('serves the plan the administration uploaded as a PDF to anyone choosing a track', async () => {
      const { id } = (await admin.post('/v1/admin/tracks').send({ kind: 'CORRECTION', name: 'خطة', audience: 'x', durationMonths: 3, focus: 'x', sessionsPerWeek: 2, application: 'x' }).expect(201)).body as { id: string };
      const pdf = Buffer.from('%PDF-1.4\n%%EOF\n');

      // Only a PDF is taken.
      expect((await admin.put(`/v1/admin/tracks/${id}/plan-file`).attach('file', Buffer.from('not a pdf'), 'plan.pdf').expect(400)).body).toMatchObject({ code: 'invalid_pdf' });

      const { planFileUrl } = (await admin.put(`/v1/admin/tracks/${id}/plan-file`).attach('file', pdf, 'plan.pdf').expect(200)).body as { planFileUrl: string };
      expect(planFileUrl).toMatch(new RegExp(`^/track-plans/${id}\\?v=\\d+$`));
      const shown = ((await admin.get('/v1/admin/tracks').expect(200)).body as { id: string; planFileUrl: string | null }[]).find((track) => track.id === id);
      expect(shown?.planFileUrl).toBe(planFileUrl);
      expect(((await t.http().get('/v1/tracks').expect(200)).body as { name: string; planFileUrl: string | null }[]).find(({ name }) => name === 'خطة')?.planFileUrl).toBe(planFileUrl);

      // No account is needed to read it.
      const served = await t.http().get(`/v1${planFileUrl}`).buffer(true).expect(200);
      expect(served.headers['content-type']).toBe('application/pdf');
      expect(Buffer.from(served.body as Buffer).equals(pdf)).toBe(true);

      await admin.delete(`/v1/admin/tracks/${id}/plan-file`).expect(204);
      await t.http().get(`/v1${planFileUrl}`).expect(404);
      expect(((await admin.get('/v1/admin/tracks').expect(200)).body as { id: string; planFileUrl: string | null }[]).find((track) => track.id === id)?.planFileUrl).toBeNull();
    });

    it('keeps each kind\'s fields apart', async () => {
      const { id } = (await admin.post('/v1/admin/tracks').send({ kind: 'CORRECTION', name: 'x', audience: 'x', durationMonths: 3, focus: 'x', sessionsPerWeek: 2, application: 'x' }).expect(201)).body as { id: string };
      expect((await admin.patch(`/v1/admin/tracks/${id}`).send({ dailyUnit: 'PAGE' }).expect(400)).body).toMatchObject({ code: 'field_not_for_this_track' });
    });

    describe('a set number of ayahs a day', () => {
      const ayahs = { ...memorization, memorizationOrder: undefined, selectedSurahs: [68, 67], dailyUnit: 'AYAHS', dailyAyahs: 7 };

      it.each([
        ['without a number', { dailyAyahs: undefined }],
        ['more than the longest surah', { dailyAyahs: 287 }],
        ['a number with another unit', { dailyUnit: 'PAGE' }],
      ])('is refused %s', async (_name, change) => {
        await admin.post('/v1/admin/tracks').send({ ...ayahs, ...change }).expect(400);
      });

      it('cuts each chosen surah by that number, in the mushaf order, and follows a change to it', async () => {
        const { id } = (await admin.post('/v1/admin/tracks').send(ayahs).expect(201)).body as { id: string };
        const tracks = (await admin.get('/v1/admin/tracks').expect(200)).body as { id: string; scopeLabel: string; dailyAyahs: number }[];
        // Chosen surahs have no direction.
        expect(tracks.find((track) => track.id === id)).toMatchObject({ scopeLabel: 'الملك، القلم', dailyAyahs: 7 });
        const template = await t.prisma.trackTemplate.findUniqueOrThrow({ where: { id }, select: { surahOrder: true } });
        expect(template.surahOrder).toEqual([67, 68]);

        const student = await newStudent();
        await t.prisma.studentPlan.update({ where: { studentId: student.id }, data: { templateId: id, surahOrder: template.surahOrder, completedUnits: 0 } });
        expect((await program(student.accessToken)).summary.nextLabel).toBe('الملك · 1-7');

        // Either part changes alone, and leaving AYAHS drops the number.
        await admin.patch(`/v1/admin/tracks/${id}`).send({ dailyAyahs: 10 }).expect(204);
        expect((await program(student.accessToken)).summary.nextLabel).toBe('الملك · 1-10');
        await admin.patch(`/v1/admin/tracks/${id}`).send({ dailyUnit: 'SURAH' }).expect(204);
        expect(await t.prisma.trackTemplate.findUniqueOrThrow({ where: { id }, select: { dailyAyahs: true } })).toEqual({ dailyAyahs: null });
        expect((await admin.patch(`/v1/admin/tracks/${id}`).send({ dailyUnit: 'AYAHS' }).expect(400)).body).toMatchObject({ code: 'daily_ayahs_invalid' });
        await admin.patch(`/v1/admin/tracks/${id}`).send({ dailyUnit: 'AYAHS', dailyAyahs: 5 }).expect(204);

        // Counting ayahs suits any scope, the whole Quran included.
        const wholeQuran = { memorizationOrder: 'FORWARD', juzFrom: null, juzTo: null, selectedSurahs: [] };
        await admin.patch(`/v1/admin/tracks/${id}`).send(wholeQuran).expect(204);
      });

      it('counts ayahs over the whole Quran or a juz range', async () => {
        await admin.post('/v1/admin/tracks').send({ ...ayahs, selectedSurahs: [] }).expect(201);
        await admin.post('/v1/admin/tracks').send({ ...ayahs, selectedSurahs: [], juzFrom: 29, juzTo: 30 }).expect(201);
      });
    });

    describe('sessions a day', () => {
      const split = { ...memorization, memorizationOrder: undefined, selectedSurahs: [67], dailyUnit: 'AYAHS', dailyAyahs: 7, dailySessions: 2 };
      type Session = { number: number; fromAyah: number; toAyah: number; title: string; done: boolean };
      const sessionsOf = async (token: string) =>
        ((await t.http().get('/v1/me/dashboard').set('Authorization', `Bearer ${token}`).expect(200)).body as { plan: { sessions: Session[] } }).plan.sessions;

      it.each([
        ['one session', { dailySessions: 1 }],
        ['more than four', { dailySessions: 5 }],
      ])('is refused with %s', async (_name, change) => {
        await admin.post('/v1/admin/tracks').send({ ...split, ...change }).expect(400);
      });

      it('splits the day by ayahs, marks each session on its own, and holds the wird until all are done', async () => {
        const { id } = (await admin.post('/v1/admin/tracks').send(split).expect(201)).body as { id: string };
        const template = await t.prisma.trackTemplate.findUniqueOrThrow({ where: { id }, select: { surahOrder: true } });
        const student = await newStudent();
        await t.prisma.studentPlan.update({ where: { studentId: student.id }, data: { templateId: id, surahOrder: template.surahOrder, completedUnits: 0 } });

        // Al-Mulk 1-7, as 1-4 and 5-7.
        expect(await sessionsOf(student.accessToken)).toMatchObject([
          { number: 1, fromAyah: 1, toAyah: 4, title: 'الفترة الأولى', done: false },
          { number: 2, fromAyah: 5, toAyah: 7, title: 'الفترة الثانية', done: false },
        ]);
        const session = (number: number, done: boolean) =>
          t.http().post(`/v1/me/wird/sessions/${number}`).set('Authorization', `Bearer ${student.accessToken}`).send({ done });
        await session(2, true).expect(204);
        expect((await sessionsOf(student.accessToken)).map(({ done }) => done)).toEqual([false, true]);
        await session(3, true).expect(400);

        // Every step done, but the first session isn't.
        await t.prisma.wirdProgress.update({
          where: { planId_unitIndex: { planId: (await t.prisma.studentPlan.findUniqueOrThrow({ where: { studentId: student.id } })).id, unitIndex: 0 } },
          data: { repeatCount: 999, reviewCount: 999, listenCount: 999, doneSteps: Array.from({ length: 50 }, (_, index) => index) },
        });
        const complete = () => t.http().post('/v1/me/wird/complete').set('Authorization', `Bearer ${student.accessToken}`);
        expect((await complete().expect(409)).body).toMatchObject({ code: 'wird_sessions_incomplete' });
        await session(1, true).expect(204);
        await complete().expect(204);

        // Turning the option off keeps the day whole.
        await admin.patch(`/v1/admin/tracks/${id}`).send({ dailySessions: null }).expect(204);
        expect(await sessionsOf(student.accessToken)).toEqual([]);
      });
    });

    it('registers a student on a track the administrator added, and refuses a correction track', async () => {
      const dto = { name: 'مسار مضاف', audience: 'الجميع', durationMonths: 12 };
      const added = (await admin.post('/v1/admin/tracks').send({ kind: 'MEMORIZATION', ...dto, dailyUnit: 'PAGE', wirdDays: [0, 1], consolidationDays: 1 }).expect(201)).body as { id: string };
      const tracks = (await admin.get('/v1/admin/tracks').expect(200)).body as { id: string; code: string }[];
      const { code } = tracks.find(({ id }) => id === added.id)!;

      const register = async (trackId: string) => {
        const phone = newPhone();
        await t.http().post('/v1/auth/otp/request').send({ phone, purpose: 'register' }).expect(202);
        return t
          .http()
          .post('/v1/auth/otp/verify')
          .send({ phone, code: t.codeFor(phone), registration: { fullName: 'نورة علي أحمد', country: 'مصر', ageBand: '20', circleTime: 'isha', section: 'women', trackId, trackStart: null, pledgesAccepted: true } });
      };

      const registered = await register(code);
      expect(registered.status).toBeLessThan(300);
      const profile = (await t.http().get('/v1/me').set(bearer((registered.body as { accessToken: string }).accessToken)).expect(200)).body as { trackId: string };
      expect(profile.trackId).toBe(code);

      expect((await register('correction')).status).toBe(409);
      expect((await register('no-such-track')).status).toBe(409);
    });

    it('closes registration on a stopped track, and keeps those already on it', async () => {
      const tracks = (await admin.get('/v1/admin/tracks').expect(200)).body as { id: string; code: string }[];
      const advanced = tracks.find(({ code }) => code === 'advanced')!;
      await admin.patch(`/v1/admin/tracks/${advanced.id}`).send({ active: false }).expect(204);
      try {
        const phone = newPhone();
        await t.http().post('/v1/auth/otp/request').send({ phone, purpose: 'register' }).expect(202);
        const { body } = await t
          .http()
          .post('/v1/auth/otp/verify')
          .send({ phone, code: t.codeFor(phone), registration: { fullName: 'نورة علي أحمد', country: 'مصر', ageBand: '20', circleTime: 'isha', section: 'women', trackId: 'advanced', trackStart: null, pledgesAccepted: true } })
          .expect(409);
        expect(body).toMatchObject({ code: 'track_closed' });
      } finally {
        await admin.patch(`/v1/admin/tracks/${advanced.id}`).send({ active: true }).expect(204);
      }
    });

    it('applies a new unit size to students in progress, keeping what they memorized', async () => {
      const room = await classroom();
      const templateId = await onShortPlan(room.student.id, [113, 114]);
      await admin.patch(`/v1/admin/tracks/${templateId}`).send({ dailyUnit: 'PAGE' }).expect(204);
      await admin.patch(`/v1/admin/tracks/${templateId}`).send({ dailyUnit: 'SURAH' }).expect(204);
      await complete(room.student.accessToken).expect(204);
      await admin.patch(`/v1/admin/tracks/${templateId}`).send({ dailyUnit: 'PAGE' }).expect(204);
      const plan = await t.prisma.studentPlan.findUniqueOrThrow({ where: { studentId: room.student.id }, include: { logs: true } });
      // Surah 113 fills its page's first part, so the finished surah counts as its one page.
      expect(plan.completedUnits).toBe(1);
      expect(plan.logs.map(({ unitIndex }) => unitIndex)).toEqual([0]);
    });

    it('lets a supervisor set a circle\'s track only while allowed, and only for her teachers\' circles', async () => {
      const room = await classroom();
      const { canEdit } = (await supervisorA.get('/v1/supervisor/templates').expect(200)).body as { canEdit: boolean };
      expect(canEdit).toBe(true);
      const trackId = await trackIdOf(t);
      await supervisorA.patch(`/v1/supervisor/circles/${room.circleId}/track`).send({ trackId }).expect(204);
      await supervisorB.patch(`/v1/supervisor/circles/${room.circleId}/track`).send({ trackId }).expect(404);

      await admin.put('/v1/admin/settings/permissions').send({ openRecord: true, editTemplates: false }).expect(204);
      try {
        expect((await supervisorA.patch(`/v1/supervisor/circles/${room.circleId}/track`).send({ trackId }).expect(403)).body).toMatchObject({ code: 'templates_locked' });
      } finally {
        await admin.put('/v1/admin/settings/permissions').send({ openRecord: true, editTemplates: true }).expect(204);
      }
    });
  });

  describe('administrators only', () => {
    it.each([
      ['get', '/v1/admin/tracks'],
      ['get', '/v1/admin/overview'],
      ['get', '/v1/admin/settings'],
      ['get', '/v1/admin/motivation'],
      ['get', '/v1/admin/quran-content'],
      ['get', '/v1/admin/broadcasts'],
      ['get', '/v1/admin/reports/program'],
      ['post', '/v1/admin/translations'],
      ['put', '/v1/admin/settings/features'],
    ] as const)('keeps %s %s from a supervisor', async (method, path) => {
      await supervisorA[method](path).expect(403);
    });

    it('is closed to the signed-out, students, and bad origins', async () => {
      await t.http().get('/v1/admin/tracks').expect(401);
      const student = await newStudent();
      await t.http().get('/v1/admin/tracks').set(bearer(student.accessToken)).expect(401);
      await request(t.app.getHttpServer()).put('/v1/admin/settings/features').send({}).expect(403);
    });
  });

  describe('settings', () => {
    it('reach the app with no account, and reject a wrong shape', async () => {
      await admin.put('/v1/admin/settings/features').send({ englishEnabled: false, smartRecitation: true, offlineRecitation: true, encouragementEnabled: true }).expect(204);
      try {
        const { body } = await t.http().get('/v1/app-config').expect(200);
        expect(body).toMatchObject({ languages: { ar: true, en: false }, smartRecitation: { enabled: true } });
      } finally {
        await admin.put('/v1/admin/settings/features').send({ englishEnabled: true, smartRecitation: true, offlineRecitation: true, encouragementEnabled: true }).expect(204);
      }
      await admin.put('/v1/admin/settings/features').send({ englishEnabled: 'yes' }).expect(400);
      await admin.put('/v1/admin/gate-rules/conditions').send({ tafsir: true, wrap: true, wrapCount: 0, exam: true, passScore: 7, examDelayDays: 14 }).expect(400);
    });

    it('tells the copy inside a store release to reopen, once that is turned on', async () => {
      const seen = async (headers: Record<string, string>) =>
        ((await t.http().get('/v1/app-config').set(headers).expect(200)).body as { appUpdates: { minVersion: string | null } }).appUpdates.minVersion;
      const store = { 'User-Agent': 'qmm/6 CFNetwork/3896.200.61 Darwin/27.2.0' };
      const setFrom = (reopenFrom: string | null) =>
        t.prisma.appSetting.upsert({ where: { key: 'staleApp' }, create: { key: 'staleApp', value: { reopenFrom } }, update: { value: { reopenFrom } } });

      expect(await seen(store)).toBeNull();
      try {
        await setFrom('2099-01-01T00:00:00Z');
        expect(await seen(store)).toBeNull();
        await setFrom('2026-01-01T03:00:00+03:00');
        expect(await seen(store)).toBe('999.0.0');
        expect(await seen({ ...store, 'X-App-Bundle': '1' })).toBeNull();
        expect(await seen({ 'User-Agent': 'okhttp/4.12.0' })).toBe('999.0.0');
        expect(await seen({ 'User-Agent': 'okhttp/4.12.0', 'X-App-Bundle': '1' })).toBeNull();
        expect(await seen({ 'User-Agent': 'Mozilla/5.0' })).toBeNull();
      } finally {
        await setFrom(null);
      }
    });

    it('turns smart recitation offline off along with smart recitation', async () => {
      await admin.put('/v1/admin/settings/features').send({ englishEnabled: true, smartRecitation: false, offlineRecitation: true, encouragementEnabled: true }).expect(204);
      try {
        expect((await t.http().get('/v1/app-config').expect(200)).body).toMatchObject({ smartRecitation: { enabled: false, offline: false } });
      } finally {
        await admin.put('/v1/admin/settings/features').send({ englishEnabled: true, smartRecitation: true, offlineRecitation: true, encouragementEnabled: true }).expect(204);
      }
    });

    it('records new pledge wording as a new version, and new students against it', async () => {
      const before = ((await admin.get('/v1/admin/settings').expect(200)).body as { pledges: { version: number; items: string[] } }).pledges;
      await admin.put('/v1/admin/settings/pledges').send({ items: before.items.slice(0, 2) }).expect(400);
      await admin.put('/v1/admin/settings/pledges').send({ items: before.items.map((item) => `${item}.`) }).expect(204);
      const student = await newStudent();
      const consents = await t.prisma.userConsent.findMany({ where: { userId: student.id } });
      expect(consents.every(({ version }) => version === String(before.version + 1))).toBe(true);
    });

    it('adds an info page that can then be edited', async () => {
      const { slug } = (await admin.post('/v1/admin/settings/pages').send({ title: 'صفحة', body: 'نص' }).expect(201)).body as { slug: string };
      await admin.patch(`/v1/admin/settings/pages/${slug}`).send({ title: 'صفحة معدلة', body: 'نص' }).expect(204);
      const { pages } = (await t.http().get('/v1/app-config').expect(200)).body as { pages: { slug: string; title: string }[] };
      expect(pages.find((page) => page.slug === slug)?.title).toBe('صفحة معدلة');
    });

    it('edits info pages, and only ones that exist', async () => {
      await admin.patch('/v1/admin/settings/pages/about').send({ title: 'عن قمم', body: 'نص' }).expect(204);
      await admin.patch('/v1/admin/settings/pages/nope').send({ title: 'x', body: 'x' }).expect(404);
      await admin.patch('/v1/admin/settings/pages/ABOUT').send({ title: 'x', body: 'x' }).expect(400);
      const { pages } = (await t.http().get('/v1/app-config').expect(200)).body as { pages: { slug: string; title: string }[] };
      expect(pages.find(({ slug }) => slug === 'about')?.title).toBe('عن قمم');
    });

    it('closes the old record to a new teacher when the permission is off', async () => {
      const from = await classroom();
      const to = await classroom();
      await from.teacher.client.post('/v1/teacher/recitations').send({ studentId: from.student.id, surah: 18, fromAyah: 1, toAyah: 2, ...MASTERED }).expect(201);
      const { id } = (await supervisorA.post('/v1/supervisor/transfers').send({ studentId: from.student.id, toCircleId: to.circleId }).expect(201)).body as { id: string };
      await admin.post(`/v1/admin/transfers/${id}/approve`).expect(204);
      await to.teacher.client.post(`/v1/teacher/transfers/${id}/accept`).expect(204);

      const evaluations = async () =>
        ((await to.teacher.client.get(`/v1/teacher/students/${from.student.id}`).expect(200)).body as { evaluations: { surah: number | null }[] }).evaluations;
      // The recitation, and the day's attendance it earned, which names no surah.
      expect((await evaluations()).filter(({ surah }) => surah !== null)).toHaveLength(1);
      await admin.put('/v1/admin/settings/permissions').send({ openRecord: false, editTemplates: true }).expect(204);
      try {
        expect(await evaluations()).toEqual([]);
      } finally {
        await admin.put('/v1/admin/settings/permissions').send({ openRecord: true, editTemplates: true }).expect(204);
      }
    });
  });

  describe('translations', () => {
    const fullVerses = () => SURAHS.flatMap(({ number, ayahCount }) => Array.from({ length: ayahCount }, (_, i) => ({ surah: number, ayah: i + 1, text: `v ${number}:${i + 1}` })));
    const upload = (client: Agent, content: string | Buffer, filename: string, language = 'English') =>
      client.post('/v1/admin/translations').field('language', language).field('source', 'Test').attach('file', Buffer.from(content), filename);

    it('takes a complete file for review, previews it, and approves one per language', async () => {
      const first = (await upload(admin, JSON.stringify(fullVerses()), 'a.json').expect(201)).body as { id: string; verses: number };
      expect(first.verses).toBe(6236);
      expect((await admin.get(`/v1/admin/translations/${first.id}/preview?surah=18&ayah=10`).expect(200)).body).toMatchObject({ text: 'v 18:10', surahName: 'الكهف' });
      await admin.get(`/v1/admin/translations/${first.id}/preview?surah=18&ayah=999`).expect(404);
      await admin.post(`/v1/admin/translations/${first.id}/approve`).expect(204);
      await admin.post(`/v1/admin/translations/${first.id}/approve`).expect(404);

      const csv = `surah,ayah,text\n${fullVerses().map(({ surah, ayah, text }) => `${surah},${ayah},"${text}"`).join('\n')}`;
      const second = (await upload(admin, csv, 'b.csv').expect(201)).body as { id: string };
      await admin.post(`/v1/admin/translations/${second.id}/approve`).expect(204);

      const { translations } = (await admin.get('/v1/admin/quran-content').expect(200)).body as { translations: { id: string; status: string }[] };
      expect(translations.find(({ id }) => id === first.id)?.status).toBe('REJECTED');
      expect(translations.find(({ id }) => id === second.id)?.status).toBe('APPROVED');
    }, 180_000);

    it('removes a rejected file\'s text', async () => {
      const { id } = (await upload(admin, JSON.stringify(fullVerses()), 'c.json', 'French').expect(201)).body as { id: string };
      await admin.post(`/v1/admin/translations/${id}/reject`).expect(204);
      expect(await t.prisma.translationVerse.count({ where: { translationId: id } })).toBe(0);
    }, 120_000);

    it.each([
      ['a missing verse', () => JSON.stringify(fullVerses().slice(1)), 'x.json', 'incomplete_translation'],
      ['a duplicate verse', () => JSON.stringify([fullVerses()[0], ...fullVerses()]), 'x.json', 'invalid_ayah_reference'],
      ['an ayah that does not exist', () => JSON.stringify([...fullVerses().slice(1), { surah: 1, ayah: 8, text: 'x' }]), 'x.json', 'invalid_ayah_reference'],
      ['markup in the text', () => JSON.stringify(fullVerses().map((v, i) => (i === 5 ? { ...v, text: '<script>alert(1)</script>' } : v))), 'x.json', 'markup_not_allowed'],
      ['broken JSON', () => '{', 'x.json', 'unreadable_file'],
      ['the wrong shape', () => JSON.stringify({ a: 1 }), 'x.json', 'invalid_translation_rows'],
      ['a disguised file type', () => 'MZ', 'x.exe', 'unsupported_file_type'],
    ])('refuses %s and saves nothing', async (_name, content, filename, code) => {
      const before = await t.prisma.translation.count();
      expect((await upload(admin, content(), filename).expect(400)).body).toMatchObject({ code });
      expect(await t.prisma.translation.count()).toBe(before);
    }, 60_000);

    it('refuses a file over the limit, and a request with no file', async () => {
      await upload(admin, Buffer.alloc(21 * 1024 * 1024, 'a'), 'big.json').expect(413);
      await admin.post('/v1/admin/translations').field('language', 'x').field('source', 'y').expect(400);
    }, 60_000);

    it('stores a safe file name, whatever is sent', async () => {
      const { id } = (await upload(admin, JSON.stringify(fullVerses()), '../../etc/passwd.json', 'German').expect(201)).body as { id: string };
      const row = await t.prisma.translation.findUniqueOrThrow({ where: { id } });
      expect(row.fileName).toBe('passwd.json');
    }, 120_000);

    it('checks language files', async () => {
      const send = (content: string, name = 'en.json') => admin.post('/v1/admin/settings/languages/en').attach('file', Buffer.from(content), name);
      expect((await send(JSON.stringify({ hello: 'Hello' })).expect(201)).body).toEqual({ keys: 1 });
      await send(JSON.stringify({ nested: { a: 'b' } })).expect(400);
      await send(JSON.stringify(['a'])).expect(400);
      await send(JSON.stringify({ a: '<img src=x>' })).expect(400);
      await send('x', 'en.txt').expect(400);
      await admin.post('/v1/admin/settings/languages/fr').attach('file', Buffer.from('{}'), 'fr.json').expect(400);
    });
  });

  describe('tadabbur content', () => {
    const content = { lessonType: 'مباشر', sheikh: 'الشيخ', schedule: 'كل خميس', link: 'https://meet.example/kahf', journaling: true, published: true, tasks: [{ title: 'بر الوالدين', note: 'موقف عملي' }] };

    it('lists all 114 surahs with their status', async () => {
      await admin.put('/v1/admin/tadabbur/18').send(content).expect(200);
      await admin.put('/v1/admin/tadabbur/19').send({ ...content, published: false, link: null, tasks: [] }).expect(200);
      const list = (await admin.get('/v1/admin/tadabbur').expect(200)).body as { surah: number; status: string }[];
      expect(list).toHaveLength(114);
      expect(list.find(({ surah }) => surah === 18)?.status).toBe('complete');
      expect(list.find(({ surah }) => surah === 19)?.status).toBe('draft');
      expect(list.find(({ surah }) => surah === 20)?.status).toBe('empty');
    });

    it.each([
      ['publishing with no tasks', { tasks: [] }],
      ['a link that is not https', { link: 'http://meet.example/x' }],
      ['a script link', { link: 'javascript:alert(1)' }],
    ])('rejects %s', async (_name, change) => {
      await admin.put('/v1/admin/tadabbur/21').send({ ...content, ...change }).expect(400);
    });

    it('keeps a task\'s completions when it is edited, and refuses another surah\'s task', async () => {
      const saved = (await admin.put('/v1/admin/tadabbur/22').send(content).expect(200)).body as { content: { tasks: { id: string }[] } };
      const taskId = saved.content.tasks[0].id;
      const student = await newStudent();
      await t.http().post(`/v1/me/practical/${taskId}`).set(bearer(student.accessToken)).expect(204);

      await admin.put('/v1/admin/tadabbur/22').send({ ...content, tasks: [{ id: taskId, title: 'معدلة', note: 'ملاحظة' }] }).expect(200);
      expect(await t.prisma.practicalCompletion.count({ where: { taskId } })).toBe(1);

      await admin.put('/v1/admin/tadabbur/23').send({ ...content, tasks: [{ id: taskId, title: 'سرقة', note: 'x' }] }).expect(404);
      expect((await t.prisma.tadabburTask.findUniqueOrThrow({ where: { id: taskId } })).surah).toBe(22);
    });

    it('hides unpublished content from students', async () => {
      await admin.put('/v1/admin/tadabbur/24').send({ ...content, published: false }).expect(200);
      const student = await newStudent();
      const { text } = await t.http().get('/v1/me/tadabbur/24').set(bearer(student.accessToken)).expect(200);
      expect(text).toBe('');
    });
  });

  describe('gaps from the map', () => {
    const setAdmission = (required: boolean) => admin.put('/v1/admin/settings/admission').send({ required }).expect(204);

    it('accepts a student put in a circle before the admission test', async () => {
      const room = await classroom();
      await setAdmission(true);
      try {
        const student = await newStudent();
        // She isn't among those waiting for a circle until she is accepted, but may still be put in one.
        const waits = async (id: string) => {
          const board = (await supervisorA.get('/v1/supervisor/distribution').expect(200)).body as { unassigned: { id: string }[] };
          return board.unassigned.some((row) => row.id === id);
        };
        const listed = async (status: string, id: string) =>
          ((await admin.get(`/v1/admin/students?status=${status}&limit=100`).expect(200)).body as { items: { id: string; status: string }[] }).items.find((row) => row.id === id)?.status;
        const waiting = async () => ((await admin.get('/v1/admin/overview').expect(200)).body as { stats: { awaitingAssignment: number } }).stats.awaitingAssignment;
        const before = await waiting();
        expect(await waits(student.id)).toBe(false);
        expect(await listed('awaitingAssignment', student.id)).toBeUndefined();
        expect(await listed('awaitingAdmission', student.id)).toBe('awaitingAdmission');
        const passed = await newStudent();
        const tested = async () =>
          ((await supervisorA.get('/v1/admissions').expect(200)).body as { applicants: { id: string; tested: boolean; test: object | null }[] }).applicants.find(({ id }) => id === passed.id);
        expect(await tested()).toMatchObject({ tested: false, test: null });
        await t.prisma.admissionTest.create({ data: { studentId: passed.id, teacherId: room.teacher.id, status: 'COMPLETED', startedAt: new Date(), endedAt: new Date() } });
        expect(await tested()).toMatchObject({ tested: true, test: null });
        await supervisorA.post(`/v1/admissions/${passed.id}/decision`).send({ accepted: true, score: null, note: null }).expect(204);
        expect(await waits(passed.id)).toBe(true);
        expect(await listed('awaitingAssignment', passed.id)).toBe('awaitingAssignment');
        expect(await waiting()).toBe(before + 1);
        const failed = await newStudent();
        await supervisorA.post(`/v1/admissions/${failed.id}/decision`).send({ accepted: false, score: null, note: null }).expect(204);
        expect(await waits(failed.id)).toBe(false);
        expect(await listed('rejected', failed.id)).toBe('rejected');

        await supervisorA.post(`/v1/supervisor/circles/${room.circleId}/students`).send({ studentId: student.id }).expect(204);
        const me = (await t.http().get('/v1/me').set(bearer(student.accessToken)).expect(200)).body as { admission: { status: string } };
        expect(me.admission.status).toBe('accepted');
        expect(await t.prisma.studentPlan.count({ where: { studentId: student.id } })).toBe(1);
        const list = (await supervisorA.get('/v1/admissions').expect(200)).body as { applicants: { id: string }[] };
        expect(list.applicants.some(({ id }) => id === student.id)).toBe(false);
      } finally {
        await setAdmission(false);
      }
    });

    it('holds a new student at the admission test until accepted', async () => {
      await setAdmission(true);
      try {
        const student = await newStudent();
        const me = (await t.http().get('/v1/me').set(bearer(student.accessToken)).expect(200)).body as { admission: { status: string } };
        expect(me.admission.status).toBe('pending');
        await t.http().get('/v1/me/dashboard').set(bearer(student.accessToken)).expect(200);
        expect(await t.prisma.studentPlan.count({ where: { studentId: student.id } })).toBe(0);

        const list = (await supervisorA.get('/v1/admissions').expect(200)).body as { scheduling: string; applicants: { id: string; phone: string }[] };
        expect(list.scheduling).toBe('SUPERVISOR');
        expect(list.applicants.some(({ id }) => id === student.id)).toBe(true);
        await supervisorA.post(`/v1/admissions/${student.id}/decision`).send({ accepted: false, score: 4, note: 'أعيدي بعد شهر' }).expect(204);
        const rejected = (await t.http().get('/v1/me').set(bearer(student.accessToken)).expect(200)).body as { admission: { status: string; note: string } };
        expect(rejected.admission).toEqual({ status: 'rejected', note: 'أعيدي بعد شهر' });
        expect(await t.prisma.studentPlan.count({ where: { studentId: student.id } })).toBe(0);

        await admin.post(`/v1/admissions/${student.id}/decision`).send({ accepted: true, score: 8, note: null }).expect(204);
        expect(await t.prisma.studentPlan.count({ where: { studentId: student.id } })).toBe(1);
        await admin.post(`/v1/admissions/${student.id}/decision`).send({ accepted: false, score: 1, note: null }).expect(404);
        const teacher = await newStaff('TEACHER', supervisorAId);
        await teacher.client.get('/v1/admissions').expect(403);
      } finally {
        await setAdmission(false);
      }
    });

    it('lets the administration reach the waitlist one by one: release, test, or accept straight away', async () => {
      await setAdmission(true);
      try {
        const waitlisted = async () => {
          const student = await newStudent();
          await t.prisma.user.update({ where: { id: student.id }, data: { admissionStatus: 'WAITLISTED' } });
          return student;
        };
        const status = async (id: string) => (await t.prisma.user.findUniqueOrThrow({ where: { id }, select: { admissionStatus: true } })).admissionStatus;
        const [released, tested, passed] = [await waitlisted(), await waitlisted(), await waitlisted()];

        // Supervisors don't see the waitlist, nor act on it.
        const theirs = (await supervisorA.get('/v1/admissions').expect(200)).body as { applicants: { id: string }[] };
        expect(theirs.applicants.some(({ id }) => id === passed.id)).toBe(false);
        await supervisorA.post(`/v1/admissions/${passed.id}/decision`).send({ accepted: true, score: null, note: null }).expect(404);
        await supervisorA.post(`/v1/admissions/${released.id}/release`).expect(403);
        await supervisorA.post('/v1/admissions/notify').send({ title: 'تنبيه', body: 'نص', group: 'WAITLISTED' }).expect(403);

        const ours = (await admin.get('/v1/admissions').expect(200)).body as { applicants: { id: string; status: string }[] };
        expect(ours.applicants.find(({ id }) => id === passed.id)?.status).toBe('WAITLISTED');
        const { body: notice } = await admin.post('/v1/admissions/notify').send({ title: 'تنبيه', body: 'نص', studentIds: [passed.id] }).expect(200);
        expect(notice).toEqual({ recipients: 1 });

        expect((await admin.post(`/v1/admissions/${released.id}/release`).expect(200)).body).toEqual({ status: 'PENDING' });
        expect(await status(released.id)).toBe('PENDING');
        await admin.post(`/v1/admissions/${released.id}/release`).expect(404);

        const teacher = await newStaff('TEACHER', supervisorAId);
        await admin.put(`/v1/admissions/${tested.id}/test`).send({ teacherId: teacher.id, scheduledAt: null }).expect(200);
        expect(await status(tested.id)).toBe('PENDING');

        await admin.post(`/v1/admissions/${passed.id}/decision`).send({ accepted: true, score: null, note: null }).expect(204);
        expect(await status(passed.id)).toBe('ACCEPTED');
        expect(await t.prisma.studentPlan.count({ where: { studentId: passed.id } })).toBe(1);
      } finally {
        await setAdmission(false);
      }
    });

    it('reminds a student before her test, and calls her each minute until she comes in, three times at most', async () => {
      const { teacher } = await classroom();
      const service = t.app.get(AdmissionService);
      const voice = t.app.get(VoiceService);
      const MINUTE = 60_000;
      const base = Date.now();
      const minutes = (count: number, from = base) => new Date(from + count * MINUTE);
      const applicant = async (data: object) => {
        const student = await newStudent();
        await t.prisma.user.update({ where: { id: student.id }, data: { admissionStatus: 'PENDING' } });
        const test = await t.prisma.admissionTest.create({ data: { studentId: student.id, teacherId: teacher.id, ...data } });
        return { ...student, testId: test.id };
      };
      const notices = async (userId: string, key: string) =>
        (await t.prisma.notification.findMany({ where: { userId, dedupeKey: { startsWith: key } }, orderBy: { createdAt: 'asc' }, select: { body: true } })).map(({ body }) => body);

      // Ten minutes before, once, and again only for a new time.
      const waiting = await applicant({ scheduledAt: minutes(30) });
      await service.remindBeforeTest(minutes(19));
      expect(await notices(waiting.id, 'admission-soon')).toHaveLength(0);
      for (const at of [20, 21, 25]) await service.remindBeforeTest(minutes(at));
      expect(await notices(waiting.id, 'admission-soon')).toEqual(['يبدأ اختبارك بعد 10 دقائق. افتحي التطبيق وكوني مستعدة.']);
      await t.prisma.admissionTest.update({ where: { id: waiting.testId }, data: { scheduledAt: minutes(60) } });
      await service.remindBeforeTest(minutes(58));
      expect(await notices(waiting.id, 'admission-soon')).toHaveLength(2);
      // Not begun, so she isn't called.
      await service.callToTest(minutes(61));
      expect(await notices(waiting.id, 'admission-call')).toHaveLength(0);

      const absent = await applicant({ scheduledAt: minutes(0) });
      const comes = await applicant({ scheduledAt: minutes(0) });
      for (const { testId } of [absent, comes]) await teacher.client.post(`/v1/teacher/admission/tests/${testId}/start`).expect(204);
      const { startedAt } = await t.prisma.admissionTest.findUniqueOrThrow({ where: { id: comes.testId } });
      const after = (count: number) => minutes(count, startedAt!.getTime());
      await service.callToTest(after(0.5));
      expect(await notices(comes.id, 'admission-call')).toHaveLength(0);
      await service.callToTest(after(1.1));
      expect(await notices(comes.id, 'admission-call')).toHaveLength(1);
      // She comes in, and dropping out afterwards doesn't call her again.
      const member = { roomId: `admission:${comes.testId}`, role: 'STUDENT' as const, studentId: comes.id, peer: { send: () => undefined, close: () => undefined } };
      voice.join(member);
      voice.leave(member);
      for (const at of [2.1, 2.2, 3.1, 4.1, 5.1]) await service.callToTest(after(at));
      expect(await notices(comes.id, 'admission-call')).toHaveLength(1);
      expect(await notices(absent.id, 'admission-call')).toHaveLength(3);

      // A test that is over calls nobody.
      const ended = await applicant({ scheduledAt: minutes(0), status: 'COMPLETED', startedAt: new Date(base), endedAt: minutes(1) });
      await service.callToTest(minutes(2));
      expect(await notices(ended.id, 'admission-call')).toHaveLength(0);
    });

    it('tells a test the student never came to from one waiting for its result', async () => {
      const { teacher } = await classroom();
      const voice = t.app.get(VoiceService);
      const HOUR = 3_600_000;
      const applicant = async (offset: number) => {
        const student = await newStudent();
        await t.prisma.user.update({ where: { id: student.id }, data: { admissionStatus: 'PENDING' } });
        const test = await t.prisma.admissionTest.create({ data: { studentId: student.id, teacherId: teacher.id, scheduledAt: new Date(Date.now() + offset) } });
        return { ...student, testId: test.id };
      };
      const path = (testId: string) => `/v1/teacher/admission/tests/${testId}`;
      const hold = async ({ id, testId }: { id: string; testId: string }, comes: boolean) => {
        await teacher.client.post(`${path(testId)}/start`).expect(204);
        if (comes) {
          const member = { roomId: `admission:${testId}`, role: 'STUDENT' as const, studentId: id, peer: { send: () => undefined, close: () => undefined } };
          voice.join(member);
          voice.leave(member);
        }
        await teacher.client.post(`${path(testId)}/end`).expect(204);
      };
      type Row = { id: string; status: string; noShow: boolean };
      const hers = async (testId: string) => ((await teacher.client.get('/v1/teacher/admission/tests').expect(200)).body as Row[]).find(({ id }) => id === testId);
      const listed = async (id: string) =>
        ((await admin.get('/v1/admissions').expect(200)).body as { applicants: { id: string; tested: boolean; noShowAt: string | null; test: { status: string } | null }[] }).applicants.find((row) => row.id === id);

      const came = await applicant(-HOUR);
      await hold(came, true);
      expect(await hers(came.testId)).toMatchObject({ status: 'COMPLETED', noShow: false });
      expect(await listed(came.id)).toMatchObject({ tested: true, noShowAt: null, test: null });
      // Coming in is kept with the test, which a server restart in the middle of it doesn't lose.
      await vi.waitFor(async () => expect((await t.prisma.admissionTest.findUniqueOrThrow({ where: { id: came.testId } })).studentJoinedAt).not.toBeNull());

      const absent = await applicant(-HOUR);
      await hold(absent, false);
      expect(await hers(absent.testId)).toMatchObject({ status: 'COMPLETED', noShow: true });
      expect(await listed(absent.id)).toMatchObject({ tested: false, noShowAt: expect.any(String) as string, test: null });
      // Given another time, the missed one leaves the teacher's list.
      await admin.put(`/v1/admissions/${absent.id}/test`).send({ teacherId: teacher.id, scheduledAt: new Date(Date.now() + HOUR).toISOString() }).expect(200);
      expect(await hers(absent.testId)).toBeUndefined();
      expect(await listed(absent.id)).toMatchObject({ tested: false, test: { status: 'SCHEDULED' } });

      // Begun and ended before its time, it is still hers to come to, and may be begun again.
      const early = await applicant(HOUR);
      await hold(early, false);
      expect(await hers(early.testId)).toMatchObject({ status: 'SCHEDULED', noShow: false });
      await hold(early, true);
      expect(await hers(early.testId)).toMatchObject({ status: 'COMPLETED', noShow: false });

      // Tested by phone instead: the teacher still records the result, and she counts as tested.
      const phone = await applicant(-HOUR);
      await hold(phone, false);
      await teacher.client.post(`${path(phone.testId)}/decision`).send({ accepted: true, score: 9, note: null }).expect(204);
      const { accepted } = (await admin.get('/v1/admissions').expect(200)).body as { accepted: { id: string; tested: boolean }[] };
      expect(accepted.find(({ id }) => id === phone.id)).toMatchObject({ tested: true });
    });

    it('serves the method guide as a PDF anyone can open', async () => {
      const response = await t.http().get('/v1/method-guide.pdf').buffer(true).expect(200).expect('content-type', 'application/pdf');
      expect((response.body as Buffer).subarray(0, 5).toString()).toBe('%PDF-');
    });

    it('lets the tester call the student to a test that has begun, until she is in the room', async () => {
      const { teacher } = await classroom();
      const { teacher: other } = await classroom();
      const voice = t.app.get(VoiceService);
      const service = t.app.get(AdmissionService);
      const student = await newStudent();
      await t.prisma.user.update({ where: { id: student.id }, data: { admissionStatus: 'PENDING' } });
      const { id: testId } = await t.prisma.admissionTest.create({ data: { studentId: student.id, teacherId: teacher.id, scheduledAt: new Date() } });
      const path = `/v1/teacher/admission/tests/${testId}`;
      const calls = () => t.prisma.notification.count({ where: { userId: student.id, dedupeKey: { startsWith: 'admission-call-now' } } });
      const code = (body: unknown) => (body as { code: string }).code;
      const inRoom = async () =>
        ((await teacher.client.get('/v1/teacher/admission/tests').expect(200)).body as { id: string; studentInRoom: boolean }[]).find(({ id }) => id === testId)?.studentInRoom;

      expect(code((await teacher.client.post(`${path}/call`).expect(409)).body)).toBe('invalid_test_state');
      await teacher.client.post(`${path}/start`).expect(204);
      await other.client.post(`${path}/call`).expect(404);
      expect(await calls()).toBe(0);

      // The WhatsApp message: as the administration writes it, with the app's link under it.
      const text = async () => ((await teacher.client.get(`${path}/call`).expect(200)).body as { text: string }).text;
      await other.client.get(`${path}/call`).expect(404);
      expect(await text()).toContain('ادخلي من تطبيق قمم.\n\nرابط التطبيق:\nhttps://q1mam.com/app');
      const message = { women: 'الاختبار بدأ يا أختي', men: 'الاختبار بدأ يا أخي', link: 'https://example.com/qimam' };
      await teacher.client.put('/v1/admin/settings/admission-call').send(message).expect(403);
      await admin.put('/v1/admin/settings/admission-call').send({ ...message, link: 'qimam' }).expect(400);
      await admin.put('/v1/admin/settings/admission-call').send({ ...message, women: ' ' }).expect(400);
      await admin.put('/v1/admin/settings/admission-call').send(message).expect(204);
      expect(await text()).toBe('الاختبار بدأ يا أختي\n\nرابط التطبيق:\nhttps://example.com/qimam');
      await admin.put('/v1/admin/settings/admission-call').send({ ...message, link: null }).expect(204);
      expect(await text()).toBe('الاختبار بدأ يا أختي');
      await t.prisma.appSetting.delete({ where: { key: 'admissionCall' } });

      await teacher.client.post(`${path}/call`).expect(204);
      expect(await calls()).toBe(1);
      expect(code((await teacher.client.post(`${path}/call`).expect(409)).body)).toBe('called_just_now');
      expect(await calls()).toBe(1);

      const actor = { id: teacher.id, role: 'TEACHER' } as Parameters<AdmissionService['call']>[0];
      const later = Date.now() + 31_000;
      await service.call(actor, testId, later);
      expect(await calls()).toBe(2);

      // In the room she isn't called. Once she drops out of it she can be.
      expect(await inRoom()).toBe(false);
      const member = { roomId: `admission:${testId}`, role: 'STUDENT' as const, studentId: student.id, peer: { send: () => undefined, close: () => undefined } };
      voice.join(member);
      expect(await inRoom()).toBe(true);
      await expect(service.call(actor, testId, later + 31_000)).rejects.toMatchObject({ response: { code: 'student_in_room' } });
      voice.leave(member);
      await service.call(actor, testId, later + 31_000);
      expect(await calls()).toBe(3);

      await teacher.client.post(`${path}/end`).expect(204);
      expect(code((await teacher.client.post(`${path}/call`).expect(409)).body)).toBe('invalid_test_state');
    });

    it('chooses the track after the admission test: by the tester, or by the student once accepted', async () => {
      await setAdmission(true);
      try {
        const signUp = async (section: 'women' | 'men') => {
          const phone = newPhone();
          await t.http().post('/v1/auth/otp/request').send({ phone, purpose: 'register' }).expect(202);
          const { body } = await t
            .http()
            .post('/v1/auth/otp/verify')
            .send({ phone, code: t.codeFor(phone), registration: { fullName: 'هند علي أحمد', country: 'مصر', ageBand: '20', circleTime: 'isha', section, pledgesAccepted: true } })
            .expect(200);
          const token = (body as { accessToken: string }).accessToken;
          const { id } = (await t.http().get('/v1/me').set(bearer(token)).expect(200)).body as { id: string };
          return { id, token };
        };
        const profile = async (token: string) =>
          (await t.http().get('/v1/me').set(bearer(token)).expect(200)).body as { trackId: string | null; trackStart: string | null };

        // An applicant chooses her track before the test, but no plan begins until she is accepted.
        const chooser = await signUp('women');
        expect((await profile(chooser.token)).trackId).toBeNull();
        await t.http().patch('/v1/me').set(bearer(chooser.token)).send({ track: { trackId: 'steady', trackStart: null } }).expect(200);
        expect((await profile(chooser.token)).trackId).toBe('steady');
        expect(await t.prisma.studentPlan.count({ where: { studentId: chooser.id } })).toBe(0);

        // Accepted on the track she chose: the plan begins on it.
        await supervisorA.post(`/v1/admissions/${chooser.id}/decision`).send({ accepted: true, score: 8, note: null }).expect(204);
        expect(await t.prisma.studentPlan.count({ where: { studentId: chooser.id } })).toBe(1);

        // The tester chooses the track, and the plan begins on it.
        const placed = await signUp('women');
        const tracks = (await supervisorA.get('/v1/admissions/tracks').expect(200)).body as { id: string; code: string; forMen: boolean }[];
        const stabilization = tracks.find(({ code }) => code === 'stabilization')!;
        await supervisorA.post(`/v1/admissions/${placed.id}/decision`).send({ accepted: true, score: 9, note: null, trackId: stabilization.id, trackStart: 'FATIHA' }).expect(204);
        expect(await profile(placed.token)).toMatchObject({ trackId: 'stabilization', trackStart: 'fatiha' });
        expect(await t.prisma.studentPlan.count({ where: { studentId: placed.id } })).toBe(1);

        // Online recitation is for the women's section only, so the tester can't put a man on such a track.
        const man = await signUp('men');
        expect(stabilization.forMen).toBe(false);
        const refused = await supervisorA.post(`/v1/admissions/${man.id}/decision`).send({ accepted: true, score: 9, note: null, trackId: stabilization.id }).expect(409);
        expect(refused.body).toMatchObject({ code: 'track_not_for_section' });
        expect((await profile(man.token)).trackId).toBeNull();
      } finally {
        await setAdmission(false);
      }
    });

    it('runs the admission test in its own room: assigned, booked, started, and decided by the teacher', async () => {
      const setScheduling = (scheduling: string) =>
        admin.put('/v1/admin/settings/admission').send({ required: true, scheduling }).expect(204);
      await setScheduling('STUDENT');
      try {
        const student = await newStudent();
        const other = await newStudent();
        const teacher = await newStaff('TEACHER', supervisorAId);
        const outsider = await newStaff('TEACHER', supervisorBId);
        const me = (path: string) => t.http().get(path).set(bearer(student.accessToken));

        const teachers = (await supervisorA.get('/v1/admissions/teachers').expect(200)).body as { id: string }[];
        expect(teachers.some(({ id }) => id === teacher.id)).toBe(true);
        expect(teachers.some(({ id }) => id === outsider.id)).toBe(false);
        await supervisorA.put(`/v1/admissions/${student.id}/test`).send({ teacherId: outsider.id, scheduledAt: null }).expect(404);

        // Even with STUDENT scheduling the supervisor may set the time, or leave it for the student to book.
        const later = new Date(Date.now() + 2 * 86_400_000).toISOString();
        await supervisorA.put(`/v1/admissions/${student.id}/test`).send({ teacherId: teacher.id, scheduledAt: later }).expect(200);
        const { body: assigned } = await supervisorA.put(`/v1/admissions/${student.id}/test`).send({ teacherId: teacher.id, scheduledAt: null }).expect(200);
        await supervisorA.put(`/v1/admissions/${other.id}/test`).send({ teacherId: teacher.id, scheduledAt: null }).expect(200);
        const testId = (assigned as { id: string }).id;

        const { body: slot } = await teacher.client.post('/v1/teacher/admission/slots').send({ startsAt: later }).expect(201);
        const slotId = (slot as { id: string }).id;
        await teacher.client.post('/v1/teacher/admission/slots').send({ startsAt: later }).expect(409);

        const view = (await me('/v1/me/admission').expect(200)).body as { canBook: boolean; slots: { id: string }[] };
        expect(view.canBook).toBe(true);
        expect(view.slots.map(({ id }) => id)).toEqual([slotId]);

        await t.http().post('/v1/me/admission/book').set(bearer(student.accessToken)).send({ slotId }).expect(200);
        // The same time can't go to two students, and a booked time can't be removed.
        await t.http().post('/v1/me/admission/book').set(bearer(other.accessToken)).send({ slotId }).expect(409);
        await teacher.client.delete(`/v1/teacher/admission/slots/${slotId}`).expect(409);
        const booked = (await me('/v1/me/admission').expect(200)).body as { canBook: boolean; test: { scheduledAt: string } };
        expect(booked.canBook).toBe(false);
        expect(new Date(booked.test.scheduledAt).toISOString()).toBe(later);

        // No room before the teacher starts, and only the assigned teacher's own room.
        await t.http().post(`/v1/me/admission/tests/${testId}/voice-ticket`).set(bearer(student.accessToken)).expect(409);
        await outsider.client.post(`/v1/teacher/admission/tests/${testId}/start`).expect(404);
        await teacher.client.post(`/v1/teacher/admission/tests/${testId}/start`).expect(204);
        await t.http().post(`/v1/me/admission/tests/${testId}/voice-ticket`).set(bearer(student.accessToken)).expect(200);
        await t.http().post(`/v1/me/admission/tests/${testId}/voice-ticket`).set(bearer(other.accessToken)).expect(404);
        await teacher.client.post(`/v1/teacher/admission/tests/${testId}/voice-ticket`).expect(200);
        await supervisorA.put(`/v1/admissions/${student.id}/test`).send({ teacherId: teacher.id, scheduledAt: null }).expect(409);

        await teacher.client.post(`/v1/teacher/admission/tests/${testId}/decision`).send({ accepted: true, score: 9, note: null }).expect(204);
        expect(await t.prisma.studentPlan.count({ where: { studentId: student.id } })).toBe(1);
        expect((await t.prisma.admissionTest.findUniqueOrThrow({ where: { id: testId } })).status).toBe('COMPLETED');
        await t.http().post(`/v1/me/admission/tests/${testId}/voice-ticket`).set(bearer(student.accessToken)).expect(409);

        // The result stays in sight: with the accepted for whoever runs admission, and with the teacher who tested her.
        type Accepted = { id: string; score: number | null; tester: string | null; tested: boolean; circle: string | null; canOpen: boolean };
        const acceptedFor = async (client: Agent) =>
          ((await client.get('/v1/admissions').expect(200)).body as { accepted: Accepted[]; applicants: { id: string }[] }).accepted.find(({ id }) => id === student.id);
        expect(await acceptedFor(admin)).toMatchObject({ score: 9, tested: true, circle: null, canOpen: true });
        expect(await acceptedFor(supervisorA)).toMatchObject({ score: 9, canOpen: false });
        const results = async (client: Agent) => (await client.get('/v1/teacher/admission/results').expect(200)).body as { id: string; accepted: boolean; score: number }[];
        expect(await results(teacher.client)).toMatchObject([{ id: student.id, accepted: true, score: 9 }]);
        expect(await results(outsider.client)).toEqual([]);
        // Her file opens for the supervisor of her circle, and no other.
        const { id: circleId } = (await supervisorA.post('/v1/supervisor/circles').send({ name: 'حلقة القبول', teacherId: teacher.id, trackId: await trackIdOf(t) }).expect(201)).body as { id: string };
        await supervisorA.post(`/v1/supervisor/circles/${circleId}/students`).send({ studentId: student.id }).expect(204);
        expect(await acceptedFor(supervisorA)).toMatchObject({ circle: 'حلقة القبول', canOpen: true });
        expect(await acceptedFor(supervisorB)).toMatchObject({ canOpen: false });

        // A supervisor's decision cancels a test not yet held, and frees nothing it didn't book.
        await supervisorA.post(`/v1/admissions/${other.id}/decision`).send({ accepted: false, score: null, note: null }).expect(204);
        const closed = await t.prisma.admissionTest.findFirstOrThrow({ where: { studentId: other.id } });
        expect(closed.status).toBe('CANCELLED');
      } finally {
        await admin.put('/v1/admin/settings/admission').send({ required: false }).expect(204);
      }
    });

    it('lets the supervisor hold the admission session herself, and the waiting student sees it start', async () => {
      await setAdmission(true);
      try {
        const student = await newStudent();
        const fresh = await newStudent();
        const teacher = await newStaff('TEACHER', supervisorAId);
        const me = () => t.http().get('/v1/me/admission').set(bearer(student.accessToken));

        // A test assigned to a teacher is taken over, and the teacher is told.
        const { body: assigned } = await supervisorA.put(`/v1/admissions/${student.id}/test`).send({ teacherId: teacher.id, scheduledAt: null }).expect(200);
        const { body: hosted } = await supervisorA.post(`/v1/admissions/${student.id}/session`).expect(200);
        const testId = (hosted as { id: string }).id;
        expect(testId).toBe((assigned as { id: string }).id);
        expect(hosted).toMatchObject({ status: 'IN_PROGRESS', teacher: { id: supervisorAId, role: 'SUPERVISOR' } });
        expect(await t.prisma.notification.count({ where: { userId: teacher.id, title: 'تولّت الإدارة اختبار قبول' } })).toBe(1);
        await teacher.client.post(`/v1/teacher/admission/tests/${testId}/start`).expect(404);

        const view = (await me().expect(200)).body as { test: { id: string; status: string; teacher: { role: string } } };
        expect(view.test).toMatchObject({ id: testId, status: 'IN_PROGRESS', teacher: { role: 'SUPERVISOR' } });
        expect(await t.prisma.notification.count({ where: { userId: student.id, title: 'بدأت جلسة اختبار القبول' } })).toBe(1);

        // Both may enter, and asking again goes back into the same session.
        await t.http().post(`/v1/me/admission/tests/${testId}/voice-ticket`).set(bearer(student.accessToken)).expect(200);
        await supervisorA.post(`/v1/admissions/tests/${testId}/voice-ticket`).expect(200);
        await admin.post(`/v1/admissions/tests/${testId}/voice-ticket`).expect(404);
        expect(((await supervisorA.post(`/v1/admissions/${student.id}/session`).expect(200)).body as { id: string }).id).toBe(testId);
        // Someone else can't take over a session in progress.
        await admin.post(`/v1/admissions/${student.id}/session`).expect(409);
        // Whoever holds the session calls the student to it, and nobody else.
        await supervisorA.post(`/v1/admissions/tests/${testId}/call`).expect(204);
        await admin.post(`/v1/admissions/tests/${testId}/call`).expect(404);

        await supervisorA.post(`/v1/admissions/tests/${testId}/end`).expect(204);
        await t.http().post(`/v1/me/admission/tests/${testId}/voice-ticket`).set(bearer(student.accessToken)).expect(409);
        await supervisorA.post(`/v1/admissions/${student.id}/decision`).send({ accepted: true, score: 8, note: null }).expect(204);

        // With no test given yet, one is made for the session.
        const { body: made } = await admin.post(`/v1/admissions/${fresh.id}/session`).expect(200);
        expect(made).toMatchObject({ status: 'IN_PROGRESS', teacher: { role: 'ADMIN' } });
        await admin.post(`/v1/admissions/${fresh.id}/decision`).send({ accepted: false, score: null, note: null }).expect(204);
        expect((await t.prisma.admissionTest.findUniqueOrThrow({ where: { id: (made as { id: string }).id } })).status).toBe('COMPLETED');
      } finally {
        await setAdmission(false);
      }
    });

    it('schedules the admission test with the supervisor herself: a set time, or one of her own free times', async () => {
      await admin.put('/v1/admin/settings/admission').send({ required: true, scheduling: 'BOTH' }).expect(204);
      try {
        const timed = await newStudent();
        const booker = await newStudent();
        const soon = new Date(Date.now() + 86_400_000).toISOString();
        const later = new Date(Date.now() + 3 * 86_400_000).toISOString();

        // A set time with herself: the student sees it, and no teacher is told.
        const { body: mine } = await supervisorA.put(`/v1/admissions/${timed.id}/test`).send({ teacherId: supervisorAId, scheduledAt: soon }).expect(200);
        expect(mine).toMatchObject({ status: 'SCHEDULED', teacher: { id: supervisorAId, role: 'SUPERVISOR' } });
        const seen = (await t.http().get('/v1/me/admission').set(bearer(timed.accessToken)).expect(200)).body as { test: { scheduledAt: string } };
        expect(new Date(seen.test.scheduledAt).toISOString()).toBe(soon);

        // Her own free times, which the student books.
        const { body: slot } = await supervisorA.post('/v1/admissions/slots').send({ startsAt: later }).expect(201);
        await supervisorA.put(`/v1/admissions/${booker.id}/test`).send({ teacherId: supervisorAId, scheduledAt: null }).expect(200);
        const view = (await t.http().get('/v1/me/admission').set(bearer(booker.accessToken)).expect(200)).body as { canBook: boolean; slots: { id: string }[] };
        expect(view.canBook).toBe(true);
        expect(view.slots.map(({ id }) => id)).toContain((slot as { id: string }).id);
        await t.http().post('/v1/me/admission/book').set(bearer(booker.accessToken)).send({ slotId: (slot as { id: string }).id }).expect(200);
        const slots = (await supervisorA.get('/v1/admissions/slots').expect(200)).body as { id: string; bookedBy: string | null }[];
        expect(slots.find(({ id }) => id === (slot as { id: string }).id)?.bookedBy).not.toBeNull();

        // Both are on the schedule, soonest first.
        const schedule = (await admin.get('/v1/admissions/schedule').expect(200)).body as { id: string; student: { id: string } }[];
        const order = schedule.map(({ student }) => student.id).filter((id) => id === timed.id || id === booker.id);
        expect(order).toEqual([timed.id, booker.id]);

        // Starting her own scheduled session keeps its time, and it is no longer on the waiting list of times.
        const { body: started } = await supervisorA.post(`/v1/admissions/${timed.id}/session`).expect(200);
        expect(started).toMatchObject({ id: (mine as { id: string }).id, status: 'IN_PROGRESS' });
        expect(new Date((started as { scheduledAt: string }).scheduledAt).toISOString()).toBe(soon);
        await supervisorA.post(`/v1/admissions/tests/${(mine as { id: string }).id}/end`).expect(204);
        await supervisorA.post(`/v1/admissions/${timed.id}/decision`).send({ accepted: false, score: null, note: null }).expect(204);
        await supervisorA.post(`/v1/admissions/${booker.id}/decision`).send({ accepted: false, score: null, note: null }).expect(204);
      } finally {
        await setAdmission(false);
      }
    });

    it('sends reminders at the student\'s own time, in their own zone', async () => {
      const student = await newStudent();
      await t.http().patch('/v1/me').set(bearer(student.accessToken)).send({ preferences: { timeZone: 'America/New_York', reminderMinutes: 18 * 60 } }).expect(200);
      await t.http().patch('/v1/me').set(bearer(student.accessToken)).send({ preferences: { timeZone: 'Not/AZone' } }).expect(400);
      await t.http().patch('/v1/me').set(bearer(student.accessToken)).send({ preferences: { reminderMinutes: 1440 } }).expect(400);
      
      
      const service = t.app.get(NotificationsService);
      const count = () => t.prisma.notification.count({ where: { userId: student.id, type: { in: ['DAILY_WIRD', 'WEEKLY_REVIEW'] } } });

      // 14:00 in Riyadh on a Wednesday is 06:00 in New York: past Riyadh's evening rule, before this student's time.
      await service.sendWirdReminders(new Date('2026-11-11T11:00:00Z'));
      await service.sendReviewReminders(new Date('2026-11-11T11:00:00Z'));
      expect(await count()).toBe(0);
      // 18:30 in New York.
      await service.sendWirdReminders(new Date('2026-11-11T23:30:00Z'));
      await service.sendReviewReminders(new Date('2026-11-11T23:30:00Z'));
      await service.sendWirdReminders(new Date('2026-11-11T23:35:00Z'));
      await service.sendReviewReminders(new Date('2026-11-11T23:35:00Z'));
      expect(await count()).toBe(1);
    });

    it('sends each absence warning once, one higher level at a time, and starts over after attending', async () => {
      const room = await classroom();
      const service = t.app.get(NotificationsService);
      const warnings = () => t.prisma.notification.findMany({ where: { userId: room.student.id, dedupeKey: { startsWith: 'absence:' } }, orderBy: { createdAt: 'asc' }, select: { title: true } });
      const record = async (attendance: 'ABSENT' | 'PRESENT', daysAgo: number) => {
        const at = dateOnly(-daysAgo);
        await t.prisma.evaluation.create({ data: { studentId: room.student.id, title: 'حضور', attendance, attendanceOn: at, createdAt: at } });
        await service.checkAbsence(room.student.id);
      };
      await record('ABSENT', 3);
      expect(await warnings()).toHaveLength(0);
      await record('ABSENT', 2);
      await service.checkAbsence(room.student.id);
      expect(await warnings()).toHaveLength(1);
      await record('ABSENT', 1);
      expect((await warnings()).map(({ title }) => title)).toEqual(['بنيتنا، افتقدنا حضورك', 'طالت غيبتك']);
      await t.prisma.evaluation.deleteMany({ where: { studentId: room.student.id } });
      await record('PRESENT', 0);
      expect(await t.prisma.absenceWarning.count({ where: { studentId: room.student.id, resolvedAt: null } })).toBe(0);
    });

    it('schedules recited segments further out with each review', async () => {
      const room = await classroom();
      const token = room.student.accessToken;
      const recite = (fromAyah: number, toAyah: number, segmentStatus: string) =>
        room.teacher.client.post('/v1/teacher/recitations').send({ studentId: room.student.id, surah: 2, fromAyah, toAyah, score: 7, segmentStatus, attendance: 'PRESENT' }).expect(201);
      await recite(1, 5, 'NEEDS_REVIEW');
      await recite(6, 10, 'MASTERED');
      type Segment = { id: string; level: string; daysLeft: number; reviewedToday: boolean };
      const schedule = async () => (await t.http().get('/v1/me/review-schedule').set(bearer(token)).expect(200)).body as { today: Segment[]; upcoming: Segment[] };

      const first = await schedule();
      expect(first.upcoming.map(({ level, daysLeft }) => [level, daysLeft])).toEqual([['needs_review', 1], ['mastered', 7]]);

      const segment = first.upcoming[0];
      await t.http().post(`/v1/me/review-schedule/${segment.id}/done`).set(bearer(token)).expect(204);
      await t.http().post(`/v1/me/review-schedule/${segment.id}/done`).set(bearer(token)).expect(204);
      const second = await schedule();
      const moved = second.upcoming.find(({ id }) => id === segment.id)!;
      expect(moved).toMatchObject({ daysLeft: 3, reviewedToday: true });

      const other = await newStudent();
      await t.http().post(`/v1/me/review-schedule/${segment.id}/done`).set(bearer(other.accessToken)).expect(404);
    });

    it('fills the teacher\'s file, records stage exams, and tells the teacher what students did', async () => {
      const room = await classroom();
      const teacher = room.teacher.client;
      const { id: taskId } = (await teacher.post('/v1/teacher/tasks').send({ title: 'مهمة', studentId: room.student.id, recurrence: 'DAILY' }).expect(201)).body as { id: string };
      await t.http().post(`/v1/me/tasks/${taskId}/complete`).set(bearer(room.student.accessToken)).expect(204);
      await t.http().post(`/v1/me/tasks/${taskId}/complete`).set(bearer(room.student.accessToken)).expect(204);

      const inbox = (await teacher.get('/v1/staff/notifications').expect(200)).body as { unread: number; items: { id: string; title: string; opens: string | null }[] };
      expect(inbox.unread).toBe(1);
      expect(inbox.items[0]).toMatchObject({ title: 'نُفّذت مهمة', opens: 'tasks' });
      await teacher.post(`/v1/staff/notifications/${inbox.items[0].id}/read`).expect(204);
      expect(((await teacher.get('/v1/staff/notifications').expect(200)).body as { unread: number }).unread).toBe(0);

      await teacher.post('/v1/teacher/stage-exams').send({ studentId: room.student.id, stage: 1, score: 9 }).expect(201);
      const exams = (await teacher.get('/v1/teacher/stage-exams').expect(200)).body as { items: { passed: boolean; student: { name: string } }[] };
      expect(exams.items[0].passed).toBe(true);
      expect(await t.prisma.notification.count({ where: { userId: room.student.id, title: 'نتيجة الاختبار المرحلي' } })).toBe(1);

      await teacher.post('/v1/teacher/recitations').send({ studentId: room.student.id, surah: 2, fromAyah: 1, toAyah: 3, score: 8, segmentStatus: 'MASTERED', attendance: 'PRESENT' }).expect(201);
      const record = (await teacher.get(`/v1/teacher/students/${room.student.id}/record`).expect(200)).body as {
        recitations: object[];
        stageExams: object[];
        attendance: object[];
        tasks: { done: boolean }[];
      };
      expect(record.recitations).toHaveLength(1);
      expect(record.stageExams).toHaveLength(1);
      expect(record.attendance).toHaveLength(1);
      expect(record.tasks[0].done).toBe(true);

      const stranger = await newStaff('TEACHER', supervisorAId);
      await stranger.client.get(`/v1/teacher/students/${room.student.id}/record`).expect(404);
    });

    it('shows a teacher the announcements that reach them, and no others', async () => {
      const room = await classroom();
      const title = `إعلان ${randomId().slice(0, 6)}`;
      await supervisorA.post('/v1/supervisor/announcements').send({ audience: 'CIRCLE', circleId: room.circleId, title, body: 'نص' }).expect(201);
      const seen = (await room.teacher.client.get('/v1/teacher/announcements').expect(200)).body as { title: string }[];
      expect(seen.some((item) => item.title === title)).toBe(true);
      const other = await newStaff('TEACHER', supervisorBId);
      const hidden = (await other.client.get('/v1/teacher/announcements').expect(200)).body as { title: string }[];
      expect(hidden.some((item) => item.title === title)).toBe(false);
    });

    it('recovers a password by mail, without revealing who has an account', async () => {
      const staff = await newStaff('TEACHER', supervisorAId);
      const before = t.mails.length;
      await agent().post('/v1/staff/auth/password/forgot').send({ email: 'nobody-here@qimam.test' }).expect(204);
      await agent().post('/v1/staff/auth/password/forgot').send({ email: staff.email }).expect(204);
      // The mail goes out after the reply, past a few database round trips.
      await vi.waitFor(() => expect(t.mails.length).toBe(before + 1), { timeout: 10_000 });
      expect(t.mails.at(-1)?.to).toBe(staff.email);
      const token = /token=([A-Za-z0-9_-]{43})/.exec(t.mails.at(-1)?.text ?? '')?.[1];
      expect(token).toBeTruthy();

      const fresh = 'Another-Strong-Pass-5512';
      await agent().post('/v1/staff/auth/password/set').send({ token, password: fresh }).expect(204);
      await agent().post('/v1/staff/auth/password/set').send({ token, password: fresh }).expect(400);
      await agent().post('/v1/staff/auth/login').send({ identifier: staff.email, password: PASSWORD }).expect(401);
      await agent().post('/v1/staff/auth/login').send({ identifier: staff.email, password: fresh }).expect(200);
    });

    it('serves uploaded interface files and only approved translations', async () => {
      await admin.post('/v1/admin/settings/languages/en').attach('file', Buffer.from(JSON.stringify({ 'حسابي': 'My account' })), 'en.json').expect(201);
      const { body: config } = await t.http().get('/v1/app-config').expect(200);
      expect((config as { languagePacks: { code: string }[] }).languagePacks.some(({ code }) => code === 'en')).toBe(true);
      const { body: pack } = await t.http().get('/v1/language-packs/en').expect(200);
      expect((pack as { content: Record<string, string> }).content['حسابي']).toBe('My account');
      await t.http().get('/v1/language-packs/fr').expect(400);

      const unknown = randomId();
      await t.http().get(`/v1/translations/${unknown}/surahs/1`).expect(404);
    });
  });

  describe('sections', () => {
    it('keeps the men\'s and the women\'s sections apart, and speaks to each in its own wording', async () => {
      const man = await newStudent('men');
      const me = (await t.http().get('/v1/me').set(bearer(man.accessToken)).expect(200)).body as { section: string; trackId: string | null };
      expect(me).toMatchObject({ section: 'men', trackId: null });
      await t.http().post('/v1/auth/otp/verify').send({ phone: newPhone(), code: '000000', registration: { fullName: 'سعد علي أحمد', country: 'مصر', ageBand: '20', circleTime: 'isha', trackId: 'steady', trackStart: null, pledgesAccepted: true } }).expect(400);

      // Online recitation is for the women's section only: a track that uses it is closed to men, and hidden from them.
      const recorded = await recordedTrack();
      const live = await t.http().patch('/v1/me').set(bearer(man.accessToken)).send({ track: { trackId: 'steady', trackStart: null } }).expect(409);
      expect(live.body).toMatchObject({ code: 'track_not_for_section' });
      const publicTracks = (await t.http().get('/v1/tracks').expect(200)).body as { code: string; liveRecitation: boolean }[];
      expect(publicTracks.find(({ code }) => code === 'steady')?.liveRecitation).toBe(true);
      expect(publicTracks.find(({ code }) => code === recorded.code)?.liveRecitation).toBe(false);
      await t.http().patch('/v1/me').set(bearer(man.accessToken)).send({ track: { trackId: recorded.code, trackStart: null } }).expect(200);
      const goLive = await admin.patch(`/v1/admin/tracks/${recorded.id}`).send({ recitationMode: 'LIVE' }).expect(409);
      expect(goLive.body).toMatchObject({ code: 'track_has_men' });

      // A woman's circle takes no man, and a man can't teach it.
      const { circleId, student: woman } = await classroom();
      const womenTeacher = await newStaff('TEACHER', supervisorAId);
      const { id: womenCircle } = (await supervisorA.post('/v1/supervisor/circles').send({ name: `حلقة ${randomId().slice(0, 6)}`, teacherId: womenTeacher.id, trackId: recorded.id }).expect(201)).body as { id: string };
      const placed = await supervisorA.post(`/v1/supervisor/circles/${womenCircle}/students`).send({ studentId: man.id }).expect(409);
      expect(placed.body).toMatchObject({ code: 'section_mismatch' });
      // A man is supervised in the men's section only.
      const menSupervisor = await newStaff('SUPERVISOR', undefined, 'MEN');
      const maleTeacher = await newStaff('TEACHER', menSupervisor.id, 'MEN');
      expect((await admin.post(`/v1/admin/teachers/${maleTeacher.id}/move`).send({ supervisorId: supervisorAId }).expect(409)).body).toMatchObject({ code: 'section_mismatch' });
      await supervisorA.patch(`/v1/supervisor/circles/${circleId}`).send({ teacherId: maleTeacher.id }).expect(404);
      const swapped = await admin.patch(`/v1/admin/circles/${circleId}`).send({ teacherId: maleTeacher.id }).expect(409);
      expect(swapped.body).toMatchObject({ code: 'section_mismatch' });

      // His own section's circle takes him.
      const { id: menCircle } = (await menSupervisor.client.post('/v1/supervisor/circles').send({ name: `حلقة ${randomId().slice(0, 6)}`, teacherId: maleTeacher.id, trackId: recorded.id }).expect(201)).body as { id: string };
      await menSupervisor.client.post(`/v1/supervisor/circles/${menCircle}/students`).send({ studentId: man.id }).expect(204);
      const profile = (await admin.get('/v1/staff/auth/me').expect(200)).body as { section: string };
      expect(profile.section).toBe('WOMEN');

      await t.app.get(NotificationsService).send([man.id, woman.id], { type: 'GENERAL', title: 'أحسنت{{|ِ}}', body: 'راسل{{|ي}} {{معلمك|معلمتك}}', dedupeKey: `section:${randomId()}` });
      const sent = await t.prisma.notification.findMany({ where: { userId: { in: [man.id, woman.id] }, type: 'GENERAL', title: { startsWith: 'أحسنت' } }, select: { userId: true, title: true, body: true } });
      expect(sent.find(({ userId }) => userId === man.id)).toMatchObject({ title: 'أحسنت', body: 'راسل معلمك' });
      expect(sent.find(({ userId }) => userId === woman.id)).toMatchObject({ title: 'أحسنتِ', body: 'راسلي معلمتك' });
    });
  });

  describe('badges', () => {
    const manual = {
      label: 'شارة',
      condition: null,
      look: { visual: 'EMOJI', icon: '🏅' },
      color: '#2FB59B',
      audience: 'STUDENTS',
      trigger: 'MANUAL',
      threshold: null,
      supervisorCanAward: true,
    };
    const create = async (fields: object) => ((await admin.post('/v1/admin/badges').send({ ...manual, ...fields }).expect(201)).body as { id: string }).id;
    type Listed = { id: string; visual: string; icon: string; condition: string | null; awarded: number };
    const listed = async (id: string) => ((await admin.get('/v1/admin/badges').expect(200)).body as { badges: Listed[] }).badges.find((badge) => badge.id === id)!;

    it('creates badges with an emoji or an icon, and checks the rule', async () => {
      const id = await create({});
      expect(await listed(id)).toMatchObject({ visual: 'EMOJI', icon: '🏅', awarded: 0 });

      await admin.post('/v1/admin/badges').send({ ...manual, look: { visual: 'EMOJI', icon: 'not an emoji' } }).expect(400);
      await admin.post('/v1/admin/badges').send({ ...manual, look: { visual: 'ICON', icon: 'not-an-icon' } }).expect(400);
      // An automatic rule needs its count, and is for students only.
      await admin.post('/v1/admin/badges').send({ ...manual, trigger: 'SURAH_PASSED' }).expect(400);
      await admin.post('/v1/admin/badges').send({ ...manual, trigger: 'WIRD_DAYS', threshold: 5, audience: 'STAFF' }).expect(400);

      const counted = await create({ trigger: 'PAGES_MEMORIZED', threshold: 3, look: { visual: 'ICON', icon: 'book-outline' } });
      expect((await listed(counted)).condition).toBe('حفظ 3 صفحات');
      await admin.patch(`/v1/admin/badges/${counted}`).send({ trigger: 'MANUAL' }).expect(400);
      await admin.patch(`/v1/admin/badges/${counted}`).send({ trigger: 'MANUAL', threshold: null, audience: 'EVERYONE', label: 'معدلة' }).expect(204);

      await supervisorA.post('/v1/admin/badges').send(manual).expect(403);
      await t.prisma.badge.deleteMany({ where: { id: { in: [id, counted] } } });
    });

    it('stores only a 256×256 PNG, and serves it publicly', async () => {
      const id = await create({ look: { visual: 'IMAGE' } });
      const png = (width: number, height: number) => {
        const header = Buffer.alloc(33);
        Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]).copy(header);
        header.writeUInt32BE(13, 8);
        header.write('IHDR', 12, 'ascii');
        header.writeUInt32BE(width, 16);
        header.writeUInt32BE(height, 20);
        return header;
      };
      const upload = (data: Buffer) => admin.put(`/v1/admin/badges/${id}/image`).attach('file', data, 'badge.png');

      expect((await upload(png(512, 512)).expect(400)).body).toMatchObject({ code: 'invalid_image_size' });
      expect((await upload(Buffer.from('GIF89a not a png')).expect(400)).body).toMatchObject({ code: 'unsupported_file_type' });
      const { imageUrl } = (await upload(png(256, 256)).expect(200)).body as { imageUrl: string };
      expect(imageUrl).toMatch(new RegExp(`^/badges/${id}/image\\?v=\\d+$`));

      const served = await t.http().get(`/v1${imageUrl}`).expect(200);
      expect(served.headers['content-type']).toBe('image/png');
      expect(served.headers['cross-origin-resource-policy']).toBe('cross-origin');
      await t.prisma.badge.delete({ where: { id } });
    });

    it('lets a supervisor give a badge to her own teachers and students only, once, and take back only her own', async () => {
      const { teacher, student } = await classroom();
      const outsider = await newStudent();
      const id = await create({ audience: 'EVERYONE' });
      const adminOnly = await create({ supervisorCanAward: false });

      await supervisorA.post('/v1/staff/badges/awards').send({ badgeId: id, userId: student.id, note: 'تميز' }).expect(204);
      expect((await supervisorA.post('/v1/staff/badges/awards').send({ badgeId: id, userId: student.id }).expect(409)).body).toMatchObject({ code: 'badge_already_held' });
      await supervisorA.post('/v1/staff/badges/awards').send({ badgeId: id, userId: teacher.id }).expect(204);
      // Outside her oversight, or a badge she may not give.
      await supervisorA.post('/v1/staff/badges/awards').send({ badgeId: id, userId: outsider.id }).expect(404);
      await supervisorB.post('/v1/staff/badges/awards').send({ badgeId: id, userId: outsider.id }).expect(404);
      await supervisorA.post('/v1/staff/badges/awards').send({ badgeId: adminOnly, userId: outsider.id }).expect(404);

      expect(await t.prisma.notification.count({ where: { userId: student.id, type: 'BADGES' } })).toBe(1);
      const mine = (await teacher.client.get('/v1/staff/badges/mine').expect(200)).body as { id: string }[];
      expect(mine.map((badge) => badge.id)).toEqual([id]);
      const board = (await t.http().get('/v1/me/badge-board').set(bearer(student.accessToken)).expect(200)).body as { badges: { id: string; awardedAt: string | null; note: string | null }[] };
      expect(board.badges.find((badge) => badge.id === id)).toMatchObject({ note: 'تميز' });

      // The administration gives to anyone, and a badge goes only to its audience.
      await admin.post('/v1/staff/badges/awards').send({ badgeId: adminOnly, userId: outsider.id }).expect(204);
      expect((await admin.post('/v1/staff/badges/awards').send({ badgeId: adminOnly, userId: teacher.id }).expect(409)).body).toMatchObject({ code: 'badge_not_for_recipient' });

      await supervisorB.delete(`/v1/staff/badges/awards/${id}/${student.id}`).expect(404);
      await supervisorA.delete(`/v1/staff/badges/awards/${adminOnly}/${outsider.id}`).expect(404);
      await supervisorA.delete(`/v1/staff/badges/awards/${id}/${student.id}`).expect(204);
      await teacher.client.post('/v1/staff/badges/awards').send({ badgeId: id, userId: student.id }).expect(403);
      await t.prisma.badge.deleteMany({ where: { id: { in: [id, adminOnly] } } });
    });

    it('pins up to three badges, shown to those who can see the holder', async () => {
      const { teacher, student } = await classroom();
      const ids = [await create({}), await create({}), await create({}), await create({})];
      for (const badgeId of ids) await admin.post('/v1/staff/badges/awards').send({ badgeId, userId: student.id }).expect(204);
      const pin = (badgeIds: string[]) => t.http().put('/v1/me/badges/pins').set(bearer(student.accessToken)).send({ badgeIds });

      await pin(ids).expect(400);
      // Only badges she holds.
      await pin([randomId()]).expect(404);
      await pin([ids[2], ids[0]]).expect(204);

      type Shown = Record<string, { pinned: { id: string }[]; total: number }>;
      const seen = (await teacher.client.get(`/v1/staff/badges/showcase?ids=${student.id}`).expect(200)).body as Shown;
      expect(seen[student.id].total).toBe(4);
      expect(seen[student.id].pinned.map(({ id }) => id)).toEqual([ids[2], ids[0]]);
      await supervisorA.get(`/v1/staff/badges/of/${student.id}`).expect(200);
      // Outside her reach, a supervisor sees nothing.
      expect((await supervisorB.get(`/v1/staff/badges/showcase?ids=${student.id}`).expect(200)).body).toEqual({});
      await supervisorB.get(`/v1/staff/badges/of/${student.id}`).expect(404);

      // Her teacher's pinned badge shows in her circle.
      const staffBadge = await create({ audience: 'STAFF' });
      await admin.post('/v1/staff/badges/awards').send({ badgeId: staffBadge, userId: teacher.id }).expect(204);
      await teacher.client.put('/v1/staff/badges/mine/pins').send({ badgeIds: [staffBadge] }).expect(204);
      const circle = (await t.http().get('/v1/me/circle').set(bearer(student.accessToken)).expect(200)).body as { teacherBadges: { pinned: { id: string }[] } };
      expect(circle.teacherBadges.pinned.map(({ id }) => id)).toEqual([staffBadge]);

      await t.prisma.badge.deleteMany({ where: { id: { in: [...ids, staffBadge] } } });
    });

    it('manages encouragement messages, and sends them on Saturday only when on, to every student, an old opt-out included', async () => {
      const text = `رسالة ${randomId().slice(0, 6)}`;
      await admin.post('/v1/admin/encouragement-messages').send({ text }).expect(204);
      await admin.post('/v1/admin/encouragement-messages').send({ text }).expect(409);

      const wants = await newStudent();
      // Notifications can no longer be turned off: a student who asked to is sent it too.
      const declines = await newStudent();
      await t.http().patch('/v1/me').set(bearer(declines.accessToken)).send({ preferences: { notifications: { encouragement: false } } }).expect(200);
      const saturday = new Date('2026-11-14T09:00:00Z');
      const service = t.app.get(NotificationsService);
      const countFor = (id: string) => t.prisma.notification.count({ where: { userId: id, type: 'ENCOURAGEMENT' } });

      await admin.put('/v1/admin/settings/features').send({ englishEnabled: true, smartRecitation: true, offlineRecitation: true, encouragementEnabled: false }).expect(204);
      await service.sendWeeklyEncouragement(saturday);
      expect(await countFor(wants.id)).toBe(0);

      await admin.put('/v1/admin/settings/features').send({ englishEnabled: true, smartRecitation: true, offlineRecitation: true, encouragementEnabled: true }).expect(204);
      await service.sendWeeklyEncouragement(new Date('2026-11-13T09:00:00Z'));
      expect(await countFor(wants.id)).toBe(0);
      await service.sendWeeklyEncouragement(saturday);
      await service.sendWeeklyEncouragement(saturday);
      expect(await countFor(wants.id)).toBe(1);
      expect(await countFor(declines.id)).toBe(1);
    });

    it('honors a circle once a month, and tells its students and its teacher', async () => {
      const room = await classroom();
      const noCertificates = { studentTemplateId: null, teacherTemplateId: null };
      await admin.post(`/v1/admin/circles/${room.circleId}/honor`).send(noCertificates).expect(201);
      await admin.post(`/v1/admin/circles/${room.circleId}/honor`).send(noCertificates).expect(409);
      expect(await t.prisma.notification.count({ where: { userId: room.student.id, dedupeKey: { startsWith: 'honor:' } } })).toBe(1);
      expect(await t.prisma.notification.count({ where: { userId: room.teacher.id, dedupeKey: { startsWith: 'honor-certificate:' } } })).toBe(1);
      expect(await t.prisma.issuedCertificate.count({ where: { circleId: room.circleId } })).toBe(0);
    });

    it('gives the chosen circle certificates to its students and its teacher', async () => {
      const room = await classroom();
      const design = async (trigger: 'CIRCLE_HONOR' | 'CIRCLE_HONOR_TEACHER') =>
        (
          (
            await admin
              .post('/v1/admin/certificates')
              .send({
                name: `تكريم ${randomId().slice(0, 6)}`,
                trigger,
                width: 842,
                height: 595,
                elements: [{ id: 'name', type: 'text', x: 0, y: 0, w: 800, h: 40, text: '{{name}} · {{circle}} · {{note}}', size: 20, bold: true, color: '#000000', align: 'center' }],
              })
              .expect(201)
          ).body as { id: string }
        ).id;
      const studentDesign = await design('CIRCLE_HONOR');
      const teacherDesign = await design('CIRCLE_HONOR_TEACHER');

      type Options = { circle: { name: string }; students: { templates: { id: string }[] }; teacher: { templates: { id: string }[]; values: { name: string } } | null };
      const options = (await admin.get(`/v1/admin/circles/${room.circleId}/honor`).expect(200)).body as Options;
      expect(options.students.templates.map(({ id }) => id)).toContain(studentDesign);
      expect(options.teacher?.templates.map(({ id }) => id)).toContain(teacherDesign);
      expect(options.teacher?.templates.map(({ id }) => id)).not.toContain(studentDesign);

      const { body } = await admin
        .post(`/v1/admin/circles/${room.circleId}/honor`)
        .send({ studentTemplateId: studentDesign, teacherTemplateId: teacherDesign, note: 'تقديرًا للتميز' })
        .expect(201);
      expect(body).toEqual({ studentCertificates: 1, teacherCertificate: true });

      // The student finds hers in the app.
      const held = (await t.http().get('/v1/me/certificates').set(bearer(room.student.accessToken)).expect(200)).body as { id: string; title: string }[];
      const studentCopy = held.find(({ title }) => title.startsWith('تكريم'));
      expect(studentCopy).toBeDefined();
      const studentPage = (await t.http().get(`/v1/me/certificates/${studentCopy!.id}`).set(bearer(room.student.accessToken)).expect(200)).body as { elements: { text?: string }[] };
      expect(studentPage.elements[0].text).toContain(options.circle.name);
      expect(studentPage.elements[0].text).toContain('تقديرًا للتميز');

      // The teacher finds hers on the dashboard, and only hers.
      const mine = (await room.teacher.client.get('/v1/staff/certificates/mine').expect(200)).body as { id: string }[];
      expect(mine).toHaveLength(1);
      const teacherPage = (await room.teacher.client.get(`/v1/staff/certificates/mine/${mine[0].id}`).expect(200)).body as { elements: { text?: string }[] };
      expect(teacherPage.elements[0].text).toContain(options.teacher!.values.name);
      await room.teacher.client.get(`/v1/staff/certificates/mine/${studentCopy!.id}`).expect(404);

      await t.prisma.certificateTemplate.deleteMany({ where: { id: { in: [studentDesign, teacherDesign] } } });
    });

    it('keeps signatures without a background, prints them on certificates, and keeps those in use', async () => {
      // A 2×2 PNG: colour type 6 has an alpha channel, colour type 2 has none and so keeps its background.
      const png = (colorType: 2 | 6) => {
        const chunk = (type: string, data: Buffer) => {
          const body = Buffer.concat([Buffer.from(type, 'ascii'), data]);
          const length = Buffer.alloc(4);
          length.writeUInt32BE(data.length);
          const crc = Buffer.alloc(4);
          crc.writeUInt32BE(zlib.crc32(body));
          return Buffer.concat([length, body, crc]);
        };
        const header = Buffer.alloc(13);
        header.writeUInt32BE(2, 0);
        header.writeUInt32BE(2, 4);
        header[8] = 8;
        header[9] = colorType;
        const row = Buffer.concat([Buffer.from([0]), Buffer.alloc(2 * (colorType === 6 ? 4 : 3))]);
        return Buffer.concat([
          Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
          chunk('IHDR', header),
          chunk('IDAT', zlib.deflateSync(Buffer.concat([row, row]))),
          chunk('IEND', Buffer.alloc(0)),
        ]);
      };
      const upload = (file: Buffer, name = 'توقيع المشرفة') =>
        admin.post('/v1/admin/certificates/assets').field('name', name).field('kind', 'SIGNATURE').attach('file', file, 'signature.png');

      await upload(png(2)).expect(400);
      await upload(Buffer.from('not a picture')).expect(400);
      const { id: assetId } = (await upload(png(6)).expect(201)).body as { id: string };
      const library = (await admin.get('/v1/admin/certificates/assets').expect(200)).body as { id: string; width: number; src: string }[];
      expect(library.find(({ id }) => id === assetId)).toMatchObject({ width: 2, src: expect.stringMatching(/^data:image\/png;base64,/) });

      const { id: designId } = (
        await admin
          .post('/v1/admin/certificates')
          .send({ name: 'شهادة موقّعة', trigger: 'MANUAL', width: 842, height: 595, elements: [{ id: 'sign', type: 'image', assetId, x: 100, y: 450, w: 160, h: 80 }] })
          .expect(201)
      ).body as { id: string };
      const design = (await admin.get(`/v1/admin/certificates/${designId}`).expect(200)).body as { elements: { src?: string }[] };
      expect(design.elements[0].src).toMatch(/^data:image\/png;base64,/);

      // The student's certificate carries the signature's picture.
      const room = await classroom();
      await admin.post(`/v1/admin/certificates/${designId}/issue`).send({ studentIds: [room.student.id] }).expect(201);
      const held = (await t.http().get('/v1/me/certificates').set(bearer(room.student.accessToken)).expect(200)).body as { id: string; title: string }[];
      const copy = held.find(({ title }) => title === 'شهادة موقّعة');
      const page = (await t.http().get(`/v1/me/certificates/${copy!.id}`).set(bearer(room.student.accessToken)).expect(200)).body as { elements: { type: string; src?: string }[] };
      expect(page.elements[0]).toMatchObject({ type: 'image', src: expect.stringMatching(/^data:image\/png;base64,/) });

      // A signature in use can't be deleted; once no design places it, it can.
      await admin.delete(`/v1/admin/certificates/assets/${assetId}`).expect(409);
      await admin.delete(`/v1/admin/certificates/${designId}`).expect(204);
      await admin.delete(`/v1/admin/certificates/assets/${assetId}`).expect(204);
      expect(await t.prisma.certificateAsset.count({ where: { id: assetId } })).toBe(0);
    });
  });

  describe('announcements and alerts', () => {
    const broadcast = (body: object) => admin.post('/v1/admin/broadcasts').send({ kind: 'ANNOUNCEMENT', title: 'عنوان', body: 'نص', audience: { type: 'ALL' }, ...body });
    const visibleTo = async (token: string) => (await t.http().get('/v1/me/announcements').set(bearer(token)).expect(200)).body as { id: string }[];

    it('delivers an alert to its circle only', async () => {
      const inside = await classroom();
      const outside = await classroom();
      const { recipients } = (await broadcast({ kind: 'ALERT', audience: { type: 'CIRCLE', circleId: inside.circleId } }).expect(201)).body as { recipients: number };
      expect(recipients).toBe(1);
      const list = async (token: string) => (await t.http().get('/v1/me/notifications').set(bearer(token)).expect(200)).body as { id: string; readAt: string | null }[];
      const [item] = await list(inside.student.accessToken);
      expect(item).toBeDefined();
      expect(await list(outside.student.accessToken)).toEqual([]);

      await t.http().post(`/v1/me/notifications/${item.id}/read`).set(bearer(outside.student.accessToken)).expect(204);
      expect((await list(inside.student.accessToken))[0].readAt).toBeNull();
      await t.http().post(`/v1/me/notifications/${item.id}/read`).set(bearer(inside.student.accessToken)).expect(204);
      expect((await list(inside.student.accessToken))[0].readAt).not.toBeNull();
    });

    it('reaches a student who tried to turn that notification off, since notifications can no longer be turned off', async () => {
      const room = await classroom();
      await t.http().patch('/v1/me').set(bearer(room.student.accessToken)).send({ preferences: { notifications: { general: false } } }).expect(200);
      const { recipients } = (await broadcast({ kind: 'ALERT', audience: { type: 'CIRCLE', circleId: room.circleId } }).expect(201)).body as { recipients: number };
      expect(recipients).toBe(1);
      const me = (await t.http().get('/v1/me').set(bearer(room.student.accessToken)).expect(200)).body as { preferences: { notifications: { general: boolean } } };
      expect(me.preferences.notifications.general).toBe(true);
    });

    it('shows an announcement through its period, to its audience', async () => {
      const room = await classroom();
      const other = await classroom();
      const tracks = (await admin.get('/v1/admin/tracks').expect(200)).body as { id: string; code: string }[];
      const steady = tracks.find(({ code }) => code === 'steady')!;
      const advanced = tracks.find(({ code }) => code === 'advanced')!;
      const hour = 3_600_000;

      const circle = (await broadcast({ audience: { type: 'CIRCLE', circleId: room.circleId } }).expect(201)).body as { id: string };
      const track = (await broadcast({ audience: { type: 'TRACK', trackId: steady.id } }).expect(201)).body as { id: string };
      const otherTrack = (await broadcast({ audience: { type: 'TRACK', trackId: advanced.id } }).expect(201)).body as { id: string };
      const later = (await broadcast({ startsAt: new Date(Date.now() + hour).toISOString() }).expect(201)).body as { id: string };
      const past = (await broadcast({ startsAt: new Date(Date.now() - 2 * hour).toISOString(), endsAt: new Date(Date.now() - hour).toISOString() }).expect(201)).body as { id: string };

      const mine = (await visibleTo(room.student.accessToken)).map(({ id }) => id);
      expect(mine).toContain(circle.id);
      expect(mine).toContain(track.id);
      expect(mine).not.toContain(otherTrack.id);
      expect(mine).not.toContain(later.id);
      expect(mine).not.toContain(past.id);
      expect((await visibleTo(other.student.accessToken)).map(({ id }) => id)).not.toContain(circle.id);

      const { items } = (await admin.get('/v1/admin/broadcasts').expect(200)).body as { items: { id: string; status: string }[] };
      const statusOf = (id: string) => items.find((item) => item.id === id)?.status;
      expect(statusOf(circle.id)).toBe('visible');
      expect(statusOf(later.id)).toBe('scheduled');
      expect(statusOf(past.id)).toBe('ended');
    });

    it('can be ended or deleted', async () => {
      const student = await newStudent();
      const { id } = (await broadcast({}).expect(201)).body as { id: string };
      expect((await visibleTo(student.accessToken)).map((item) => item.id)).toContain(id);
      await admin.post(`/v1/admin/broadcasts/${id}/end`).expect(204);
      await admin.post(`/v1/admin/broadcasts/${id}/end`).expect(404);
      expect((await visibleTo(student.accessToken)).map((item) => item.id)).not.toContain(id);
      await admin.delete(`/v1/admin/broadcasts/${id}`).expect(204);
      await admin.delete(`/v1/admin/broadcasts/${id}`).expect(404);
    });

    it('rejects a backward period, and a period on an alert', async () => {
      const now = Date.now();
      await broadcast({ startsAt: new Date(now + 2000).toISOString(), endsAt: new Date(now).toISOString() }).expect(400);
      await broadcast({ kind: 'ALERT', startsAt: new Date(now).toISOString() }).expect(400);
    });

    it('shows a supervisor what the administration sent', async () => {
      const { id } = (await broadcast({ title: 'من الإدارة' }).expect(201)).body as { id: string };
      const items = (await supervisorA.get('/v1/supervisor/announcements/incoming').expect(200)).body as { id: string; status: string }[];
      expect(items.find((item) => item.id === id)?.status).toBe('visible');
    });
  });

  describe('supervisor follow-up', () => {
    it('sends one reminder a day, and only to her teachers\' students', async () => {
      const room = await classroom();
      expect((await supervisorA.post(`/v1/supervisor/students/${room.student.id}/remind`).expect(200)).body).toEqual({ sent: true });
      expect((await supervisorA.post(`/v1/supervisor/students/${room.student.id}/remind`).expect(200)).body).toEqual({ sent: false });
      await supervisorB.post(`/v1/supervisor/students/${room.student.id}/remind`).expect(404);
      await supervisorB.get(`/v1/supervisor/plans?circleId=${room.circleId}`).expect(200);
    });

    it('reports stage exams, counting a student\'s latest try once', async () => {
      const room = await classroom();
      const send = (body: object) => room.teacher.client.post('/v1/teacher/stage-exams').send({ studentId: room.student.id, stage: 1, ...body });
      const exam = (score: number, surahs?: number) => send({ score, surahs }).expect(201);
      expect((await exam(5)).body).toMatchObject({ passed: false });
      // Each surah is out of 10: a pass takes the same share of any total, and nothing goes over it.
      expect((await exam(20, 5)).body).toMatchObject({ passed: false });
      expect((await send({ score: 51, surahs: 5 }).expect(400)).body).toMatchObject({ code: 'score_above_total' });
      expect((await exam(50, 5)).body).toMatchObject({ passed: true });
      const bodies = (await t.prisma.notification.findMany({ where: { userId: room.student.id, title: 'نتيجة الاختبار المرحلي' } })).map(({ body }) => body);
      expect(bodies.some((body) => body.includes('20 من 50'))).toBe(true);
      expect(bodies.some((body) => body.includes('50 من 50'))).toBe(true);
      const record = (await room.teacher.client.get(`/v1/teacher/students/${room.student.id}/record`).expect(200)).body as { stageExams: object[] };
      expect(record.stageExams[0]).toMatchObject({ score: 50, maxScore: 50 });
      // A page opened before the number of surahs was asked for: the next whole ten. 45 of 50 counts as 9 for a surah.
      expect((await exam(45)).body).toMatchObject({ passed: true });

      const report = (await supervisorA.get(`/v1/supervisor/reports/stage?circleId=${room.circleId}`).expect(200)).body as StageBody;
      expect(report.stats).toMatchObject({ tested: 1, passed: 1, passRate: 100, average: 9, needRetake: 0 });
      expect(report.byCircle[0]).toMatchObject({ circleId: room.circleId, stage: 1, tested: 1 });

      const outside = (await supervisorB.get('/v1/supervisor/reports/stage').expect(200)).body as StageBody;
      expect(outside.stats.tested).toBe(0);
    });

    it('will not take an exam for another teacher\'s student', async () => {
      const room = await classroom();
      const other = await classroom();
      await other.teacher.client.post('/v1/teacher/stage-exams').send({ studentId: room.student.id, stage: 1, score: 9 }).expect(404);
    });

    it('records attendance alone, which counts as attendance and not as a recitation', async () => {
      const room = await classroom();
      const other = await classroom();
      await other.teacher.client.post('/v1/teacher/attendance').send({ studentId: room.student.id, attendance: 'PRESENT' }).expect(404);
      await room.teacher.client.post('/v1/teacher/attendance').send({ studentId: room.student.id, attendance: 'PRESENT' }).expect(201);
      await room.teacher.client.post('/v1/teacher/attendance').send({ studentId: room.student.id, attendance: 'SOMETIMES' }).expect(400);

      const { rows } = (await room.teacher.client.get('/v1/teacher/reports').expect(200)).body as { rows: { attendanceRate: number; recitations: number }[] };
      expect(rows[0]).toMatchObject({ attendanceRate: 100, recitations: 0 });
      const list = (await room.teacher.client.get('/v1/teacher/recitations').expect(200)).body as { total: number };
      expect(list.total).toBe(0);
    });

    it('shows gate decisions and notes in the teacher\'s activity', async () => {
      const room = await classroom();
      await onShortPlan(room.student.id, [113, 114], 'TEACHER');
      await complete(room.student.accessToken).expect(204);
      const [gate] = (await room.teacher.client.get('/v1/teacher/gates').expect(200)).body as { id: string }[];
      await room.teacher.client.post(`/v1/teacher/gates/${gate.id}/approve`).send({ score: 9 }).expect(204);
      await room.teacher.client.post('/v1/teacher/recitations').send({ studentId: room.student.id, surah: 18, fromAyah: 1, toAyah: 2, ...MASTERED, note: 'انتبهي' }).expect(201);

      const activity = (await supervisorA.get(`/v1/supervisor/teachers/${room.teacher.id}/activity`).expect(200)).body as { kind: string }[];
      expect(activity.map(({ kind }) => kind)).toEqual(expect.arrayContaining(['gate', 'note']));
    });

    it('charts pages memorized and pages heard', async () => {
      const room = await classroom();
      await complete(room.student.accessToken).expect(204);
      await room.teacher.client.post('/v1/teacher/recitations').send({ studentId: room.student.id, surah: 18, fromAyah: 1, toAyah: 10, ...MASTERED }).expect(201);
      const [row] = (await room.teacher.client.get('/v1/teacher/reports/weekly-pages').expect(200)).body as { memorized: number[]; reviewed: number[] }[];
      expect(row.memorized.at(-1)).toBeGreaterThan(0);
      expect(row.reviewed.at(-1)).toBeGreaterThan(0);
    });

    it('limits the stage report to a period', async () => {
      const room = await classroom();
      await room.teacher.client.post('/v1/teacher/stage-exams').send({ studentId: room.student.id, stage: 1, score: 9 }).expect(201);
      await t.prisma.stageExam.updateMany({ where: { studentId: room.student.id }, data: { createdAt: dateOnly(-40) } });
      const recent = (await supervisorA.get(`/v1/supervisor/reports/stage?circleId=${room.circleId}&days=30`).expect(200)).body as StageBody;
      expect(recent.stats.tested).toBe(0);
      const all = (await supervisorA.get(`/v1/supervisor/reports/stage?circleId=${room.circleId}`).expect(200)).body as StageBody;
      expect(all.stats.tested).toBe(1);
    });

    it('reports gates and activity', async () => {
      const room = await classroom();
      await room.teacher.client.post('/v1/teacher/recitations').send({ studentId: room.student.id, surah: 18, fromAyah: 1, toAyah: 5, ...MASTERED }).expect(201);
      const activity = (await supervisorA.get('/v1/supervisor/reports/activity').expect(200)).body as { circleId: string; recitations: number; attendanceRate: number }[];
      expect(activity.find(({ circleId }) => circleId === room.circleId)).toMatchObject({ recitations: 1, attendanceRate: 100 });
      const gates = (await supervisorA.get(`/v1/supervisor/reports/gates?circleId=${room.circleId}`).expect(200)).body as { pending: number }[];
      expect(gates[0].pending).toBe(0);
    });

    it('shows commitment on the home page', async () => {
      const room = await classroom();
      await t.prisma.studentPlan.update({ where: { studentId: room.student.id }, data: { startOn: dateOnly(-7) } });
      const { circles } = (await supervisorA.get('/v1/supervisor/home').expect(200)).body as { circles: { id: string; commitment: number | null }[] };
      expect(circles.find(({ id }) => id === room.circleId)?.commitment).toBe(0);
    });
  });

  describe('tasks from the student\'s side', () => {
    it('counts a completion once, and only for the student\'s own circle', async () => {
      const room = await classroom();
      const other = await classroom();
      const { id } = (await room.teacher.client.post('/v1/teacher/tasks').send({ title: 'يوميًا', recurrence: 'DAILY' }).expect(201)).body as { id: string };
      const send = (token: string) => t.http().post(`/v1/me/tasks/${id}/complete`).set(bearer(token));

      await send(other.student.accessToken).expect(404);
      await send(room.student.accessToken).expect(204);
      await send(room.student.accessToken).expect(204);

      const tasks = (await room.teacher.client.get('/v1/teacher/tasks').expect(200)).body as { completed: number; total: number; status: string }[];
      expect(tasks[0]).toMatchObject({ completed: 1, total: 1, status: 'done' });

      const circle = (await t.http().get('/v1/me/circle').set(bearer(room.student.accessToken)).expect(200)).body as { tasks: { done: boolean }[] };
      expect(circle.tasks[0].done).toBe(true);
    });

    it('hides a task meant for one student from the others', async () => {
      const room = await classroom();
      const classmate = await newStudent();
      await supervisorA.post(`/v1/supervisor/circles/${room.circleId}/students`).send({ studentId: classmate.id }).expect(204);
      const { id } = (await room.teacher.client.post('/v1/teacher/tasks').send({ title: 'خاصة', studentId: room.student.id, recurrence: 'DAILY' }).expect(201)).body as { id: string };
      await t.http().post(`/v1/me/tasks/${id}/complete`).set(bearer(classmate.accessToken)).expect(404);
      const circle = (await t.http().get('/v1/me/circle').set(bearer(classmate.accessToken)).expect(200)).body as { tasks: object[] };
      expect(circle.tasks).toEqual([]);
    });
  });

  describe('accounts and students', () => {
    it('shows full phone numbers in lists, and filters', async () => {
      const student = await newStudent();
      const { items } = (await admin.get('/v1/admin/students?status=awaitingAssignment&limit=100').expect(200)).body as { items: { id: string; phone: string; status: string }[] };
      const row = items.find(({ id }) => id === student.id);
      expect(row?.status).toBe('awaitingAssignment');
      expect(row?.phone).toBe(student.phone);
    });

    it('adds a student, who then signs in with that number', async () => {
      const phone = newPhone();
      const tracks = (await admin.get('/v1/admin/tracks').expect(200)).body as { id: string; code: string }[];
      const trackId = tracks.find(({ code }) => code === 'steady')!.id;
      await admin.post('/v1/admin/students').send({ fullName: 'طالبة مضافة', phone, country: 'مصر', trackId, section: 'WOMEN' }).expect(201);
      await admin.post('/v1/admin/students').send({ fullName: 'نسخة', phone, country: 'مصر', trackId, section: 'WOMEN' }).expect(409);

      await t.http().post('/v1/auth/otp/request').send({ phone, purpose: 'login' }).expect(202);
      const { body } = await t.http().post('/v1/auth/otp/verify').send({ phone, code: t.codeFor(phone) }).expect(200);
      expect((body as { accessToken: string }).accessToken).toBeTruthy();
    });

    it('lets staff sign in by phone, with no email', async () => {
      const phone = newPhone();
      const { body } = await admin.post('/v1/admin/staff').send({ fullName: 'معلمة بالجوال', phone, role: 'TEACHER' }).expect(201);
      await agent().post('/v1/staff/auth/password/set').send({ token: (body as { setupToken: string }).setupToken, password: PASSWORD }).expect(204);
      await agent().post('/v1/staff/auth/login').send({ identifier: phone, password: PASSWORD }).expect(200);
      await admin.post('/v1/admin/staff').send({ fullName: 'لا شيء', role: 'TEACHER' }).expect(400);
    });

    it('creates a circle with no teacher, for one new teacher to take', async () => {
      const { id } = (await admin.post('/v1/admin/circles').send({ name: `حلقة ${randomId().slice(0, 5)}`, trackId: await trackIdOf(t) }).expect(201)).body as { id: string };
      type CircleRow = { id: string; teacher: object | null; supervisor: { id: string; name: string } | null };
      const list = (await admin.get('/v1/admin/circles').expect(200)).body as CircleRow[];
      expect(list.find((circle) => circle.id === id)).toMatchObject({ teacher: null, supervisor: null });
      // With no teacher it has no supervisor either.
      const ownCircles = async () => ((await supervisorA.get('/v1/supervisor/circles').expect(200)).body as { id: string }[]).map((circle) => circle.id);
      expect(await ownCircles()).not.toContain(id);

      await admin.post('/v1/admin/staff').send({ fullName: 'أ', email: uniqueEmail(), role: 'TEACHER', supervisorId: supervisorAId, circleId: id }).expect(201);
      expect((await admin.post('/v1/admin/staff').send({ fullName: 'ب', email: uniqueEmail(), role: 'TEACHER', circleId: id }).expect(409)).body).toMatchObject({ code: 'circle_not_free' });
      await admin.post('/v1/admin/staff').send({ fullName: 'ج', email: uniqueEmail(), role: 'SUPERVISOR', circleId: id }).expect(400);
      // The circle now reaches her teacher's supervisor.
      const after = (await admin.get('/v1/admin/circles').expect(200)).body as CircleRow[];
      expect(after.find((circle) => circle.id === id)?.supervisor?.id).toBe(supervisorAId);
      expect(await ownCircles()).toContain(id);
    });

    it('assigns a new teacher only to an active supervisor of her own section', async () => {
      const create = (body: object) => admin.post('/v1/admin/staff').send({ fullName: 'أ', email: uniqueEmail(), ...body });
      const teacher = await newStaff('TEACHER');
      expect((await create({ role: 'TEACHER', supervisorId: teacher.id }).expect(400)).body).toMatchObject({ code: 'unknown_supervisor' });
      expect((await create({ role: 'TEACHER', section: 'MEN', supervisorId: supervisorAId }).expect(409)).body).toMatchObject({ code: 'section_mismatch' });
      await create({ role: 'SUPERVISOR', supervisorId: supervisorAId }).expect(400);
      const { body } = await create({ role: 'TEACHER', supervisorId: supervisorAId }).expect(201);
      expect((body as { staff: { supervisor: { id: string } | null } }).staff.supervisor?.id).toBe(supervisorAId);
    });

    it('gives the overview real totals', async () => {
      const { stats, byCountry, byTrack } = (await admin.get('/v1/admin/overview').expect(200)).body as OverviewBody;
      const students = await t.prisma.user.count({ where: { role: 'STUDENT' } });
      expect(stats.students).toBe(students);
      expect(byCountry.reduce((sum, row) => sum + row.students, 0)).toBe(students);
      expect(byTrack.length).toBeGreaterThanOrEqual(4);
      const report = (await admin.get('/v1/admin/reports/program').expect(200)).body as { supervisors: { id: string | null }[] };
      expect(report.supervisors.map(({ id }) => id)).toContain(supervisorAId);
    });

    it('fills every section of the program report', async () => {
      const room = await classroom();
      await room.teacher.client.post('/v1/teacher/attendance').send({ studentId: room.student.id, attendance: 'PRESENT' }).expect(201);
      const report = (await admin.get('/v1/admin/reports/program?days=30').expect(200)).body as ProgramReportBody;
      expect(report.months).toHaveLength(6);
      expect(report.totals.attendanceRate).not.toBeNull();
      expect(report.attendance.present).toBeGreaterThanOrEqual(1);
      expect(report.teachers.map(({ id }) => id)).toContain(room.teacher.id);
      const circle = report.circles.find(({ id }) => id === room.circleId);
      expect(circle).toMatchObject({ students: 1, attendanceRate: 100 });
      expect(report.activity.newStudents).toBeGreaterThanOrEqual(1);
    });
  });
});

interface ProgramBody {
  summary: { status: string; nextLabel: string | null; completedUnits: number; passedSurahs: number; commitment: number | null };
  week: { days: object[] } | null;
  gate: object | null;
}
interface GateBody {
  id: string;
  surah: number;
  tafsir: { required: boolean };
  wrap: { required: boolean };
  exam: { required: boolean; due: boolean };
}
interface PlansBody {
  stats: object;
  behind: { studentId: string }[];
  circles: { commitment: number | null }[];
}
interface StageBody {
  stats: { tested: number };
  byCircle: object[];
}
interface ProgramReportBody {
  totals: { attendanceRate: number | null };
  months: object[];
  attendance: { present: number };
  teachers: { id: string }[];
  circles: { id: string; students: number; attendanceRate: number | null }[];
  activity: { newStudents: number };
}
interface OverviewBody {
  stats: { students: number };
  byCountry: { students: number }[];
  byTrack: object[];
}
