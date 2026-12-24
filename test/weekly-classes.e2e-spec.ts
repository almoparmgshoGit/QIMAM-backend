import argon2 from 'argon2';
import request from 'supertest';
import { randomId } from '../src/common/ids.js';
import { CorrectionService } from '../src/teacher/correction.service.js';
import { createTestApp, keepStaffSignedIn, newPhone, register, type TestApp } from './helpers.js';

/** A correction track's weekly classes, and the words of a track's card and page, as the administration sets them. */

const ORIGIN = 'http://localhost:3000';
const PASSWORD = 'Sturdy-Pass-9271-xyz';
type Agent = ReturnType<typeof request.agent>;
type Lesson = { id: string; title: string; status: string; scheduledAt: string; endsAt: string | null; teacherName: string | null; section: string | null };
type ClassRow = { id: string; canOpen: boolean; sessionId: string | null; taken: boolean };
type PublicTrack = { code: string; name: string; liveRecitation: boolean; dailyLabel: string | null; daysLabel: string | null; weeklyClasses: { id: string }[]; nextClass: { startsAt: string } | null; startChoice: boolean; page: { liveTag: string | null; description: string; afterRows: { title: string }[] } };

const uniqueEmail = () => `${randomId().replace(/[^A-Za-z0-9]/g, 'x').toLowerCase()}@qimam.test`;

/** The week day and clock in Riyadh, some minutes from now. */
function riyadh(minutesFromNow: number) {
  const at = new Date(Date.now() + 3 * 3_600_000 + minutesFromNow * 60_000);
  return { day: at.getUTCDay(), from: at.toISOString().slice(11, 16) };
}

