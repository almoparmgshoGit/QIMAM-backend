import argon2 from 'argon2';
import request from 'supertest';
import { randomId } from '../src/common/ids.js';
import { riyadhDate } from '../src/common/staff-api.js';
import { createTestApp, register, type TestApp, trackIdOf } from './helpers.js';

const ORIGIN = 'http://localhost:3000';
const PASSWORD = 'Sturdy-Pass-9271-xyz';
const DAY_MS = 24 * 60 * 60 * 1000;
type Agent = ReturnType<typeof request.agent>;

const uniqueEmail = () => `${randomId().replace(/[^A-Za-z0-9]/g, 'x').toLowerCase()}@qimam.test`;
/** A Riyadh day some days before today, as YYYY-MM-DD. */
const daysAgo = (days: number) => new Date(riyadhDate().getTime() - days * DAY_MS).toISOString().slice(0, 10);
const asDate = (date: string) => new Date(`${date}T00:00:00Z`);

describe("the administration's attendance corrections", () => {
  let t: TestApp;
  let admin: Agent;
  let supervisorId: string;
  let supervisor: Agent;
  const agent = (): Agent => request.agent(t.app.getHttpServer()).set('Origin', ORIGIN);
  const bearer = (token: string) => ({ Authorization: `Bearer ${token}` });

  async function enroll(email: string): Promise<Agent> {
    const client = agent();
    await client.post('/v1/staff/auth/login').send({ identifier: email, password: PASSWORD }).expect(200);
    return client;
  }

  async function newStaff(role: 'TEACHER' | 'SUPERVISOR', supervisedBy?: string) {
    const email = uniqueEmail();
    const { body } = await admin.post('/v1/admin/staff').send({ fullName: `${role} اختبار`, email, role, supervisorId: supervisedBy }).expect(201);
    const created = body as { staff: { id: string }; setupToken: string };
    await agent().post('/v1/staff/auth/password/set').send({ token: created.setupToken, password: PASSWORD }).expect(204);
    return { id: created.staff.id, client: await enroll(email) };
  }

  async function classroom() {
    const teacher = await newStaff('TEACHER', supervisorId);
    const { id: circleId } = (
      await supervisor.post('/v1/supervisor/circles').send({ name: `حلقة ${randomId().slice(0, 6)}`, teacherId: teacher.id, trackId: await trackIdOf(t) }).expect(201)
    ).body as { id: string };
    const reg = await register(t);
    const { id: studentId } = (await t.http().get('/v1/me').set(bearer(reg.accessToken)).expect(200)).body as { id: string };
    await supervisor.post(`/v1/supervisor/circles/${circleId}/students`).send({ studentId }).expect(204);
    return { teacher, circleId, studentId };
  }

  const correct = (studentId: string, date: string, attendance: string | null) =>
    admin.post(`/v1/admin/students/${studentId}/attendance`).send({ date, attendance });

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

  it('records a past day for the circle and its teacher, then corrects it in place', async () => {
    const room = await classroom();
    const date = daysAgo(3);
    await correct(room.studentId, date, 'ABSENT').expect(204);
    await correct(room.studentId, date, 'EXCUSED').expect(204);

    const rows = await t.prisma.evaluation.findMany({ where: { studentId: room.studentId, attendanceOn: asDate(date) } });
    expect(rows).toEqual([expect.objectContaining({ attendance: 'EXCUSED', circleId: room.circleId, teacherId: room.teacher.id, title: 'حضور' })]);

    const record = (await admin.get(`/v1/admin/students/${room.studentId}/record`).expect(200)).body as {
      attendance: { attendance: string; attendanceOn: string }[];
    };
    expect(record.attendance).toEqual([expect.objectContaining({ attendance: 'EXCUSED', attendanceOn: asDate(date).toISOString() })]);

    const audit = await t.prisma.auditLog.findFirst({ where: { action: 'attendance.record', targetId: room.studentId }, orderBy: { createdAt: 'desc' } });
    expect(audit?.metadata).toMatchObject({ by: 'admin', date, attendance: 'EXCUSED' });
  });

  it('clears a day: a bare attendance row goes, a recitation holding the day stays', async () => {
    const room = await classroom();
    const bare = daysAgo(1);
    await correct(room.studentId, bare, 'PRESENT').expect(204);
    await correct(room.studentId, bare, null).expect(204);
    expect(await t.prisma.evaluation.count({ where: { studentId: room.studentId } })).toBe(0);
    // Clearing a day with nothing recorded changes nothing.
    await correct(room.studentId, bare, null).expect(204);

    const held = daysAgo(2);
    const recitation = await t.prisma.evaluation.create({
      data: { studentId: room.studentId, circleId: room.circleId, title: 'الملك · 1-10', surah: 67, fromAyah: 1, toAyah: 10, score: 9, attendance: 'PRESENT', attendanceOn: asDate(held) },
    });
    await correct(room.studentId, held, null).expect(204);
    const kept = await t.prisma.evaluation.findUniqueOrThrow({ where: { id: recitation.id } });
    expect(kept).toMatchObject({ surah: 67, attendanceOn: null });
    expect(Number(kept.score)).toBe(9);
  });

  it('refuses a day to come, one past the 90 days, and anyone but the administration', async () => {
    const room = await classroom();
    expect((await correct(room.studentId, daysAgo(-1), 'PRESENT').expect(400)).body).toMatchObject({ code: 'attendance_day_future' });
    expect((await correct(room.studentId, daysAgo(90), 'PRESENT').expect(400)).body).toMatchObject({ code: 'attendance_day_too_old' });
    await correct(room.studentId, daysAgo(89), 'PRESENT').expect(204);
    await correct(room.studentId, daysAgo(0), 'MAYBE').expect(400);

    await supervisor.post(`/v1/admin/students/${room.studentId}/attendance`).send({ date: daysAgo(0), attendance: 'PRESENT' }).expect(403);
    await room.teacher.client.post(`/v1/admin/students/${room.studentId}/attendance`).send({ date: daysAgo(0), attendance: 'PRESENT' }).expect(403);
  });
});
