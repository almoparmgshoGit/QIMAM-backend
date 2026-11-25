import argon2 from 'argon2';
import { generateSync } from 'otplib';
import request from 'supertest';
import { randomId } from '../src/common/ids.js';
import { createTestApp, keepStaffSignedIn, newPhone, type TestApp, trackIdOf } from './helpers.js';

const ORIGIN = 'http://localhost:3000';
const PASSWORD = 'Sturdy-Pass-9271-xyz';
type Agent = ReturnType<typeof request.agent>;

const uniqueEmail = () => `${randomId().replace(/[^A-Za-z0-9]/g, 'x').toLowerCase()}@qimam.test`;

/** Staff managing their own sign-in, the admin clearing only an authenticator, and students added from a circle. */
describe('account self-service and adding students from a circle', () => {
  let t: TestApp;
  let admin: Agent;
  let scope: string;
  const agent = (): Agent => request.agent(t.app.getHttpServer()).set('Origin', ORIGIN);

  /** Signs in, linking an authenticator when asked. Returns the session and the secret it uses. */
  async function signIn(email: string): Promise<{ client: Agent; secret: string | null }> {
    const client = agent();
    const { body } = await client.post('/v1/staff/auth/login').send({ identifier: email, password: PASSWORD }).expect(200);
    const result = body as { next: string; mfaToken?: string };
    if (result.next === 'done') return { client, secret: null };
    const mfaToken = result.mfaToken!;
    const { secret } = (await client.post('/v1/staff/auth/totp/enroll').send({ mfaToken }).expect(200)).body as { secret: string };
    await client.post('/v1/staff/auth/totp/confirm').send({ mfaToken, code: generateSync({ secret }) }).expect(200);
    return { client, secret };
  }

  async function newStaff(role: 'TEACHER' | 'SUPERVISOR') {
    const email = uniqueEmail();
    const { body } = await admin.post('/v1/admin/staff').send({ fullName: `${role} اختبار`, email, role, scopeId: scope }).expect(201);
    const created = body as { staff: { id: string }; setupToken: string };
    await agent().post('/v1/staff/auth/password/set').send({ token: created.setupToken, password: PASSWORD }).expect(204);
    return { id: created.staff.id, email, ...(await signIn(email)) };
  }

  /** A code from a later time step than the one just used, since each step signs in once. */
  const freshCode = (secret: string) => generateSync({ secret, epoch: Date.now() / 1000 + 30 });

  const student = () => ({ fullName: 'طالبة جديدة', phone: newPhone(), country: 'السعودية', region: null, city: null });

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
    admin = (await signIn(email)).client;
    scope = ((await admin.post('/v1/admin/scopes').send({ name: `أ ${randomId()}` }).expect(201)).body as { id: string }).id;
  }, 180_000);
  afterAll(async () => {
    await t.app.close();
  });
  keepStaffSignedIn(() => [admin]);

  describe('linking a new authenticator from the account page', () => {
    it('needs the password and the current code, and keeps the old one until the new one is confirmed', async () => {
      const supervisor = await newStaff('SUPERVISOR');
      const relink = (body: object) => supervisor.client.post('/v1/staff/auth/totp/relink').send(body);

      expect((await relink({ currentPassword: 'wrong-password' }).expect(400)).body).toMatchObject({ code: 'invalid_current_password' });
      expect((await relink({ currentPassword: PASSWORD }).expect(400)).body).toMatchObject({ code: 'totp_code_required' });
      const { secret: next } = (await relink({ currentPassword: PASSWORD, code: freshCode(supervisor.secret!) }).expect(200)).body as { secret: string };

      // Not confirmed yet: the old authenticator still signs in.
      const before = await agent().post('/v1/staff/auth/login').send({ identifier: supervisor.email, password: PASSWORD }).expect(200);
      const { mfaToken } = before.body as { mfaToken: string };
      await agent().post('/v1/staff/auth/totp/verify').send({ mfaToken, code: generateSync({ secret: next }) }).expect(401);

      await supervisor.client.post('/v1/staff/auth/totp/relink/confirm').send({ code: generateSync({ secret: next }) }).expect(204);
      // The session that confirmed carries on, with its new cookies.
      await supervisor.client.get('/v1/staff/auth/me').expect(200);

      const after = await agent().post('/v1/staff/auth/login').send({ identifier: supervisor.email, password: PASSWORD }).expect(200);
      const { mfaToken: token } = after.body as { mfaToken: string };
      await agent().post('/v1/staff/auth/totp/verify').send({ mfaToken: token, code: freshCode(supervisor.secret!) }).expect(401);
      await agent().post('/v1/staff/auth/totp/verify').send({ mfaToken: token, code: freshCode(next) }).expect(200);
    });

    it('refuses a confirmation with nothing being linked, or a wrong code', async () => {
      const supervisor = await newStaff('SUPERVISOR');
      expect((await supervisor.client.post('/v1/staff/auth/totp/relink/confirm').send({ code: '123456' }).expect(409)).body).toMatchObject({
        code: 'no_pending_totp',
      });
      await supervisor.client.post('/v1/staff/auth/totp/relink').send({ currentPassword: PASSWORD, code: freshCode(supervisor.secret!) }).expect(200);
      await supervisor.client.post('/v1/staff/auth/totp/relink/confirm').send({ code: '000000' }).expect(401);
    });

    it('lets a teacher with no authenticator add one with her password alone', async () => {
      const teacher = await newStaff('TEACHER');
      expect(teacher.secret).toBeNull();
      const { secret } = (await teacher.client.post('/v1/staff/auth/totp/relink').send({ currentPassword: PASSWORD }).expect(200)).body as { secret: string };
      await teacher.client.post('/v1/staff/auth/totp/relink/confirm').send({ code: generateSync({ secret }) }).expect(204);
      const { body } = await agent().post('/v1/staff/auth/login').send({ identifier: teacher.email, password: PASSWORD }).expect(200);
      expect(body).toMatchObject({ next: 'totp' });
    });
  });

  describe('the admin clearing an authenticator only', () => {
    it('keeps the password, ends the sessions, and asks for a new link at the next sign-in', async () => {
      const supervisor = await newStaff('SUPERVISOR');
      await admin.post(`/v1/admin/staff/${supervisor.id}/reset-totp`).expect(204);

      await supervisor.client.get('/v1/staff/auth/me').expect(401);
      const { body } = await agent().post('/v1/staff/auth/login').send({ identifier: supervisor.email, password: PASSWORD }).expect(200);
      expect(body).toMatchObject({ next: 'enroll_totp' });
      expect(await t.prisma.auditLog.count({ where: { action: 'staff.reset_totp', targetId: supervisor.id } })).toBe(1);
    });

    it('is for other accounts, not the admin her own', async () => {
      const me = (await admin.get('/v1/staff/auth/me').expect(200)).body as { id: string };
      await admin.post(`/v1/admin/staff/${me.id}/reset-totp`).expect(409);
    });
  });

  describe('a teacher or a supervisor adding a student', () => {
    async function circleWithTeacher(supervisor: Agent) {
      const teacher = await newStaff('TEACHER');
      const { id: circleId } = (
        await supervisor
          .post('/v1/supervisor/circles')
          .send({ name: `حلقة ${randomId().slice(0, 6)}`, teacherId: teacher.id, trackId: await trackIdOf(t) })
          .expect(201)
      ).body as { id: string };
      return { teacher, circleId };
    }

    it('puts the teacher’s new student in her circle, on its track, ready to sign in by code', async () => {
      const supervisor = await newStaff('SUPERVISOR');
      const { teacher, circleId } = await circleWithTeacher(supervisor.client);
      const data = student();
      const { id } = (await teacher.client.post('/v1/teacher/students').send(data).expect(201)).body as { id: string };

      const created = await t.prisma.user.findUniqueOrThrow({ where: { id }, select: { phone: true, role: true, admissionStatus: true, trackTemplateId: true } });
      const circle = await t.prisma.circle.findUniqueOrThrow({ where: { id: circleId }, select: { trackTemplateId: true } });
      expect(created).toMatchObject({ phone: data.phone, role: 'STUDENT', admissionStatus: 'ACCEPTED', trackTemplateId: circle.trackTemplateId });
      expect(await t.prisma.circleMembership.count({ where: { studentId: id, circleId, leftAt: null } })).toBe(1);
    });

    it('needs a circle for the teacher, and refuses a circle that isn’t hers', async () => {
      const lonely = await newStaff('TEACHER');
      expect((await lonely.client.post('/v1/teacher/students').send(student()).expect(409)).body).toMatchObject({ code: 'no_circle' });

      const supervisor = await newStaff('SUPERVISOR');
      const { teacher } = await circleWithTeacher(supervisor.client);
      const { circleId: other } = await circleWithTeacher(supervisor.client);
      await teacher.client.post('/v1/teacher/students').send({ ...student(), circleId: other }).expect(404);
    });

    it('lets the supervisor add into a circle of her scope only', async () => {
      const supervisor = await newStaff('SUPERVISOR');
      const { circleId } = await circleWithTeacher(supervisor.client);
      expect((await supervisor.client.post('/v1/supervisor/students').send(student()).expect(400)).body).toMatchObject({ code: 'circle_required' });
      const { id } = (await supervisor.client.post('/v1/supervisor/students').send({ ...student(), circleId }).expect(201)).body as { id: string };
      expect(await t.prisma.circleMembership.count({ where: { studentId: id, circleId, leftAt: null } })).toBe(1);

      const otherScope = ((await admin.post('/v1/admin/scopes').send({ name: `ب ${randomId()}` }).expect(201)).body as { id: string }).id;
      const outsider = (
        await admin.post('/v1/admin/circles').send({ name: `حلقة ${randomId().slice(0, 6)}`, scopeId: otherScope, trackId: await trackIdOf(t) }).expect(201)
      ).body as { id: string };
      await supervisor.client.post('/v1/supervisor/students').send({ ...student(), circleId: outsider.id }).expect(404);
    });

    it('keeps no student when the circle is full, and refuses a number already taken', async () => {
      const supervisor = await newStaff('SUPERVISOR');
      const { teacher, circleId } = await circleWithTeacher(supervisor.client);
      await t.prisma.circle.update({ where: { id: circleId }, data: { capacity: 1 } });
      const first = student();
      await teacher.client.post('/v1/teacher/students').send(first).expect(201);

      const second = student();
      expect((await teacher.client.post('/v1/teacher/students').send(second).expect(409)).body).toMatchObject({ code: 'circle_full' });
      expect(await t.prisma.user.count({ where: { phone: second.phone } })).toBe(0);

      await t.prisma.circle.update({ where: { id: circleId }, data: { capacity: 10 } });
      expect((await teacher.client.post('/v1/teacher/students').send(first).expect(409)).body).toMatchObject({ code: 'identity_taken' });
    });
  });
});
