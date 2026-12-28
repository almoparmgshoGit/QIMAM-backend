import argon2 from 'argon2';
import request from 'supertest';
import { randomId } from '../src/common/ids.js';
import { createTestApp, type TestApp } from './helpers.js';

const ORIGIN = 'http://localhost:3000';
const PASSWORD = 'Sturdy-Pass-9271-xyz';

type Agent = ReturnType<typeof request.agent>;
type Profile = {
  role: string;
  rank: { permissions: string[]; fullAccess: boolean } | null;
  roleChoice: { own: string; chosen: string | null; rankName: string } | null;
};
const uniqueEmail = () => `${randomId().replace(/[^A-Za-z0-9]/g, 'x').toLowerCase()}@qimam.test`;

describe('a supervisor who also works in the administration', () => {
  let t: TestApp;
  let admin: Agent;
  const agent = (): Agent => request.agent(t.app.getHttpServer()).set('Origin', ORIGIN);

  const signIn = async (email: string) => {
    const client = agent();
    await client.post('/v1/staff/auth/login').send({ identifier: email, password: PASSWORD }).expect(200);
    return client;
  };
  const makeRank = async (permissions: string[], fullAccess = false) =>
    ((await admin.post('/v1/admin/ranks').send({ name: `رتبة ${randomId().slice(0, 8)}`, permissions, fullAccess }).expect(201)).body as { id: string }).id;
  const makeStaff = async (body: Record<string, unknown>) => {
    const email = uniqueEmail();
    const created = await admin.post('/v1/admin/staff').send({ fullName: 'حساب تجربة', email, password: PASSWORD, ...body }).expect(201);
    return { email, id: (created.body as { staff: { id: string } }).staff.id };
  };
  const me = async (client: Agent) => (await client.get('/v1/staff/auth/me').expect(200)).body as Profile;
  const choose = (client: Agent, role: string) => client.post('/v1/staff/auth/role').send({ role });

  beforeAll(async () => {
    t = await createTestApp();
    const email = uniqueEmail();
    await t.prisma.user.create({
      data: { email, fullName: 'مديرة', role: 'ADMIN', staffCredential: { create: { passwordHash: await argon2.hash(PASSWORD, { type: argon2.argon2id }) } } },
    });
    admin = await signIn(email);
  });
  afterAll(async () => {
    await t.app.close();
  });

  it('chooses her role at each sign-in, and reaches only that role\'s work', async () => {
    const { email, id } = await makeStaff({ role: 'SUPERVISOR', rankId: await makeRank(['students.manage']) });
    const client = await signIn(email);

    // Until she chooses, nothing opens but her profile, which asks her to.
    expect(await me(client)).toMatchObject({ role: 'SUPERVISOR', rank: null, roleChoice: { chosen: null } });
    for (const path of ['/v1/supervisor/circles', '/v1/admin/students']) {
      expect((await client.get(path).expect(403)).body).toMatchObject({ code: 'role_choice_required' });
    }
    await choose(client, 'ADMIN').expect(400);

    await choose(client, 'EMPLOYEE').expect(204);
    expect(await me(client)).toMatchObject({ role: 'EMPLOYEE', rank: { permissions: ['students.manage'] }, roleChoice: { chosen: 'EMPLOYEE' } });
    await client.get('/v1/admin/students').expect(200);
    await client.get('/v1/admin/audit').expect(403);
    await client.get('/v1/supervisor/circles').expect(403);

    // The choice stays with the session as it renews, and with the new session after changing her password.
    await client.post('/v1/staff/auth/refresh').expect(204);
    await client.get('/v1/admin/students').expect(200);
    await client.post('/v1/staff/auth/password/change').send({ currentPassword: PASSWORD, newPassword: `${PASSWORD}-2` }).expect(204);
    expect((await me(client)).role).toBe('EMPLOYEE');

    // The next sign-in asks again. As a supervisor she has nothing of the administration's.
    const next = agent();
    await next.post('/v1/staff/auth/login').send({ identifier: email, password: `${PASSWORD}-2` }).expect(200);
    expect((await me(next)).roleChoice).toMatchObject({ chosen: null });
    await choose(next, 'SUPERVISOR').expect(204);
    expect(await me(next)).toMatchObject({ role: 'SUPERVISOR', rank: null });
    await next.get('/v1/supervisor/circles').expect(200);
    await next.get('/v1/admin/students').expect(403);
    // One device's choice leaves the other's as it was.
    await client.get('/v1/admin/students').expect(200);

    const chosen = await t.prisma.auditLog.findMany({ where: { actorId: id, action: 'staff.role_chosen' }, orderBy: { createdAt: 'asc' } });
    expect(chosen.map(({ actorRole }) => actorRole)).toEqual(['EMPLOYEE', 'SUPERVISOR']);
  });

  it('asks a teacher the same, and lets her switch without signing in again', async () => {
    const { email } = await makeStaff({ role: 'TEACHER', rankId: await makeRank(['students.manage']) });
    const client = await signIn(email);
    expect(await me(client)).toMatchObject({ role: 'TEACHER', rank: null, roleChoice: { own: 'TEACHER', chosen: null } });
    await client.get('/v1/teacher/students').expect(403);
    // The supervisor's role isn't hers to choose.
    await choose(client, 'SUPERVISOR').expect(403);

    await choose(client, 'TEACHER').expect(204);
    await client.get('/v1/teacher/students').expect(200);
    await client.get('/v1/admin/students').expect(403);

    await choose(client, 'EMPLOYEE').expect(204);
    expect(await me(client)).toMatchObject({ role: 'EMPLOYEE', roleChoice: { own: 'TEACHER', chosen: 'EMPLOYEE' } });
    await client.get('/v1/admin/students').expect(200);
    await client.get('/v1/teacher/students').expect(403);

    await choose(client, 'TEACHER').expect(204);
    await client.get('/v1/teacher/students').expect(200);
  });

  it('asks no one with a single role', async () => {
    const supervisor = await makeStaff({ role: 'SUPERVISOR' });
    const employee = await makeStaff({ role: 'EMPLOYEE', rankId: await makeRank(['students.manage']) });
    for (const [{ email }, role, path] of [
      [supervisor, 'SUPERVISOR', '/v1/supervisor/circles'],
      [employee, 'EMPLOYEE', '/v1/admin/students'],
    ] as const) {
      const client = await signIn(email);
      expect(await me(client)).toMatchObject({ role, roleChoice: null });
      await client.get(path).expect(200);
      await choose(client, 'EMPLOYEE').expect(403);
    }
  });

  it('acts as an administrator with a full-access rank only in a session chosen for it', async () => {
    const { email } = await makeStaff({ role: 'SUPERVISOR', rankId: await makeRank([], true) });
    const teacher = await makeStaff({ role: 'TEACHER' });
    const client = await signIn(email);
    await choose(client, 'SUPERVISOR').expect(204);
    await client.get('/v1/admin/ranks').expect(403);
    await client.post(`/v1/staff/auth/impersonate/${teacher.id}`).expect(403);

    await choose(client, 'EMPLOYEE').expect(204);
    await client.get('/v1/admin/ranks').expect(200);
    const { ticket } = (await client.post(`/v1/staff/auth/impersonate/${teacher.id}`).expect(200)).body as { ticket: string };
    const { token } = (await agent().post('/v1/staff/auth/impersonate').send({ ticket }).expect(200)).body as { token: string };
    const asTeacher = () => t.http().get('/v1/staff/auth/me').set('Authorization', `Bearer ${token}`);
    expect((await asTeacher().expect(200)).body).toMatchObject({ role: 'TEACHER' });
    // Back to supervising, the window she opened as an administrator closes.
    await choose(client, 'SUPERVISOR').expect(204);
    await asTeacher().expect(401);
  });

  it('opens as the supervisor alone when an administrator uses her account', async () => {
    const { id } = await makeStaff({ role: 'SUPERVISOR', rankId: await makeRank(['students.manage']) });
    const { ticket } = (await admin.post(`/v1/staff/auth/impersonate/${id}`).expect(200)).body as { ticket: string };
    const { token } = (await agent().post('/v1/staff/auth/impersonate').send({ ticket }).expect(200)).body as { token: string };
    const window = (path: string) => t.http().get(path).set('Authorization', `Bearer ${token}`);
    expect((await window('/v1/staff/auth/me').expect(200)).body).toMatchObject({ role: 'SUPERVISOR', rank: null, roleChoice: null });
    await window('/v1/supervisor/circles').expect(200);
    await window('/v1/admin/students').expect(403);
  });

  it('gives and takes the second role from an existing supervisor, who signs in again each time', async () => {
    const { email, id } = await makeStaff({ role: 'SUPERVISOR' });
    const rankId = await makeRank(['students.manage']);
    const update = (body: Record<string, unknown>) => admin.patch(`/v1/admin/staff/${id}`).send(body);

    let client = await signIn(email);
    expect((await update({ rankId }).expect(200)).body).toMatchObject({ role: 'SUPERVISOR', rank: { id: rankId } });
    await client.get('/v1/staff/auth/me').expect(401);
    client = await signIn(email);
    await choose(client, 'EMPLOYEE').expect(204);

    // Moving between ranks needs no new sign-in.
    await update({ rankId: await makeRank(['audit.view']) }).expect(200);
    await client.get('/v1/admin/audit').expect(200);

    await update({ rankId: null }).expect(200);
    await client.get('/v1/staff/auth/me').expect(401);
    client = await signIn(email);
    expect(await me(client)).toMatchObject({ role: 'SUPERVISOR', roleChoice: null });

    // A changed role keeps no rank unless one is sent with it, and an employee's rank can't be taken away.
    await update({ rankId }).expect(200);
    expect((await update({ role: 'TEACHER' }).expect(200)).body).toMatchObject({ role: 'TEACHER', rank: null });
    expect((await update({ role: 'SUPERVISOR', rankId }).expect(200)).body).toMatchObject({ role: 'SUPERVISOR', rank: { id: rankId } });
    const employee = await makeStaff({ role: 'EMPLOYEE', rankId });
    await admin.patch(`/v1/admin/staff/${employee.id}`).send({ rankId: null }).expect(400);
  });

  it('keeps her account and the second role out of an employee\'s hands', async () => {
    const rankId = await makeRank(['accounts.manage']);
    const employee = await signIn((await makeStaff({ role: 'EMPLOYEE', rankId })).email);
    const plain = await makeStaff({ role: 'SUPERVISOR' });
    const both = await makeStaff({ role: 'SUPERVISOR', rankId: await makeRank([], true) });

    await employee.patch(`/v1/admin/staff/${plain.id}`).send({ fullName: 'اسم جديد' }).expect(200);
    await employee.patch(`/v1/admin/staff/${plain.id}`).send({ rankId }).expect(403);
    await employee.post('/v1/admin/staff').send({ fullName: 'مشرفة', email: uniqueEmail(), role: 'SUPERVISOR', rankId, password: PASSWORD }).expect(403);
    // Her password would open the administration to whoever set it.
    await employee.post(`/v1/admin/staff/${both.id}/reset-credentials`).send({ password: PASSWORD }).expect(403);
    await employee.patch(`/v1/admin/staff/${both.id}`).send({ email: uniqueEmail() }).expect(403);
    await employee.delete(`/v1/admin/staff/${both.id}`).expect(403);
  });
});
