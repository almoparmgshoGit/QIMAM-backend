import argon2 from 'argon2';
import request from 'supertest';
import { randomId } from '../src/common/ids.js';
import { hijriDay } from '../src/common/hijri.js';
import { programDate } from '../src/common/program-day.js';
import { currentPause, pausesFor } from '../src/program/plan-pause.js';
import { PlanService } from '../src/program/plan.service.js';
import { createTestApp, keepStaffSignedIn, register, type TestApp, trackIdOf } from './helpers.js';

const ORIGIN = 'http://localhost:3000';
const PASSWORD = 'Sturdy-Pass-9271-xyz';
type Agent = ReturnType<typeof request.agent>;

const uniqueEmail = () => `${randomId().replace(/[^A-Za-z0-9]/g, 'x').toLowerCase()}@qimam.test`;

/** The fixes measured against the functional map: attendance once a day, the wird count, corrections, track changes, skip and rewind. */
describe('teacher and supervisor against the functional map', () => {
  let t: TestApp;
  let admin: Agent;
  /** The supervisor every teacher here is assigned to. */
  let supervisorId: string | undefined;
  let supervisor: Agent;
  const agent = (): Agent => request.agent(t.app.getHttpServer()).set('Origin', ORIGIN);
  const bearer = (token: string) => ({ Authorization: `Bearer ${token}` });

  async function enroll(email: string): Promise<Agent> {
    const client = agent();
    await client.post('/v1/staff/auth/login').send({ identifier: email, password: PASSWORD }).expect(200);
    return client;
  }

  async function newStaff(role: 'TEACHER' | 'SUPERVISOR') {
    const email = uniqueEmail();
    const { body } = await admin.post('/v1/admin/staff').send({ fullName: `${role} اختبار`, email, role, supervisorId: role === 'TEACHER' ? supervisorId : undefined }).expect(201);
    const created = body as { staff: { id: string }; setupToken: string };
    await agent().post('/v1/staff/auth/password/set').send({ token: created.setupToken, password: PASSWORD }).expect(204);
    if (role === 'SUPERVISOR') return { id: created.staff.id, client: await enroll(email) };
    const client = agent();
    await client.post('/v1/staff/auth/login').send({ identifier: email, password: PASSWORD }).expect(200);
    return { id: created.staff.id, client };
  }

  async function newStudent() {
    const reg = await register(t);
    const { id } = (await t.http().get('/v1/me').set(bearer(reg.accessToken)).expect(200)).body as { id: string };
    return { ...reg, id };
  }

  async function classroom() {
    const teacher = await newStaff('TEACHER');
    const { id: circleId } = (
      await supervisor
        .post('/v1/supervisor/circles')
        .send({ name: `حلقة ${randomId().slice(0, 6)}`, teacherId: teacher.id, trackId: await trackIdOf(t) })
        .expect(201)
    ).body as { id: string };
    const student = await newStudent();
    await supervisor.post(`/v1/supervisor/circles/${circleId}/students`).send({ studentId: student.id }).expect(204);
    return { teacher, circleId, student };
  }

  const recite = (room: Awaited<ReturnType<typeof classroom>>, attendance = 'PRESENT') =>
    room.teacher.client
      .post('/v1/teacher/recitations')
      .send({ studentId: room.student.id, surah: 67, fromAyah: 1, toAyah: 10, score: attendance === 'ABSENT' ? null : 8, segmentStatus: null, attendance })
      .expect(201);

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
    const created = await newStaff('SUPERVISOR');
    supervisor = created.client;
    supervisorId = created.id;
  }, 180_000);
  afterAll(async () => {
    await t.app.close();
  });
  keepStaffSignedIn(() => [admin, supervisor]);

  it('counts a day once, whether attendance came from a recitation, the sheet, or both', async () => {
    const room = await classroom();
    await recite(room);
    await room.teacher.client.post('/v1/teacher/attendance/sheet').send({ entries: [{ studentId: room.student.id, attendance: 'PRESENT' }] }).expect(200);
    await recite(room);

    expect(await t.prisma.evaluation.count({ where: { studentId: room.student.id, attendanceOn: { not: null } } })).toBe(1);
    const profile = (await room.teacher.client.get(`/v1/teacher/students/${room.student.id}`).expect(200)).body as {
      attendance: { present: number; absent: number };
    };
    expect(profile.attendance).toMatchObject({ present: 1, absent: 0 });

    // A later record of the same day is the day's attendance.
    await recite(room, 'ABSENT');
    const after = (await room.teacher.client.get(`/v1/teacher/students/${room.student.id}`).expect(200)).body as {
      attendance: { present: number; absent: number };
    };
    expect(after.attendance).toMatchObject({ present: 0, absent: 1 });
  });

  it('counts on the home page the students who did their own wird today, not the recitations the teacher heard', async () => {
    const room = await classroom();
    await recite(room);
    const home = async () =>
      ((await room.teacher.client.get('/v1/teacher/home').expect(200)).body as { stats: { recordedToday: number } }).stats.recordedToday;
    expect(await home()).toBe(0);

    const plan = await t.prisma.studentPlan.findUniqueOrThrow({ where: { studentId: room.student.id }, select: { id: true } });
    await t.prisma.wirdLog.create({ data: { planId: plan.id, unitIndex: 0, source: 'STUDENT', doneOn: programDate() } });
    await t.prisma.studentPlan.update({ where: { id: plan.id }, data: { completedUnits: 1 } });
    expect(await home()).toBe(1);
  });

  it('lets a teacher correct or remove her own recitation only, keeping the day\'s attendance', async () => {
    const room = await classroom();
    const { id } = (await recite(room)).body as { id: string };
    const other = await classroom();

    const corrected = (await room.teacher.client.patch(`/v1/teacher/recitations/${id}`).send({ score: 9.5, note: 'أحسنتِ' }).expect(200))
      .body as { score: number; note: string };
    expect(corrected).toMatchObject({ score: 9.5, note: 'أحسنتِ' });
    await other.teacher.client.patch(`/v1/teacher/recitations/${id}`).send({ score: 1 }).expect(404);
    await other.teacher.client.delete(`/v1/teacher/recitations/${id}`).expect(404);

    await room.teacher.client.delete(`/v1/teacher/recitations/${id}`).expect(204);
    expect(await t.prisma.evaluation.count({ where: { studentId: room.student.id, surah: { not: null } } })).toBe(0);
    expect(await t.prisma.evaluation.count({ where: { studentId: room.student.id, attendanceOn: { not: null } } })).toBe(1);
  });

  it('takes a track change from the student to the teacher, out of the circle, and to the supervisor to place', async () => {
    const room = await classroom();
    const student = bearer(room.student.accessToken);
    const ask = (trackCode: string) => t.http().post('/v1/me/track-change').set(student).send({ trackCode, reason: 'أحتاج وقتًا أطول' });

    await ask('steady').expect(409);
    expect((await ask('advanced').expect(201)).body).toMatchObject({ status: 'PENDING' });
    await ask('stabilization').expect(409);

    const pending = (await room.teacher.client.get('/v1/teacher/track-changes').expect(200)).body as { id: string }[];
    expect(pending).toHaveLength(1);
    const overseen = (await supervisor.get('/v1/supervisor/track-changes').expect(200)).body as { id: string; status: string }[];
    expect(overseen.find(({ id }) => id === pending[0].id)?.status).toBe('PENDING');

    await room.teacher.client.post(`/v1/teacher/track-changes/${pending[0].id}/approve`).expect(204);
    const user = await t.prisma.user.findUniqueOrThrow({ where: { id: room.student.id }, select: { trackTemplateId: true, trackId: true } });
    expect(user).toEqual({ trackTemplateId: await trackIdOf(t, 'advanced'), trackId: 'ADVANCED' });
    expect(await t.prisma.circleMembership.count({ where: { studentId: room.student.id, leftAt: null } })).toBe(0);
    expect(await t.prisma.studentPlan.count({ where: { studentId: room.student.id } })).toBe(0);

    const placed = (await supervisor.get('/v1/supervisor/track-changes').expect(200)).body as { id: string; awaitingPlacement: boolean }[];
    expect(placed.find(({ id }) => id === pending[0].id)?.awaitingPlacement).toBe(true);
    expect((await t.http().get('/v1/me/track-change').set(student).expect(200)).body).toMatchObject({ status: 'APPROVED' });

    // Without a circle the student changes it herself.
    expect((await ask('steady').expect(201)).body).toEqual({ status: 'APPLIED' });
  });

  it('lets the teacher pass the current surah, or send the student back to an earlier one', async () => {
    const room = await classroom();
    const actions = async () =>
      (await room.teacher.client.get(`/v1/teacher/students/${room.student.id}/plan-actions`).expect(200)).body as {
        currentSurah: { surah: number } | null;
        rewindable: { surah: number }[];
      };
    const before = await actions();
    expect(before.rewindable).toEqual([]);
    const first = before.currentSurah!.surah;

    await room.teacher.client.post(`/v1/teacher/students/${room.student.id}/skip-surah`).expect(204);
    const after = await actions();
    expect(after.currentSurah?.surah).not.toBe(first);
    expect(after.rewindable.map(({ surah }) => surah)).toContain(first);

    await room.teacher.client.post(`/v1/teacher/students/${room.student.id}/rewind`).send({ surah: after.currentSurah!.surah }).expect(409);
    await room.teacher.client.post(`/v1/teacher/students/${room.student.id}/rewind`).send({ surah: first }).expect(204);
    const plan = await t.prisma.studentPlan.findUniqueOrThrow({ where: { studentId: room.student.id }, include: { logs: true } });
    expect(plan.completedUnits).toBe(0);
    expect(plan.logs).toHaveLength(0);
    expect(await t.prisma.surahGate.count({ where: { studentId: room.student.id, surah: first } })).toBe(0);
  });

  it('lets the administration set where a student who memorized before the app is, and the plan goes on from there', async () => {
    const room = await classroom();
    const url = `/v1/admin/students/${room.student.id}/plan-position`;
    type Options = { plan: { surahs: { surah: number; fromAyah: number; toAyah: number }[]; current: { surah: number; ayah: number } } };
    const { plan } = (await admin.get(url).expect(200)).body as Options;
    expect(plan.current).toEqual({ surah: plan.surahs[0].surah, ayah: plan.surahs[0].fromAyah });

    // The third surah of the plan, in its middle: the plan begins at the portion that holds the ayah.
    const target = plan.surahs[2];
    const ayah = Math.ceil((target.fromAyah + target.toAyah) / 2);
    await admin.post(url).send({ surah: target.surah, ayah: 999 }).expect(400);
    await admin.post(url).send({ surah: 115, ayah }).expect(400);
    const set = (await admin.post(url).send({ surah: target.surah, ayah }).expect(201)).body as { surah: number; ayah: number };
    expect(set.surah).toBe(target.surah);
    expect(set.ayah).toBeLessThanOrEqual(ayah);

    const after = ((await admin.get(url).expect(200)).body as Options).plan;
    expect(after.current).toEqual(set);
    const saved = await t.prisma.studentPlan.findUniqueOrThrow({ where: { studentId: room.student.id } });
    expect(saved.baseUnits).toBe(saved.completedUnits);
    expect(saved.completedUnits).toBeGreaterThan(0);
    // Nothing before it opens a gate, and the student isn't counted late for it.
    expect(await t.prisma.surahGate.count({ where: { studentId: room.student.id } })).toBe(0);
    const file = (await room.teacher.client.get(`/v1/teacher/students/${room.student.id}`).expect(200)).body as { status: string };
    expect(file.status).not.toBe('late');

    // The teacher can still send them back to a surah before the set point.
    await room.teacher.client.post(`/v1/teacher/students/${room.student.id}/rewind`).send({ surah: plan.surahs[0].surah }).expect(204);
    const rewound = await t.prisma.studentPlan.findUniqueOrThrow({ where: { studentId: room.student.id } });
    expect(rewound).toMatchObject({ completedUnits: 0, baseUnits: 0 });
  });

  it("keeps a student's attendance apart from where she is in her plan", async () => {
    const room = await classroom();
    const today = programDate().getTime();
    const daysAgo = (days: number) => new Date(today - days * 24 * 60 * 60 * 1000);
    const mark = (days: number, attendance: 'PRESENT' | 'ABSENT') =>
      t.prisma.evaluation.create({ data: { studentId: room.student.id, circleId: room.circleId, title: 'حضور', attendance, attendanceOn: daysAgo(days) } });
    const list = async () =>
      ((await room.teacher.client.get('/v1/teacher/students').expect(200)).body as { items: { status: string; attendanceStatus: string; behindUnits: number }[] }).items[0];

    expect(await list()).toMatchObject({ attendanceStatus: 'no_record' });
    // Absent all week with nothing owed: on her plan, but not regular in attendance.
    for (const days of [1, 2, 3]) await mark(days, 'ABSENT');
    expect(await list()).toMatchObject({ status: 'regular', behindUnits: 0, attendanceStatus: 'repeated' });

    // Attending daily while owing portions: regular in attendance, and behind on her plan. Absences over a week old are past.
    await t.prisma.evaluation.deleteMany({ where: { studentId: room.student.id } });
    for (const days of [7, 8, 9]) await mark(days, 'ABSENT');
    for (const days of [1, 2, 3]) await mark(days, 'PRESENT');
    await t.prisma.studentPlan.update({ where: { studentId: room.student.id }, data: { startOn: daysAgo(14) } });
    const behind = await list();
    expect(behind).toMatchObject({ status: 'late', attendanceStatus: 'regular' });
    expect(behind.behindUnits).toBeGreaterThan(0);
    const file = (await room.teacher.client.get(`/v1/teacher/students/${room.student.id}`).expect(200)).body as object;
    expect(file).toMatchObject({ status: 'late', attendanceStatus: 'regular', behindUnits: behind.behindUnits });
  });

  it('lets the teacher change the wird of a student of hers, for today or from tomorrow', async () => {
    const room = await classroom();
    const url = `/v1/teacher/students/${room.student.id}/plan-position`;
    type Portion = { surah: number; fromAyah: number; toAyah: number };
    type Options = { plan: { allowed: boolean; surahs: Portion[]; current: { surah: number; ayah: number } } };
    const options = async () => ((await room.teacher.client.get(url).expect(200)).body as Options).plan;
    const saved = () => t.prisma.studentPlan.findUniqueOrThrow({ where: { studentId: room.student.id } });

    const before = await options();
    expect(before.allowed).toBe(true);
    const target = before.surahs[2];
    const range = { surah: target.surah, fromAyah: target.fromAyah, toAyah: target.toAyah };

    // Only the teacher of the student's circle may, and only within the track.
    const other = await classroom();
    await other.teacher.client.get(url).expect(404);
    await other.teacher.client.get(`${url}/preview?surah=${range.surah}&toAyah=${range.toAyah}`).expect(404);
    await other.teacher.client.post(url).send(range).expect(404);
    await room.teacher.client.post(url).send({ ...range, fromAyah: range.toAyah, toAyah: range.fromAyah }).expect(400);
    await room.teacher.client.post(url).send({ ...range, toAyah: 286 }).expect(400);
    expect((await options()).current).toEqual(before.current);

    const preview = (await room.teacher.client.get(`${url}/preview?surah=${range.surah}&toAyah=${range.toAyah}`).expect(200)).body as Portion;
    const set = (await room.teacher.client.post(url).send({ ...range, startsOn: 'today' }).expect(201)).body as Portion;
    expect(set).toEqual(preview);
    expect(set.surah).toBe(before.surahs[3].surah);
    expect((await options()).current).toEqual({ surah: set.surah, ayah: set.fromAyah });
    const today = await saved();
    expect(today.startOn).toEqual(programDate());
    // It isn't recorded as the student's own choice.
    expect(today.selfPositionedAt).toBeNull();

    await room.teacher.client.post(url).send({ ...range, startsOn: 'tomorrow' }).expect(201);
    expect((await saved()).startOn).toEqual(new Date(programDate().getTime() + 86_400_000));

    const log = await t.prisma.auditLog.findMany({ where: { action: 'plan.teacher_position', targetId: room.student.id } });
    expect(log.map(({ actorId }) => actorId)).toEqual([room.teacher.id, room.teacher.id]);
    expect(await t.prisma.notification.count({ where: { userId: room.student.id, title: { contains: 'وردك' } } })).toBe(2);

    // A finished track has its certificate, so it is left to the administration.
    await t.prisma.studentPlan.update({ where: { studentId: room.student.id }, data: { status: 'COMPLETED' } });
    await room.teacher.client.post(url).send(range).expect(409);
  });

  it('sets the wird to the very portion chosen, or to the consolidation of a surah before the next one opens', async () => {
    const room = await classroom();
    const url = `/v1/teacher/students/${room.student.id}/plan-position`;
    type Surah = { surah: number; portions: { fromAyah: number; toAyah: number }[] };
    const { templateId } = await t.prisma.studentPlan.findUniqueOrThrow({ where: { studentId: room.student.id }, select: { templateId: true } });
    const track = await t.prisma.trackTemplate.findUniqueOrThrow({ where: { id: templateId }, select: { consolidationDays: true, consolidationEnd: true, wirdDays: true } });
    // Every day is a wird day, so the test doesn't depend on the day it runs.
    await t.prisma.trackTemplate.update({ where: { id: templateId }, data: { consolidationDays: 1, consolidationEnd: 'DAY', wirdDays: [0, 1, 2, 3, 4, 5, 6] } });
    const { plan } = (await room.teacher.client.get(url).expect(200)).body as { plan: { consolidation: boolean; surahs: Surah[] } };
    expect(plan.consolidation).toBe(true);
    const [, second, third] = plan.surahs;
    const start = third.portions[0];
    const app = async () =>
      ((await t.http().get('/v1/me/dashboard').set(bearer(room.student.accessToken)).expect(200)).body as { plan: { next: object; consolidation: object | null } }).plan;

    const memorize = { kind: 'MEMORIZE', surah: third.surah, fromAyah: start.fromAyah, startsOn: 'today' };
    expect((await room.teacher.client.post(`${url}/wird`).send(memorize).expect(201)).body).toMatchObject({ surah: third.surah, ...start });
    expect(await app()).toMatchObject({ next: { surah: third.surah, ...start }, consolidation: null });

    // The surah before it is consolidated today, and nothing new opens until it is over.
    await room.teacher.client.post(`${url}/wird`).send({ kind: 'CONSOLIDATION', surah: second.surah, startsOn: 'today' }).expect(201);
    expect((await app()).consolidation).toMatchObject({ today: true });
    await t.http().post('/v1/me/wird/complete').set(bearer(room.student.accessToken)).expect(409);
    // The day after, the next surah is open.
    await t.prisma.studentPlan.update({ where: { studentId: room.student.id }, data: { startOn: new Date(programDate().getTime() - 86_400_000) } });
    expect(await app()).toMatchObject({ next: { surah: third.surah, ...start }, consolidation: null });

    // She finished the surah herself yesterday, so today consolidates it, until the next wird is chosen for today.
    const { id: planId, completedUnits } = await t.prisma.studentPlan.findUniqueOrThrow({ where: { studentId: room.student.id }, select: { id: true, completedUnits: true } });
    await t.prisma.studentPlan.update({ where: { id: planId }, data: { baseUnits: 0, baseConsolidation: false } });
    await t.prisma.wirdLog.create({ data: { planId, unitIndex: completedUnits - 1, source: 'STUDENT', doneOn: new Date(programDate().getTime() - 86_400_000) } });
    expect((await app()).consolidation).toMatchObject({ today: true });
    await t.http().post('/v1/me/plan-position/wird').set(bearer(room.student.accessToken)).send(memorize).expect(200);
    expect(await app()).toMatchObject({ next: { surah: third.surah, ...start }, consolidation: null });

    // The student may choose the same way. Only a portion of the track, and only a surah with another after it.
    const own = (body: object) => t.http().post('/v1/me/plan-position/wird').set(bearer(room.student.accessToken)).send(body);
    await own({ kind: 'CONSOLIDATION', surah: second.surah, startsOn: 'tomorrow' }).expect(200);
    await own({ ...memorize, fromAyah: start.fromAyah + 1 }).expect(400);
    await own({ kind: 'CONSOLIDATION', surah: plan.surahs.at(-1)!.surah, startsOn: 'today' }).expect(409);
    const other = await classroom();
    await other.teacher.client.post(`${url}/wird`).send(memorize).expect(404);
    // The other tests share the track.
    await t.prisma.trackTemplate.update({ where: { id: templateId }, data: track });
  });

  describe('a leave for one student', () => {
    const DAY = 86_400_000;
    const day = (offset: number) => new Date(programDate().getTime() + offset * DAY).toISOString().slice(0, 10);
    const leaveUrl = (id: string) => `/v1/teacher/students/${id}/leave`;
    const pauseOf = async (student: { accessToken: string }) =>
      ((await t.http().get('/v1/me/dashboard').set(bearer(student.accessToken)).expect(200)).body as { plan: { pause: unknown } }).plan.pause;
    const titles = async (userId: string) => (await t.prisma.notification.findMany({ where: { userId }, select: { title: true } })).map(({ title }) => title);
    const dates = (id: string) => t.prisma.planPause.findMany({ where: { studentId: id }, select: { startsOn: true, endsOn: true } });

    it('stops her plan alone at once, tells her and the supervisor, and shows on the lists', async () => {
      const room = await classroom();
      const mate = await newStudent();
      await supervisor.post(`/v1/supervisor/circles/${room.circleId}/students`).send({ studentId: mate.id }).expect(204);
      const leave = { startsOn: day(0), endsOn: day(13), reason: 'سفر' };
      await room.teacher.client.post(leaveUrl(room.student.id)).send(leave).expect(201);

      expect(await pauseOf(room.student)).toEqual(leave);
      // Neither her circle nor the rest of the program stops with her.
      expect(await pauseOf(mate)).toBeNull();
      expect(await titles(room.student.id)).toContain('إجازة: سفر');
      expect((await titles(supervisorId!)).filter((title) => title.startsWith('إجازة'))).not.toHaveLength(0);

      const file = (await room.teacher.client.get(`/v1/teacher/students/${room.student.id}`).expect(200)).body as { leave: object; programDay: string };
      expect(file).toMatchObject({ leave: { ...leave, status: 'running', byAdmin: false }, programDay: day(0) });
      const { items } = (await room.teacher.client.get('/v1/teacher/students').expect(200)).body as { items: { id: string; onLeaveUntil: string | null }[] };
      expect(new Map(items.map(({ id, onLeaveUntil }) => [id, onLeaveUntil]))).toEqual(new Map([[room.student.id, day(13)], [mate.id, null]]));
      const sheet = (await room.teacher.client.get('/v1/teacher/attendance').expect(200)).body as { circles: { students: { id: string; onLeaveUntil: string | null }[] }[] };
      expect(sheet.circles[0].students.find(({ id }) => id === room.student.id)!.onLeaveUntil).toBe(day(13));
      const listed = (await admin.get('/v1/admin/plan-pauses').expect(200)).body as { scope: string; student: { id: string } | null; status: string }[];
      expect(listed.find(({ student }) => student?.id === room.student.id)).toMatchObject({ scope: 'STUDENT', status: 'running' });
      // One at a time.
      await room.teacher.client.post(leaveUrl(room.student.id)).send({ ...leave, startsOn: day(20), endsOn: day(21) }).expect(409);
    });

    it('is two weeks at most from the teacher, never in the past, and only for her own students', async () => {
      const room = await classroom();
      const other = await classroom();
      const give = (client: Agent, startsOn: string, endsOn: string) => client.post(leaveUrl(room.student.id)).send({ startsOn, endsOn, reason: 'سفر' });
      expect((await give(room.teacher.client, day(0), day(14)).expect(400)).body).toMatchObject({ code: 'leave_too_long' });
      expect((await give(room.teacher.client, day(-1), day(3)).expect(400)).body).toMatchObject({ code: 'leave_in_past' });
      await give(room.teacher.client, day(3), day(2)).expect(400);
      await give(other.teacher.client, day(0), day(3)).expect(404);
      await other.teacher.client.delete(leaveUrl(room.student.id)).expect(404);
      expect(await dates(room.student.id)).toHaveLength(0);

      // The administration may give longer, and what it gave only it ends.
      const url = `/v1/admin/students/${room.student.id}/leave`;
      await admin.post(url).send({ startsOn: day(0), endsOn: day(62), reason: 'سفر' }).expect(400);
      await admin.post(url).send({ startsOn: day(0), endsOn: day(29), reason: 'سفر' }).expect(201);
      expect((await titles(room.teacher.id)).filter((title) => title.startsWith('إجازة'))).toHaveLength(1);
      expect((await room.teacher.client.delete(leaveUrl(room.student.id)).expect(403)).body).toMatchObject({ code: 'leave_by_admin' });
      await admin.delete(url).expect(204);
      expect(await pauseOf(room.student)).toBeNull();
    });

    it('keeps the days already taken when it ends early, from her teacher or the administration', async () => {
      const room = await classroom();
      const { client } = room.teacher;
      const leave = { startsOn: day(0), endsOn: day(9), reason: 'سفر' };
      await client.delete(leaveUrl(room.student.id)).expect(404);
      // Called off on its first day, nothing is left of it.
      await client.post(leaveUrl(room.student.id)).send(leave).expect(201);
      await client.delete(leaveUrl(room.student.id)).expect(204);
      expect(await dates(room.student.id)).toHaveLength(0);

      const taken = [{ startsOn: new Date(day(-3)), endsOn: new Date(day(-1)) }];
      const begunEarlier = async () => {
        await client.post(leaveUrl(room.student.id)).send(leave).expect(201);
        const { id } = await t.prisma.planPause.findFirstOrThrow({ where: { studentId: room.student.id, endsOn: new Date(day(9)) } });
        await t.prisma.planPause.update({ where: { id }, data: { startsOn: new Date(day(-3)) } });
        return id;
      };
      await begunEarlier();
      await client.delete(leaveUrl(room.student.id)).expect(204);
      expect(await dates(room.student.id)).toEqual(taken);
      expect(await pauseOf(room.student)).toBeNull();

      await t.prisma.planPause.deleteMany({ where: { studentId: room.student.id } });
      await admin.delete(`/v1/admin/plan-pauses/${await begunEarlier()}`).expect(204);
      expect(await dates(room.student.id)).toEqual(taken);
    });
  });

  it('brings a paused plan back at once, keeping the days it already stopped', async () => {
    const room = await classroom();
    const other = await classroom();
    const DAY = 86_400_000;
    const at = (offset: number) => new Date(programDate().getTime() + offset * DAY);
    const iso = (offset: number) => at(offset).toISOString().slice(0, 10);
    const make = async (circleIds: string[], from: number, to: number) =>
      ((await admin.post('/v1/admin/plan-pauses').send({ scope: 'CIRCLE', circleIds, startsOn: iso(from), endsOn: iso(to), reason: 'اختبار', notify: false }).expect(201)).body as { ids: string[] }).ids;
    const end = (id: string) => admin.post(`/v1/admin/plan-pauses/${id}/end`);
    const told = (userId: string) => t.prisma.notification.count({ where: { userId, dedupeKey: { startsWith: 'plan-pause-end' } } });
    const paused = async (studentId: string) => currentPause((await pausesFor(t.prisma, [studentId])).get(studentId), programDate()) !== null;

    // Two circles of one track, each with its own pause: one comes back and the other stays.
    const [mine, theirs] = await make([room.circleId, other.circleId], -3, 5);
    expect(await paused(room.student.id)).toBe(true);
    expect((await end(mine).expect(200)).body).toEqual({ notified: 1 });
    expect(await t.prisma.planPause.findUniqueOrThrow({ where: { id: mine } })).toMatchObject({ startsOn: at(-3), endsOn: at(-1) });
    expect(await paused(room.student.id)).toBe(false);
    expect(await paused(other.student.id)).toBe(true);
    expect([await told(room.student.id), await told(other.student.id)]).toEqual([1, 0]);
    expect((await end(mine).expect(409)).body).toMatchObject({ code: 'pause_not_running' });

    // Another pause still stops her, so she isn't told the plan is back.
    const [second] = await make([other.circleId], 0, 2);
    expect((await end(theirs).expect(200)).body).toEqual({ notified: 0 });
    expect(await paused(other.student.id)).toBe(true);
    // Begun today, nothing is left of it.
    expect((await end(second).expect(200)).body).toEqual({ notified: 1 });
    expect(await t.prisma.planPause.count({ where: { id: second } })).toBe(0);

    const [ahead] = await make([room.circleId], 2, 4);
    await end(ahead).expect(409);
    await end(randomId()).expect(404);
    await room.teacher.client.post(`/v1/admin/plan-pauses/${ahead}/end`).expect(403);
    await t.prisma.planPause.deleteMany({ where: { circleId: { in: [room.circleId, other.circleId] } } });
  });

  it('leaves some circles out of a pause of their track, from its start or with it under way', async () => {
    const [stopped, goesOn, later] = [await classroom(), await classroom(), await classroom()];
    const DAY = 86_400_000;
    const at = (offset: number) => new Date(programDate().getTime() + offset * DAY);
    const iso = (offset: number) => at(offset).toISOString().slice(0, 10);
    const { trackTemplateId: trackId } = await t.prisma.circle.findUniqueOrThrow({ where: { id: later.circleId }, select: { trackTemplateId: true } });
    const rangesOf = async (studentId: string) => ((await pausesFor(t.prisma, [studentId])).get(studentId) ?? []).map(({ startsOn, endsOn }) => ({ startsOn, endsOn }));
    const wirdPaused = async (student: { accessToken: string }) =>
      ((await t.http().get('/v1/me/dashboard').set(bearer(student.accessToken)).expect(200)).body as { plan: { pause: unknown } }).plan.pause !== null;
    const told = (userId: string, key: string) => t.prisma.notification.count({ where: { userId, dedupeKey: { startsWith: key } } });
    const body = { startsOn: iso(-2), endsOn: iso(4), reason: 'اختبار' };

    await admin.post('/v1/admin/plan-pauses').send({ ...body, scope: 'CIRCLE', circleIds: [stopped.circleId], exceptCircleIds: [goesOn.circleId] }).expect(400);
    await admin.post('/v1/admin/plan-pauses').send({ ...body, scope: 'TRACK', trackId, exceptCircleIds: [randomId()] }).expect(404);
    const { id } = (await admin.post('/v1/admin/plan-pauses').send({ ...body, scope: 'TRACK', trackId, exceptCircleIds: [goesOn.circleId] }).expect(201)).body as { id: string };
    try {
      const whole = { startsOn: at(-2), endsOn: at(4) };
      expect(await rangesOf(stopped.student.id)).toEqual([whole]);
      expect(await rangesOf(goesOn.student.id)).toEqual([]);
      expect([await wirdPaused(stopped.student), await wirdPaused(goesOn.student)]).toEqual([true, false]);
      expect([await told(stopped.student.id, `plan-pause:${id}`), await told(goesOn.student.id, `plan-pause:${id}`)]).toEqual([1, 0]);

      // With the pause under way, a circle goes on from today, and the days it stopped stay a pause.
      const set = (circleIds: string[]) => admin.put(`/v1/admin/plan-pauses/${id}/exceptions`).send({ circleIds });
      expect((await set([goesOn.circleId, later.circleId]).expect(200)).body).toEqual({ notified: 1 });
      expect(await rangesOf(later.student.id)).toEqual([{ startsOn: at(-2), endsOn: at(-1) }]);
      expect(await rangesOf(goesOn.student.id)).toEqual([]);
      expect(await wirdPaused(later.student)).toBe(false);
      expect([await told(later.student.id, 'plan-pause-except'), await told(goesOn.student.id, 'plan-pause-except')]).toEqual([1, 0]);
      const listed = (await admin.get('/v1/admin/plan-pauses').expect(200)).body as { id: string; exceptions: { id: string; from: string }[] }[];
      const shown = listed.find((row) => row.id === id)!.exceptions;
      expect(new Map(shown.map((row) => [row.id, row.from]))).toEqual(new Map([[goesOn.circleId, iso(-2)], [later.circleId, iso(0)]]));

      // Taken off, it stops with the rest again.
      expect((await set([goesOn.circleId]).expect(200)).body).toEqual({ notified: 0 });
      expect(await rangesOf(later.student.id)).toEqual([whole]);

      // Ending the pause tells only whoever it stopped.
      await admin.post(`/v1/admin/plan-pauses/${id}/end`).expect(200);
      expect([await told(stopped.student.id, 'plan-pause-end'), await told(goesOn.student.id, 'plan-pause-end')]).toEqual([1, 0]);
      expect((await set([]).expect(409)).body).toMatchObject({ code: 'pause_not_running' });
    } finally {
      await t.prisma.planPause.deleteMany({ where: { id } });
    }
  });

  it('gives each circle left out of a pause its own day to go on from', async () => {
    const [stopped, now, dated] = [await classroom(), await classroom(), await classroom()];
    const at = (offset: number) => new Date(programDate().getTime() + offset * 86_400_000);
    const iso = (offset: number) => at(offset).toISOString().slice(0, 10);
    const { trackTemplateId: trackId } = await t.prisma.circle.findUniqueOrThrow({ where: { id: now.circleId }, select: { trackTemplateId: true } });
    const rangesOf = async (studentId: string) => ((await pausesFor(t.prisma, [studentId])).get(studentId) ?? []).map(({ startsOn, endsOn }) => ({ startsOn, endsOn }));
    const notice = (userId: string, id: string) => t.prisma.notification.findFirst({ where: { userId, dedupeKey: { startsWith: `plan-pause:${id}` } }, select: { body: true } });
    const create = (startsOn: string, endsOn: string, exceptFromDays: Record<string, string>) =>
      admin.post('/v1/admin/plan-pauses').send({ scope: 'TRACK', trackId, startsOn, endsOn, reason: 'اختبار', exceptCircleIds: [now.circleId, dated.circleId], exceptFromDays });

    expect((await create(iso(-2), iso(6), { [dated.circleId]: iso(7) }).expect(400)).body).toMatchObject({ code: 'exception_day_outside_pause' });
    const { id } = (await create(iso(-2), iso(6), { [dated.circleId]: iso(3) }).expect(201)).body as { id: string };
    try {
      expect(await rangesOf(stopped.student.id)).toEqual([{ startsOn: at(-2), endsOn: at(6) }]);
      expect(await rangesOf(now.student.id)).toEqual([]);
      expect(await rangesOf(dated.student.id)).toEqual([{ startsOn: at(-2), endsOn: at(2) }]);
      // Each is told the last day of her own pause.
      expect(await notice(now.student.id, id)).toBeNull();
      const [whole, short] = [await notice(stopped.student.id, id), await notice(dated.student.id, id)];
      expect(whole!.body).toContain(hijriDay(at(6)));
      expect(short!.body).toContain(hijriDay(at(2)));

      const set = (circleIds: string[], fromDays?: Record<string, string>) => admin.put(`/v1/admin/plan-pauses/${id}/exceptions`).send({ circleIds, fromDays });
      const both = [now.circleId, dated.circleId];
      // Moved to another day, and left as it is by a page that knows nothing of days.
      expect((await set(both, { [dated.circleId]: iso(5) }).expect(200)).body).toEqual({ notified: 0 });
      expect(await rangesOf(dated.student.id)).toEqual([{ startsOn: at(-2), endsOn: at(4) }]);
      await set(both).expect(200);
      expect(await rangesOf(dated.student.id)).toEqual([{ startsOn: at(-2), endsOn: at(4) }]);
      await set(both, { [dated.circleId]: iso(-1) }).expect(400);
      await set(both, { [dated.circleId]: iso(7) }).expect(400);
      // One that already went on before today keeps its day.
      await set(both, { [now.circleId]: iso(4), [dated.circleId]: iso(5) }).expect(200);
      expect(await rangesOf(now.student.id)).toEqual([]);
      // Now, rather than on its day.
      expect((await set(both, {}).expect(200)).body).toEqual({ notified: 1 });
      expect(await rangesOf(dated.student.id)).toEqual([{ startsOn: at(-2), endsOn: at(-1) }]);
    } finally {
      await t.prisma.planPause.deleteMany({ where: { id } });
    }
  });

  it('dates the last activity by what the student did, not by an absence recorded for her', async () => {
    const room = await classroom();
    const { id } = room.student;
    const last = async () =>
      ((await room.teacher.client.get('/v1/teacher/students').expect(200)).body as { items: { lastActivityAt: string | null }[] }).items[0].lastActivityAt;
    const at = (daysAgo: number) => new Date(programDate().getTime() - daysAgo * 86_400_000 + 9 * 3_600_000);
    const onDay = (daysAgo: number) => new Date(programDate().getTime() - daysAgo * 86_400_000);
    await t.prisma.evaluation.create({ data: { studentId: id, title: 'غياب تلقائي', attendance: 'ABSENT', attendanceOn: onDay(1) } });
    await t.prisma.evaluation.create({ data: { studentId: id, title: 'حضور', attendance: 'EXCUSED', attendanceOn: onDay(2) } });
    expect(await last()).toBeNull();
    // A past day marked present only now is still that day's.
    await t.prisma.evaluation.create({ data: { studentId: id, title: 'حضور', attendance: 'PRESENT', attendanceOn: onDay(9) } });
    expect(await last()).toBe(onDay(8).toISOString());
    await t.prisma.dayCompletion.create({ data: { studentId: id, doneOn: onDay(6), kind: 'REVIEW', createdAt: at(6) } });
    expect(await last()).toBe(at(6).toISOString());
    const { id: planId } = await t.prisma.studentPlan.findUniqueOrThrow({ where: { studentId: id }, select: { id: true } });
    await t.prisma.wirdLog.create({ data: { planId, unitIndex: 0, source: 'STUDENT', doneOn: onDay(5), createdAt: at(5) } });
    expect(await last()).toBe(at(5).toISOString());
    // Excused from the session step, she did nothing herself. A step she ticks counts.
    await t.app.get(PlanService).markSessionStep(id, { kind: 'EXCUSED' });
    expect(await t.prisma.wirdProgress.count({ where: { planId } })).toBe(1);
    expect(await last()).toBe(at(5).toISOString());
    await t.prisma.wirdProgress.updateMany({ where: { planId }, data: { updatedAt: at(4) } });
    expect(await last()).toBe(at(4).toISOString());
    await recite(room);
    expect(Date.now() - new Date((await last())!).getTime()).toBeLessThan(60_000);
  });

  it('opens a student\'s file and record to the supervisor of the circle, and filters the gate report by period', async () => {
    const room = await classroom();
    await recite(room);
    const file = (await supervisor.get(`/v1/supervisor/students/${room.student.id}`).expect(200)).body as { circle: { id: string } };
    expect(file.circle.id).toBe(room.circleId);
    const record = (await supervisor.get(`/v1/supervisor/students/${room.student.id}/record`).expect(200)).body as { recitations: unknown[] };
    expect(record.recitations).toHaveLength(1);

    const outsider = await newStudent();
    await supervisor.get(`/v1/supervisor/students/${outsider.id}`).expect(404);
    await supervisor.get('/v1/supervisor/reports/gates?days=30').expect(200);
  });
});