describe('weekly correction classes', () => {
  let t: TestApp;
  let admin: Agent;
  let supervisorId: string;
  const agent = (): Agent => request.agent(t.app.getHttpServer()).set('Origin', ORIGIN);

  async function signIn(email: string): Promise<Agent> {
    const client = agent();
    await client.post('/v1/staff/auth/login').send({ identifier: email, password: PASSWORD }).expect(200);
    return client;
  }

  async function newStaff(role: 'TEACHER' | 'SUPERVISOR', extra: object = {}, name = 'معلمة اختبار') {
    const email = uniqueEmail();
    const { body } = await admin.post('/v1/admin/staff').send({ fullName: name, email, role, section: 'WOMEN', ...extra }).expect(201);
    const { staff, setupToken } = body as { staff: { id: string }; setupToken: string };
    await agent().post('/v1/staff/auth/password/set').send({ token: setupToken, password: PASSWORD }).expect(204);
    return { id: staff.id, client: await signIn(email) };
  }

  async function newTrack() {
    const name = `تصحيح ${randomId().slice(0, 6)}`;
    const { id } = (await admin.post('/v1/admin/tracks').send({ kind: 'CORRECTION', name, audience: 'للجميع', durationMonths: 3, focus: 'مخارج', application: 'الغرفة' }).expect(201)).body as { id: string };
    return { id, name };
  }

  const lessons = async () => (await t.http().get('/v1/public/correction-lessons').expect(200)).body as Lesson[];
  const publicTrack = async (name: string) => ((await t.http().get('/v1/tracks').expect(200)).body as PublicTrack[]).find((track) => track.name === name)!;

  keepStaffSignedIn(() => [admin]);

  beforeAll(async () => {
    t = await createTestApp();
    const email = uniqueEmail();
    await t.prisma.user.create({
      data: { email, fullName: 'مديرة الاختبار', role: 'ADMIN', staffCredential: { create: { passwordHash: await argon2.hash(PASSWORD, { type: argon2.argon2id }) } } },
    });
    admin = await signIn(email);
    supervisorId = (await newStaff('SUPERVISOR')).id;
  }, 180_000);
  afterAll(async () => {
    await t.app.close();
  });

  it('shows the classes the administration set, and opens one to everyone once its teacher starts it', async () => {
    const { id: trackId, name } = await newTrack();
    const teacher = await newStaff('TEACHER', { supervisorId, correctionTrackIds: [trackId] }, 'هدى');
    const other = await newStaff('TEACHER', { supervisorId, correctionTrackIds: [trackId] }, 'منى');
    const now = { id: randomId(), title: 'مخارج الحروف', minutes: 60, section: 'WOMEN', teacherId: teacher.id, ...riyadh(-1) };
    const later = { id: randomId(), title: '', minutes: 60, section: null, teacherId: null, ...riyadh(24 * 60) };
    await admin.patch(`/v1/admin/tracks/${trackId}`).send({ weeklyClasses: [now, later] }).expect(204);

    const track = await publicTrack(name);
    expect(track).toMatchObject({ liveRecitation: false, dailyLabel: 'حصتان أسبوعيًا', page: { liveTag: null } });
    expect(track.weeklyClasses).toHaveLength(2);
    expect(track.nextClass).not.toBeNull();
    const mine = (await lessons()).filter(({ title }) => title === 'مخارج الحروف' || title === name);
    expect(mine[0]).toMatchObject({ title: 'مخارج الحروف', status: 'SCHEDULED', teacherName: 'هدى', section: 'WOMEN' });
    expect(mine[1]).toMatchObject({ title: name, status: 'SCHEDULED', teacherName: null });

    // Her class is hers alone, and one not due yet stays closed.
    const rows = (await teacher.client.get('/v1/teacher/correction/classes').expect(200)).body as ClassRow[];
    expect(rows.find(({ id }) => id === now.id)).toMatchObject({ canOpen: true, sessionId: null });
    expect(rows.find(({ id }) => id === later.id)).toMatchObject({ canOpen: false });
    expect((await other.client.post(`/v1/teacher/correction/classes/${now.id}/open`).expect(403)).body).toMatchObject({ code: 'class_not_yours' });
    expect((await teacher.client.post(`/v1/teacher/correction/classes/${later.id}/open`).expect(409)).body).toMatchObject({ code: 'class_not_now' });

    const session = (await teacher.client.post(`/v1/teacher/correction/classes/${now.id}/open`).expect(201)).body as { id: string; status: string };
    expect(session.status).toBe('IN_PROGRESS');
    // Opening again returns to the same session.
    expect((await teacher.client.post(`/v1/teacher/correction/classes/${now.id}/open`).expect(201)).body).toMatchObject({ id: session.id });
    const open = (await lessons()).filter(({ title }) => title === 'مخارج الحروف');
    expect(open.find(({ status }) => status === 'IN_PROGRESS')).toMatchObject({ id: session.id });
    expect(open.filter(({ status }) => status === 'SCHEDULED').every(({ scheduledAt }) => new Date(scheduledAt).getTime() > Date.now())).toBe(true);

    // Once ended, this week's class doesn't come back.
    await teacher.client.post(`/v1/teacher/sessions/${session.id}/end`).expect(200);
    expect((await lessons()).some(({ id }) => id === session.id)).toBe(false);
    expect((await teacher.client.post(`/v1/teacher/correction/classes/${now.id}/open`).expect(409)).body).toMatchObject({ code: 'lesson_over' });
  }, 120_000);

  it('takes only a teacher of the track, and gives the class to nobody once she leaves it', async () => {
    const { id: trackId } = await newTrack();
    const teacher = await newStaff('TEACHER', { supervisorId, correctionTrackIds: [trackId] });
    const stranger = await newStaff('TEACHER', { supervisorId });
    const row = { id: randomId(), title: '', minutes: 60, section: null, ...riyadh(120) };
    expect((await admin.patch(`/v1/admin/tracks/${trackId}`).send({ weeklyClasses: [{ ...row, teacherId: stranger.id }] }).expect(409)).body).toMatchObject({ code: 'class_teacher_invalid' });
    await admin.patch(`/v1/admin/tracks/${trackId}`).send({ weeklyClasses: [{ ...row, teacherId: teacher.id }] }).expect(204);
    await admin.patch(`/v1/admin/staff/${teacher.id}`).send({ correctionTrackIds: [] });
    const track = ((await admin.get('/v1/admin/tracks').expect(200)).body as { id: string; weeklyClasses: { teacherId: string | null }[]; classTeachers: object[] }[]).find(({ id }) => id === trackId)!;
    expect(track.weeklyClasses[0].teacherId).toBeNull();
    expect(track.classTeachers).toEqual([]);
  }, 120_000);

  it('hides the classes of a track that is stopped for now', async () => {
    const { id: trackId, name } = await newTrack();
    await admin.patch(`/v1/admin/tracks/${trackId}`).send({ weeklyClasses: [{ id: randomId(), title: '', minutes: 60, section: null, teacherId: null, ...riyadh(120) }] }).expect(204);
    expect((await lessons()).some(({ title }) => title === name)).toBe(true);
    // Several at once too, whose record names them all.
    const others = await t.prisma.trackTemplate.findMany({ where: { code: { in: ['advanced', 'steady'] } }, select: { id: true } });
    const trackIds = others.map(({ id }) => id);
    expect((await admin.put('/v1/admin/tracks/enrollment').send({ open: false, trackIds }).expect(200)).body).toMatchObject({ changed: 2 });
    await admin.put('/v1/admin/tracks/enrollment').send({ open: true, trackIds }).expect(200);
    await admin.put('/v1/admin/tracks/enrollment').send({ open: false, trackIds: [trackId] }).expect(200);
    expect((await lessons()).some(({ title }) => title === name)).toBe(false);
  });

  it('reminds the teacher once in the hour before', async () => {
    const { id: trackId } = await newTrack();
    const teacher = await newStaff('TEACHER', { supervisorId, correctionTrackIds: [trackId] });
    const id = randomId();
    await admin.patch(`/v1/admin/tracks/${trackId}`).send({ weeklyClasses: [{ id, title: '', minutes: 60, section: null, teacherId: null, ...riyadh(30) }] }).expect(204);
    await t.app.get(CorrectionService).remindClasses();
    await t.app.get(CorrectionService).remindClasses();
    expect(await t.prisma.notification.count({ where: { userId: teacher.id, dedupeKey: { startsWith: `class-soon:${id}` } } })).toBe(1);
  }, 60_000);

  it('saves the words of a card and page, and goes back to the program\'s own', async () => {
    const tracks = (await admin.get('/v1/admin/tracks').expect(200)).body as { id: string; code: string; name: string; page: PublicTrack['page'] & { tags: string[] }; pageEdited: boolean }[];
    const steady = tracks.find(({ code }) => code === 'steady')!;
    expect(steady.pageEdited).toBe(false);
    expect((await publicTrack(steady.name)).page).toMatchObject({ liveTag: 'تسميع مباشر · للطالبات', afterRows: [{ title: 'يوم واحد للتثبيت والتفسير' }, {}] });

    await admin.patch(`/v1/admin/tracks/${steady.id}`).send({ page: { ...steady.page, description: 'وصف الإدارة', liveTag: '', tags: ['مجاني'] } }).expect(204);
    expect((await publicTrack(steady.name)).page).toMatchObject({ description: 'وصف الإدارة', liveTag: null, tags: ['مجاني'] });
    await admin.patch(`/v1/admin/tracks/${steady.id}`).send({ page: null }).expect(204);
    expect((await publicTrack(steady.name)).page.description).toContain('للمبتدئات');
  });

  it('asks for the starting point only on a track set to offer it, and refuses review days out of order', async () => {
    const tracks = (await admin.get('/v1/admin/tracks').expect(200)).body as { id: string; code: string; startChoice: boolean }[];
    const stabilization = tracks.find(({ code }) => code === 'stabilization')!;
    expect(stabilization.startChoice).toBe(true);
    const student = await register(t, newPhone());
    const choose = async () =>
      ((await t.http().patch('/v1/me').set({ Authorization: `Bearer ${student.accessToken}` }).send({ track: { trackId: 'stabilization', trackStart: 'fatiha' } }).expect(200)).body as { trackStart: string | null }).trackStart;
    expect(await choose()).toBe('fatiha');
    await admin.patch(`/v1/admin/tracks/${stabilization.id}`).send({ startChoice: false }).expect(204);
    expect(await choose()).toBeNull();
    await admin.patch(`/v1/admin/tracks/${stabilization.id}`).send({ startChoice: true, reviewIntervals: [2, 5, 20] }).expect(204);
    await admin.patch(`/v1/admin/tracks/${stabilization.id}`).send({ reviewIntervals: [5, 5] }).expect(400);
  }, 60_000);
});
