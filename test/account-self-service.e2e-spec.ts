import argon2 from 'argon2';
import request from 'supertest';
import { randomId } from '../src/common/ids.js';
import { createTestApp, keepStaffSignedIn, newPhone, type TestApp, trackIdOf } from './helpers.js';

const ORIGIN = 'http://localhost:3000';
const PASSWORD = 'Sturdy-Pass-9271-xyz';
type Agent = ReturnType<typeof request.agent>;

const uniqueEmail = () => `${randomId().replace(/[^A-Za-z0-9]/g, 'x').toLowerCase()}@qimam.test`;

/** Students added from a circle by a teacher or a supervisor. */
describe('account self-service and adding students from a circle', () => {
  let t: TestApp;
  let admin: Agent;
  const agent = (): Agent => request.agent(t.app.getHttpServer()).set('Origin', ORIGIN);

  async function signIn(email: string): Promise<{ client: Agent }> {
    const client = agent();
    await client.post('/v1/staff/auth/login').send({ identifier: email, password: PASSWORD }).expect(200);
    return { client };
  }

  /** A teacher may be assigned to a supervisor. */
  async function newStaff(role: 'TEACHER' | 'SUPERVISOR', supervisorId?: string) {
    const email = uniqueEmail();
    const { body } = await admin.post('/v1/admin/staff').send({ fullName: `${role} اختبار`, email, role, supervisorId }).expect(201);
    const created = body as { staff: { id: string }; setupToken: string };
    await agent().post('/v1/staff/auth/password/set').send({ token: created.setupToken, password: PASSWORD }).expect(204);
    return { id: created.staff.id, email, ...(await signIn(email)) };
  }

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
  }, 180_000);
  afterAll(async () => {
    await t.app.close();
  });
  keepStaffSignedIn(() => [admin]);

  describe('a teacher or a supervisor adding a student', () => {
    async function circleWithTeacher(supervisor: { id: string; client: Agent }) {
      const teacher = await newStaff('TEACHER', supervisor.id);
      const { id: circleId } = (
        await supervisor.client
          .post('/v1/supervisor/circles')
          .send({ name: `حلقة ${randomId().slice(0, 6)}`, teacherId: teacher.id, trackId: await trackIdOf(t) })
          .expect(201)
      ).body as { id: string };
      return { teacher, circleId };
    }

    it('puts the teacher’s new student in her circle, on its track, ready to sign in by code', async () => {
      const supervisor = await newStaff('SUPERVISOR');
      const { teacher, circleId } = await circleWithTeacher(supervisor);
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
      const { teacher } = await circleWithTeacher(supervisor);
      const { circleId: other } = await circleWithTeacher(supervisor);
      await teacher.client.post('/v1/teacher/students').send({ ...student(), circleId: other }).expect(404);
    });

    it('lets the supervisor add into a circle of her teachers only', async () => {
      const supervisor = await newStaff('SUPERVISOR');
      const { circleId } = await circleWithTeacher(supervisor);
      expect((await supervisor.client.post('/v1/supervisor/students').send(student()).expect(400)).body).toMatchObject({ code: 'circle_required' });
      const { id } = (await supervisor.client.post('/v1/supervisor/students').send({ ...student(), circleId }).expect(201)).body as { id: string };
      expect(await t.prisma.circleMembership.count({ where: { studentId: id, circleId, leftAt: null } })).toBe(1);

      // A circle of another supervisor's teacher, and a circle with no teacher at all.
      const other = await newStaff('SUPERVISOR');
      const { circleId: othersCircle } = await circleWithTeacher(other);
      await supervisor.client.post('/v1/supervisor/students').send({ ...student(), circleId: othersCircle }).expect(404);
      const teacherless = (
        await admin.post('/v1/admin/circles').send({ name: `حلقة ${randomId().slice(0, 6)}`, trackId: await trackIdOf(t) }).expect(201)
      ).body as { id: string };
      await supervisor.client.post('/v1/supervisor/students').send({ ...student(), circleId: teacherless.id }).expect(404);
    });

    it('keeps no student when the circle is full, and refuses a number already taken', async () => {
      const supervisor = await newStaff('SUPERVISOR');
      const { teacher, circleId } = await circleWithTeacher(supervisor);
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
