import argon2 from 'argon2';
import request from 'supertest';
import { randomId } from '../src/common/ids.js';
import { createTestApp, finishWirdSteps, keepStaffSignedIn, newPhone, nextWirdDay, register, type TestApp, trackIdOf } from './helpers.js';

const ORIGIN = 'http://localhost:3000';
const PASSWORD = 'Sturdy-Pass-9271-xyz';
type Agent = ReturnType<typeof request.agent>;

const uniqueEmail = () => `${randomId().replace(/[^A-Za-z0-9]/g, 'x').toLowerCase()}@qimam.test`;
const inHours = (hours: number) => new Date(Date.now() + hours * 3_600_000).toISOString();

interface ExamSession {
  id: string;
  stage: number;
  status: string;
  retake: boolean;
  scheduledAt: string | null;
  examiner: { id: string } | null;
  result: { score: number; passed: boolean } | null;
}
interface StudentExams {
  mode: string;
  holdsBack: boolean;
  exams: (ExamSession & { canBook: boolean; slots: { id: string }[] })[];
  history: { stage: number; passed: boolean }[];
}

describe('stage exams', () => {
  let t: TestApp;
  let admin: Agent;
  /** Supervisor A's id: the teachers here are assigned to her. */
  let supervisorAId: string;
  let supervisorA: Agent;
  let supervisorB: Agent;
  const agent = (): Agent => request.agent(t.app.getHttpServer()).set('Origin', ORIGIN);
  const bearer = (token: string) => ({ Authorization: `Bearer ${token}` });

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
    if (role === 'SUPERVISOR') return { id: created.staff.id, client: await enroll(email) };
    const client = agent();
    await client.post('/v1/staff/auth/login').send({ identifier: email, password: PASSWORD }).expect(200);
    return { id: created.staff.id, client };
  }

  /**
   * A circle of a teacher of supervisor A with one student, on a surah-by-surah track of An-Nisa then Al-Ma'ida, so her
   * first unit finishes the first seventh. No surah gates, so only the stage exam can hold her back.
   */
  async function classroom(mode: 'OFF' | 'REQUIRED' | 'BLOCKING') {
    const teacher = await newStaff('TEACHER', supervisorAId);
    const { id: circleId } = (
      await supervisorA.post('/v1/supervisor/circles').send({ name: `حلقة ${randomId().slice(0, 6)}`, teacherId: teacher.id, trackId: await trackIdOf(t) }).expect(201)
    ).body as { id: string };
    const reg = await register(t, newPhone(), 'women');
    const { id: studentId } = (await t.http().get('/v1/me').set(bearer(reg.accessToken)).expect(200)).body as { id: string };
    await supervisorA.post(`/v1/supervisor/circles/${circleId}/students`).send({ studentId }).expect(204);

    const { body } = await admin
      .post('/v1/admin/tracks')
      .send({ kind: 'MEMORIZATION', name: `مسار ${randomId().slice(0, 6)}`, audience: 'اختبار', durationMonths: 1, memorizationOrder: 'FORWARD', dailyUnit: 'SURAH', wirdDays: [0, 1, 2, 3, 4, 5, 6], consolidationDays: 0 })
      .expect(201);
    const { id: templateId } = body as { id: string };
    await admin.patch(`/v1/admin/gate-rules/tracks/${templateId}`).send({ mode: 'PAUSED' }).expect(204);
    await admin.patch(`/v1/admin/gate-rules/tracks/${templateId}/stage-exam`).send({ mode }).expect(204);
    await t.prisma.studentPlan.update({ where: { studentId }, data: { templateId, surahOrder: [4, 5], completedUnits: 0 } });
    return { teacher, circleId, student: { id: studentId, token: reg.accessToken } };
  }

  const complete = async (token: string) => {
    await nextWirdDay(t, token);
    await finishWirdSteps(t, token);
    return t.http().post('/v1/me/wird/complete').set(bearer(token));
  };
  const examsOf = async (token: string) => (await t.http().get('/v1/me/stage-exams').set(bearer(token)).expect(200)).body as StudentExams;
  const examinerList = async (client: Agent) => ((await client.get('/v1/teacher/stage-exam-sessions').expect(200)).body as { items: ExamSession[] }).items;
  /** Adds the first seventh's first three surahs, each with `mistakes` memorization mistakes, and records the result. */
  const scoreExam = async (client: Agent, sessionId: string, mistakes: number) => {
    const base = `/v1/teacher/stage-exam-sessions/${sessionId}`;
    for (const [surah, toAyah] of [[1, 7], [2, 20], [3, 10]]) {
      const { id } = (await client.post(`${base}/items`).send({ surah, fromAyah: 1, toAyah }).expect(201)).body as { id: string };
      for (let index = 0; index < mistakes; index++) await client.post(`${base}/items/${id}/marks`).send({ kind: 'HIFZ' }).expect(201);
    }
    return (await client.post(`${base}/result`).send({ note: null }).expect(201)).body as { score: number; passed: boolean };
  };
  const settle = (scheduling: 'TEACHER' | 'SUPERVISOR' | 'STUDENT', division: 'SURAHS' | 'PAGES' = 'SURAHS') =>
    admin.put('/v1/admin/settings/stage-exam').send({ division, scheduling }).expect(204);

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
    supervisorA = a.client;
    supervisorAId = a.id;
    supervisorB = (await newStaff('SUPERVISOR')).client;
  }, 180_000);
  afterAll(async () => {
    // The files share one schema, so the settings go back to their defaults.
    await t.prisma.appSetting.deleteMany({ where: { key: 'stageExam' } });
    await t.app.close();
  });

  it('opens an exam when a seventh is finished, tells the examiner and the supervisor, and holds a blocking track back', async () => {
    await settle('TEACHER');
    const room = await classroom('BLOCKING');
    expect((await complete(room.student.token)).status).toBe(204);

    const [opened] = await examinerList(room.teacher.client);
    expect(opened).toMatchObject({ stage: 1, status: 'WAITING', retake: false, examiner: { id: room.teacher.id } });
    const overseen = (await supervisorA.get('/v1/stage-exams').expect(200)).body as { items: { id: string }[] };
    expect(overseen.items.map(({ id }) => id)).toContain(opened.id);
    const outside = (await supervisorB.get('/v1/stage-exams').expect(200)).body as { items: { id: string }[] };
    expect(outside.items.map(({ id }) => id)).not.toContain(opened.id);

    const notified = await t.prisma.notification.findMany({ where: { dedupeKey: `stage-exam-open:${opened.id}` }, select: { userId: true } });
    expect(notified.map(({ userId }) => userId)).toEqual(expect.arrayContaining([room.student.id, room.teacher.id]));
    expect(notified.length).toBeGreaterThanOrEqual(3);

    // New memorization waits for the exam.
    const held = await complete(room.student.token);
    expect(held.status).toBe(409);
    expect(held.body).toMatchObject({ code: 'stage_exam_pending' });
    expect(await examsOf(room.student.token)).toMatchObject({ mode: 'BLOCKING', holdsBack: true });

    // The examiner sets the time, examines, and a failing score opens a retake.
    await room.teacher.client.patch(`/v1/teacher/stage-exam-sessions/${opened.id}/schedule`).send({ scheduledAt: inHours(2) }).expect(200);
    await room.teacher.client.post(`/v1/teacher/stage-exam-sessions/${opened.id}/start`).expect(204);
    await t.http().post(`/v1/me/stage-exams/${opened.id}/voice-ticket`).set(bearer(room.student.token)).expect(200);
    // Three surahs of the first seventh, each with five memorization mistakes: 15 of 30, below the pass score.
    const result = await scoreExam(room.teacher.client, opened.id, 5);
    expect(result).toMatchObject({ score: 15, maxScore: 30, passed: false });
    await room.teacher.client.post(`/v1/teacher/stage-exam-sessions/${opened.id}/result`).send({}).expect(409);

    const [retake] = await examinerList(room.teacher.client);
    expect(retake).toMatchObject({ stage: 1, status: 'WAITING', retake: true });
    expect((await complete(room.student.token)).status).toBe(409);

    // The supervisor gives the retake to another teacher, of the student's own section only.
    // A man can't be her teacher, so she doesn't reach him; the administration, who does, is refused for the section.
    const man = await newStaff('TEACHER', undefined, 'MEN');
    await supervisorA.put(`/v1/stage-exams/${retake.id}/arrangement`).send({ examinerId: man.id, scheduledAt: null }).expect(404);
    expect((await admin.put(`/v1/stage-exams/${retake.id}/arrangement`).send({ examinerId: man.id, scheduledAt: null }).expect(409)).body).toMatchObject({ code: 'section_mismatch' });
    const other = await newStaff('TEACHER', supervisorAId);
    await supervisorB.put(`/v1/stage-exams/${retake.id}/arrangement`).send({ examinerId: other.id, scheduledAt: null }).expect(404);
    const moved = (await supervisorA.put(`/v1/stage-exams/${retake.id}/arrangement`).send({ examinerId: other.id, scheduledAt: inHours(3) }).expect(200)).body as ExamSession;
    expect(moved).toMatchObject({ status: 'SCHEDULED', examiner: { id: other.id } });
    expect(await examinerList(room.teacher.client)).toHaveLength(0);

    await other.client.post(`/v1/teacher/stage-exam-sessions/${retake.id}/start`).expect(204);
    expect(await scoreExam(other.client, retake.id, 0)).toMatchObject({ score: 30, maxScore: 30, passed: true });

    const after = await examsOf(room.student.token);
    expect(after).toMatchObject({ holdsBack: false, exams: [] });
    expect(after.history.map(({ passed }) => passed)).toEqual([true, false]);
    expect((await complete(room.student.token)).status).toBe(204);
  }, 240_000);

  it('lets the student book one of the examiner\'s times when the settings say so', async () => {
    await settle('STUDENT');
    const room = await classroom('REQUIRED');
    expect((await complete(room.student.token)).status).toBe(204);
    const [exam] = (await examsOf(room.student.token)).exams;
    expect(exam).toMatchObject({ canBook: true, slots: [] });

    // Only the student picks the time.
    await room.teacher.client.patch(`/v1/teacher/stage-exam-sessions/${exam.id}/schedule`).send({ scheduledAt: inHours(2) }).expect(409);

    const slot = (await room.teacher.client.post('/v1/teacher/admission/slots').send({ startsAt: inHours(5) }).expect(201)).body as { id: string };
    expect((await examsOf(room.student.token)).exams[0].slots.map(({ id }) => id)).toEqual([slot.id]);
    const booked = (await t.http().post(`/v1/me/stage-exams/${exam.id}/book`).set(bearer(room.student.token)).send({ slotId: slot.id }).expect(200)).body as ExamSession;
    expect(booked.status).toBe('SCHEDULED');

    // A booked time is no longer free, for admission tests either, and can't be removed.
    const slots = (await room.teacher.client.get('/v1/teacher/admission/slots').expect(200)).body as { id: string; bookedFor: string | null }[];
    expect(slots.find(({ id }) => id === slot.id)).toMatchObject({ bookedFor: 'STAGE_EXAM' });
    await room.teacher.client.delete(`/v1/teacher/admission/slots/${slot.id}`).expect(409);

    // Not holding back: the next surah goes on.
    expect((await complete(room.student.token)).status).toBe(204);

    // Cancelling frees the time again.
    await supervisorA.post(`/v1/stage-exams/${exam.id}/cancel`).expect(204);
    await room.teacher.client.delete(`/v1/teacher/admission/slots/${slot.id}`).expect(204);
  });

  it('scores each surah from its mistakes, by the settings, and keeps the rules with the result', async () => {
    await admin
      .put('/v1/admin/settings/stage-exam')
      .send({ division: 'SURAHS', scheduling: 'TEACHER', deductions: { HIFZ: 1, PROMPT: 0.5, HESITATION: 0.25, TAJWEED: 0.25 }, minSurahs: 2, passScore: 7 })
      .expect(204);
    const room = await classroom('REQUIRED');
    expect((await complete(room.student.token)).status).toBe(204);
    const [exam] = await examinerList(room.teacher.client);
    const base = `/v1/teacher/stage-exam-sessions/${exam.id}`;

    // Nothing is scored before the exam starts.
    await room.teacher.client.post(`${base}/items`).send({ surah: 1, fromAyah: 1, toAyah: 7 }).expect(409);
    await room.teacher.client.post(`${base}/start`).expect(204);

    // Only the seventh being tested, and only real ayahs.
    expect((await room.teacher.client.post(`${base}/items`).send({ surah: 18, fromAyah: 1, toAyah: 10 }).expect(409)).body).toMatchObject({ code: 'outside_seventh' });
    await room.teacher.client.post(`${base}/items`).send({ surah: 1, fromAyah: 1, toAyah: 8 }).expect(400);

    const fatiha = (await room.teacher.client.post(`${base}/items`).send({ surah: 1, fromAyah: 1, toAyah: 7 }).expect(201)).body as { id: string; score: number };
    expect(fatiha.score).toBe(10);
    await room.teacher.client.post(`${base}/result`).send({}).expect(409);

    const baqarah = (await room.teacher.client.post(`${base}/items`).send({ surah: 2, fromAyah: 1, toAyah: 30 }).expect(201)).body as { id: string };
    for (const kind of ['HIFZ', 'HIFZ', 'PROMPT', 'HESITATION', 'TAJWEED']) {
      await room.teacher.client.post(`${base}/items/${baqarah.id}/marks`).send({ kind, note: 'الآية 5' }).expect(201);
    }
    // A mistake recorded by mistake is undone.
    const extra = (await room.teacher.client.post(`${base}/items/${fatiha.id}/marks`).send({ kind: 'HIFZ' }).expect(201)).body as { id: string };
    await room.teacher.client.delete(`${base}/marks/${extra.id}`).expect(204);

    const sheet = (await room.teacher.client.get(base).expect(200)).body as { items: { score: number; counts: Record<string, number> }[]; running: { score: number } };
    // Al-Baqarah: 10 - 2 - 0.5 - 0.25 - 0.25 = 7. With Al-Fatiha's 10 that is 17 of 20.
    expect(sheet.items.map(({ score }) => score)).toEqual([10, 7]);
    expect(sheet.items[1].counts).toEqual({ HIFZ: 2, PROMPT: 1, HESITATION: 1, TAJWEED: 1 });
    expect(sheet.running).toMatchObject({ score: 17, maxScore: 20, passed: true });

    // The examiner can't set the score.
    await room.teacher.client.post(`${base}/result`).send({ score: 10 }).expect(400);
    expect((await room.teacher.client.post(`${base}/result`).send({ note: 'أحسنتِ' }).expect(201)).body).toMatchObject({ score: 17, maxScore: 20, passed: true });
    // Everyone told of the result reads the same total.
    const notices = await t.prisma.notification.findMany({ where: { dedupeKey: { startsWith: 'stage-exam' }, body: { contains: '17 من' } }, select: { body: true } });
    expect(notices.length).toBeGreaterThanOrEqual(2);
    expect(notices.every(({ body }) => body.includes('17 من 20'))).toBe(true);
    await room.teacher.client.post(`${base}/items`).send({ surah: 3, fromAyah: 1, toAyah: 5 }).expect(409);

    // Changing the settings later leaves the recorded result as it was.
    await settle('TEACHER');
    const kept = (await supervisorA.get(`/v1/stage-exams/${exam.id}`).expect(200)).body as { rules: { minSurahs: number }; items: { score: number }[]; result: { score: number } };
    expect(kept).toMatchObject({ rules: { minSurahs: 2 }, result: { score: 17, maxScore: 20 } });
    const [history] = (await examsOf(room.student.token)).history as unknown as { score: number; note: string; items: { surahName: string; score: number }[] }[];
    expect(history).toMatchObject({ score: 17, maxScore: 20, note: 'أحسنتِ', items: [{ surahName: 'الفاتحة', score: 10 }, { score: 7 }] });
  }, 240_000);

  it('is out of the total the administration sets, live and by hand', async () => {
    const rules = { division: 'SURAHS', scheduling: 'TEACHER', deductions: { HIFZ: 1, PROMPT: 0.5, HESITATION: 0.25, TAJWEED: 0.25 }, minSurahs: 2 };
    const save = (body: object) => admin.put('/v1/admin/settings/stage-exam').send({ ...rules, ...body });
    // The pass score can't be above what the exam is out of.
    await save({ totalScore: 50, passScore: 51 }).expect(400);
    await save({ totalScore: null, passScore: 11 }).expect(400);
    await save({ totalScore: 100, passScore: 80 }).expect(204);
    try {
      const room = await classroom('REQUIRED');
      expect((await complete(room.student.token)).status).toBe(204);
      const [exam] = await examinerList(room.teacher.client);
      const base = `/v1/teacher/stage-exam-sessions/${exam.id}`;
      await room.teacher.client.post(`${base}/start`).expect(204);
      await room.teacher.client.post(`${base}/items`).send({ surah: 1, fromAyah: 1, toAyah: 7 }).expect(201);
      const { id } = (await room.teacher.client.post(`${base}/items`).send({ surah: 2, fromAyah: 1, toAyah: 30 }).expect(201)).body as { id: string };
      for (let mistake = 0; mistake < 5; mistake++) await room.teacher.client.post(`${base}/items/${id}/marks`).send({ kind: 'HIFZ' }).expect(201);
      // 15 of 20 is 75 of 100.
      expect((await room.teacher.client.post(`${base}/result`).send({}).expect(201)).body).toMatchObject({ score: 75, maxScore: 100, passed: false });

      const byHand = (body: object) => room.teacher.client.post('/v1/teacher/stage-exams').send({ studentId: room.student.id, stage: 1, ...body });
      expect((await byHand({ score: 101 }).expect(400)).body).toMatchObject({ code: 'score_above_total' });
      // A page opened before the total was set still counts by surahs.
      expect((await byHand({ score: 45, surahs: 5 }).expect(409)).body).toMatchObject({ code: 'exam_total_changed' });
      expect((await byHand({ score: 79 }).expect(201)).body).toMatchObject({ passed: false });
      expect((await byHand({ score: 80 }).expect(201)).body).toMatchObject({ passed: true });
      expect((await room.teacher.client.get('/v1/teacher/stage-exams').expect(200)).body).toMatchObject({ passScore: 80, totalScore: 100, items: [{ score: 80, maxScore: 100 }, { score: 79 }, { score: 75, maxScore: 100 }] });

      // A new total leaves recorded results as they were.
      await save({ totalScore: 50, passScore: 25 }).expect(204);
      expect((await examsOf(room.student.token)).history[0]).toMatchObject({ score: 80, maxScore: 100, passed: true });
    } finally {
      await settle('TEACHER');
    }
  }, 240_000);

  it('lets the teacher correct or delete a result she entered by hand, and only that', async () => {
    const save = (passScore: number) =>
      admin
        .put('/v1/admin/settings/stage-exam')
        .send({ division: 'SURAHS', scheduling: 'TEACHER', deductions: { HIFZ: 1, PROMPT: 0.5, HESITATION: 0.25, TAJWEED: 0.25 }, minSurahs: 3, totalScore: null, passScore })
        .expect(204);
    await save(10);
    try {
      const room = await classroom('REQUIRED');
      const url = '/v1/teacher/stage-exams';
      const record = async (score: number) =>
        (await room.teacher.client.post(url).send({ studentId: room.student.id, stage: 2, surahs: 5, score }).expect(201)).body as { id: string; passed: boolean };
      const exam = await record(48);
      expect(exam.passed).toBe(false);

      // The pass score was wrong: saving the same score again decides by today's.
      await save(8);
      const edit = (id: string, body: object, client = room.teacher.client) => client.patch(`${url}/${id}`).send(body);
      expect((await edit(exam.id, { score: 48 }).expect(200)).body).toMatchObject({ passed: true });
      expect((await edit(exam.id, { score: 39 }).expect(200)).body).toMatchObject({ passed: false });
      expect((await edit(exam.id, { score: 51 }).expect(400)).body).toMatchObject({ code: 'score_above_total' });
      expect((await edit(exam.id, { score: 39, surahs: 4 }).expect(200)).body).toMatchObject({ passed: true });
      expect((await room.teacher.client.get(url).expect(200)).body).toMatchObject({ items: [{ id: exam.id, score: 39, maxScore: 40, passed: true, byHand: true }] });

      // Another teacher reaches neither.
      const other = await newStaff('TEACHER', supervisorAId);
      await edit(exam.id, { score: 1 }, other.client).expect(404);
      await other.client.delete(`${url}/${exam.id}`).expect(404);

      await room.teacher.client.delete(`${url}/${exam.id}`).expect(204);
      await room.teacher.client.delete(`${url}/${exam.id}`).expect(404);
      expect((await examsOf(room.student.token)).history).toEqual([]);
      expect(await t.prisma.notification.count({ where: { dedupeKey: `stage-exam:${exam.id}` } })).toBe(0);

      // A live exam's result stays as its sheet made it.
      expect((await complete(room.student.token)).status).toBe(204);
      const [live] = await examinerList(room.teacher.client);
      await room.teacher.client.post(`/v1/teacher/stage-exam-sessions/${live.id}/start`).expect(204);
      const { id } = (await scoreExam(room.teacher.client, live.id, 0)) as unknown as { id: string };
      expect((await edit(id, { score: 5 }).expect(409)).body).toMatchObject({ code: 'exam_result_from_sheet' });
      await room.teacher.client.delete(`${url}/${id}`).expect(409);
      expect((await room.teacher.client.get(url).expect(200)).body).toMatchObject({ items: [{ id, byHand: false }] });
    } finally {
      await settle('TEACHER');
    }
  }, 240_000);

  it('opens nothing on a track without stage exams', async () => {
    await settle('TEACHER');
    const room = await classroom('OFF');
    expect((await complete(room.student.token)).status).toBe(204);
    expect((await complete(room.student.token)).status).toBe(204);
    expect(await examsOf(room.student.token)).toMatchObject({ mode: 'OFF', exams: [] });
  });

  it('settles an open exam when the teacher records a pass by hand', async () => {
    await settle('TEACHER');
    const room = await classroom('BLOCKING');
    expect((await complete(room.student.token)).status).toBe(204);
    await room.teacher.client.post('/v1/teacher/stage-exams').send({ studentId: room.student.id, stage: 1, score: 9 }).expect(201);
    expect(await examsOf(room.student.token)).toMatchObject({ holdsBack: false, exams: [] });
  });
});
