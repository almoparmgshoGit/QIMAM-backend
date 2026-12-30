import type { AddressInfo } from 'node:net';
import argon2 from 'argon2';
import request from 'supertest';
import { WebSocket } from 'ws';
import { WIRD_DONE_TITLE } from '../src/common/attendance-present.js';
import { randomId } from '../src/common/ids.js';
import { programDate, programDayStartMinutes } from '../src/common/program-day.js';
import { AutoAbsenceService } from '../src/program/auto-absence.service.js';
import { createTestApp, register, type TestApp, trackIdOf } from './helpers.js';

const ORIGIN = 'http://localhost:3000';
const PASSWORD = 'Sturdy-Pass-9271-xyz';
type Agent = ReturnType<typeof request.agent>;
type Message = { type: string; [key: string]: unknown };

const uniqueEmail = () => `${randomId().replace(/[^A-Za-z0-9]/g, 'x').toLowerCase()}@qimam.test`;

/** A socket whose messages can be awaited one at a time, in order. */
class Client {
  private readonly queue: Message[] = [];
  private waiting: ((message: Message) => void) | null = null;
  readonly closed: Promise<number>;

  constructor(readonly socket: WebSocket) {
    socket.on('message', (raw) => {
      const message = JSON.parse(raw.toString()) as Message;
      if (this.waiting) {
        this.waiting(message);
        this.waiting = null;
      } else {
        this.queue.push(message);
      }
    });
    this.closed = new Promise((resolve) => socket.on('close', resolve));
  }

  next(): Promise<Message> {
    const queued = this.queue.shift();
    if (queued) return Promise.resolve(queued);
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error('no message arrived')), 5000);
      this.waiting = (message) => {
        clearTimeout(timer);
        resolve(message);
      };
    });
  }

  send(message: object): void {
    this.socket.send(JSON.stringify(message));
  }
}

describe('sessions, attendance, certificates', () => {
  let t: TestApp;
  let admin: Agent;
  /** The supervisor every teacher here is assigned to. */
  let supervisorId: string | undefined;
  let supervisor: Agent;
  let port: number;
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
    const { id: circleId } = (await supervisor.post('/v1/supervisor/circles').send({ name: `حلقة ${randomId().slice(0, 6)}`, teacherId: teacher.id, trackId: await trackIdOf(t) }).expect(201)).body as { id: string };
    const student = await newStudent();
    await supervisor.post(`/v1/supervisor/circles/${circleId}/students`).send({ studentId: student.id }).expect(204);
    return { teacher, circleId, student };
  }

  async function newSession(room: Awaited<ReturnType<typeof classroom>>) {
    const { body } = await room.teacher.client
      .post('/v1/teacher/sessions')
      .send({ kind: 'RECITATION', title: 'سورة الملك كاملة', studentId: room.student.id, scheduledAt: new Date(Date.now() + 60_000).toISOString() })
      .expect(201);
    return (body as { id: string }).id;
  }

  const connect = () =>
    new Promise<Client>((resolve, reject) => {
      const socket = new WebSocket(`ws://127.0.0.1:${port}/v1/voice`);
      const client = new Client(socket);
      socket.once('open', () => resolve(client));
      socket.once('error', reject);
    });

  const studentTicket = (token: string, id: string) => t.http().post(`/v1/me/sessions/${id}/voice-ticket`).set(bearer(token));

  /** Both sides in the room, in the order a real call usually happens. */
  async function liveCall() {
    const room = await classroom();
    const id = await newSession(room);
    await room.teacher.client.post(`/v1/teacher/sessions/${id}/start`).expect(200);
    const teacherTicket = (await room.teacher.client.post(`/v1/teacher/sessions/${id}/voice-ticket`).expect(200)).body as { ticket: string };
    const teacher = await connect();
    teacher.send({ type: 'join', ticket: teacherTicket.ticket });
    // The teacher's copies name the student they concern, since an isma room holds many.
    expect(await teacher.next()).toEqual({ type: 'joined', role: 'TEACHER', peerPresent: false, peerMuted: false, peers: [] });

    const ticket = (await studentTicket(room.student.accessToken, id).expect(200)).body as { ticket: string };
    const student = await connect();
    student.send({ type: 'join', ticket: ticket.ticket });
    expect(await student.next()).toEqual({ type: 'joined', role: 'STUDENT', peerPresent: true, peerMuted: false });
    expect(await teacher.next()).toEqual({ type: 'peer-joined', peerId: room.student.id });
    return { room, id, teacher, student, usedTicket: ticket.ticket };
  }

  beforeAll(async () => {
    t = await createTestApp();
    await t.app.listen(0);
    port = (t.app.getHttpServer().address() as AddressInfo).port;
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

  describe('attendance sheet', () => {
    it('lists the circle for today, keeps one record per day, and the student sees it', async () => {
      const room = await classroom();
      const sheet = async () =>
        (await room.teacher.client.get('/v1/teacher/attendance').expect(200)).body as {
          circles: { id: string; students: { id: string; attendance: string | null }[] }[];
        };
      expect((await sheet()).circles[0].students).toEqual([expect.objectContaining({ id: room.student.id, attendance: null })]);

      const save = (attendance: string) =>
        room.teacher.client.post('/v1/teacher/attendance/sheet').send({ entries: [{ studentId: room.student.id, attendance }] });
      await save('LATE').expect(200);
      await save('EXCUSED').expect(200);
      expect((await sheet()).circles[0].students[0].attendance).toBe('EXCUSED');
      expect(await t.prisma.evaluation.count({ where: { studentId: room.student.id, title: 'حضور' } })).toBe(1);

      // The form for one student corrects the same day's record instead of adding another.
      await room.teacher.client.post('/v1/teacher/attendance').send({ studentId: room.student.id, attendance: 'PRESENT' }).expect(201);
      expect(await t.prisma.evaluation.count({ where: { studentId: room.student.id, title: 'حضور' } })).toBe(1);

      const circle = (await t.http().get('/v1/me/circle').set(bearer(room.student.accessToken)).expect(200)).body as { todayAttendance: string };
      expect(circle.todayAttendance).toBe('PRESENT');
    });

    it('keeps a present she earned after the teacher\'s page loaded, unless the teacher saw it', async () => {
      const room = await classroom();
      const studentId = room.student.id;
      const { circleId } = (await t.prisma.circleMembership.findFirstOrThrow({ where: { studentId, leftAt: null } }));
      await t.prisma.evaluation.create({
        data: { studentId, circleId, title: WIRD_DONE_TITLE, attendance: 'PRESENT', attendanceOn: programDate() },
      });
      const save = (entry: Record<string, unknown>) =>
        room.teacher.client.post('/v1/teacher/attendance/sheet').send({ entries: [{ studentId, attendance: 'ABSENT', ...entry }] }).expect(200);
      const today = () => t.prisma.evaluation.findFirstOrThrow({ where: { studentId, attendanceOn: programDate() } });

      // The page showed her unmarked, and an older page says nothing: either way the wird's present stays.
      expect((await save({ seen: null })).body).toEqual({ kept: [studentId] });
      expect((await save({})).body).toEqual({ kept: [studentId] });
      expect((await today()).attendance).toBe('PRESENT');

      // The teacher saw her present and still chose absent: that is hers to decide.
      expect((await save({ seen: 'PRESENT' })).body).toEqual({ kept: [] });
      expect((await today()).attendance).toBe('ABSENT');
    });

    it('records an absence by itself only on a wird day the circle met, and never for a student who did something', async () => {
      const room = await classroom();
      const { circleId } = room;
      const ids = [room.student.id];
      for (let index = 0; index < 5; index++) {
        const { id } = await newStudent();
        await supervisor.post(`/v1/supervisor/circles/${circleId}/students`).send({ studentId: id }).expect(204);
        ids.push(id);
      }
      const [idle, worked, recorded, examined, marked, reviewed] = ids;
      const templates = await t.prisma.studentPlan.findMany({ where: { studentId: { in: ids } }, select: { id: true, studentId: true, template: { select: { wirdDays: true } } } });
      expect(templates).toHaveLength(6);
      expect(templates[0].template.wirdDays).toEqual([0, 1, 2, 3, 4]);
      await t.prisma.circle.update({ where: { id: circleId }, data: { recitationMode: 'LIVE' } });

      // A coming Wednesday, so the plans have begun whatever day the test runs.
      const DAY = 86_400_000;
      const wednesday = new Date(programDate().getTime() + ((3 - programDate().getUTCDay() + 7) % 7 || 7) * DAY);
      const on = (offset: number) => new Date(wednesday.getTime() + offset * DAY);
      /** Four in the afternoon in Riyadh. */
      const afternoon = (offset: number) => new Date(on(offset).getTime() + 13 * 3_600_000);
      const absences = async () =>
        (await t.prisma.evaluation.findMany({ where: { circleId, attendance: 'ABSENT' }, select: { studentId: true, attendanceOn: true } })).map(
          ({ studentId, attendanceOn }) => `${studentId}@${(attendanceOn!.getTime() - wednesday.getTime()) / DAY}`,
        );
      const service = t.app.get(AutoAbsenceService);
      // The first run marks where the circle begins.
      await service.settleClosedDays(afternoon(0));

      // Wednesday: the circle met.
      const session = { circleId, teacherId: room.teacher.id, title: 'إسماع', kind: 'ISMA' as const, status: 'COMPLETED' as const };
      await t.prisma.liveSession.create({ data: { ...session, scheduledAt: afternoon(0), startedAt: afternoon(0) } });
      await t.prisma.wirdLog.create({ data: { planId: templates.find(({ studentId }) => studentId === worked)!.id, unitIndex: 0, source: 'STUDENT', doneOn: on(0) } });
      await t.prisma.recitationRecording.create({
        data: { studentId: recorded, circleId, title: 'تسجيل', surah: 1, fromAyah: 1, toAyah: 7, durationMs: 1000, mimeType: 'audio/mp4', sizeBytes: 10, createdAt: afternoon(0) },
      });
      await t.prisma.stageExam.create({ data: { studentId: examined, circleId, stage: 1, score: 5, passed: false, createdAt: afternoon(0) } });
      await t.prisma.evaluation.create({ data: { studentId: marked, circleId, title: 'حضور', attendance: 'EXCUSED', attendanceOn: on(0) } });
      await t.prisma.dayCompletion.create({ data: { studentId: reviewed, doneOn: on(0), kind: 'REVIEW' } });
      // A session with one student, or one of Friday's, doesn't make the circle meet on Thursday.
      await t.prisma.liveSession.create({ data: { ...session, kind: 'RECITATION', studentId: idle, scheduledAt: afternoon(1), startedAt: afternoon(1) } });
      await t.prisma.liveSession.create({ data: { ...session, scheduledAt: afternoon(2), startedAt: afternoon(2) } });
      await service.settleClosedDays(afternoon(1));
      expect(await absences()).toEqual([`${idle}@0`]);

      // Thursday without a session, then Friday and Saturday, which are nobody's wird day.
      for (const offset of [2, 3, 4]) await service.settleClosedDays(afternoon(offset));
      expect(await absences()).toEqual([`${idle}@0`]);

      // Sunday, in a circle that recites by recording: the wird is what is asked, session or not.
      await t.prisma.circle.update({ where: { id: circleId }, data: { recitationMode: 'RECORDING' } });
      await service.settleClosedDays(afternoon(5));
      expect((await absences()).sort()).toEqual([`${idle}@0`, ...ids.map((id) => `${id}@4`)].sort());
      // Running again adds nothing.
      await service.settleClosedDays(afternoon(5));
      expect(await absences()).toHaveLength(7);
      await t.prisma.circle.update({ where: { id: circleId }, data: { archivedAt: new Date() } });
      await t.prisma.appSetting.deleteMany({ where: { key: 'attendance.autoAbsentByCircle' } });
    });

    it('records no absence by itself for a student on leave, and still does for the others', async () => {
      const room = await classroom();
      const mate = await newStudent();
      await supervisor.post(`/v1/supervisor/circles/${room.circleId}/students`).send({ studentId: mate.id }).expect(204);
      await t.prisma.circle.update({ where: { id: room.circleId }, data: { recitationMode: 'RECORDING' } });
      const DAY = 86_400_000;
      const monday = new Date(programDate().getTime() + ((1 - programDate().getUTCDay() + 7) % 7 || 7) * DAY);
      const key = (offset: number) => new Date(monday.getTime() + offset * DAY).toISOString().slice(0, 10);
      const afternoon = (offset: number) => new Date(monday.getTime() + offset * DAY + 13 * 3_600_000);
      await room.teacher.client.post(`/v1/teacher/students/${room.student.id}/leave`).send({ startsOn: key(0), endsOn: key(1), reason: 'سفر' }).expect(201);
      const service = t.app.get(AutoAbsenceService);
      for (const offset of [0, 1, 2, 3]) await service.settleClosedDays(afternoon(offset));
      const absences = await t.prisma.evaluation.findMany({ where: { circleId: room.circleId, attendance: 'ABSENT' }, select: { studentId: true, attendanceOn: true } });
      const daysOf = (id: string) => absences.filter(({ studentId }) => studentId === id).map(({ attendanceOn }) => attendanceOn!.toISOString().slice(0, 10)).sort();
      expect(daysOf(room.student.id)).toEqual([key(2)]);
      expect(daysOf(mate.id)).toEqual([key(0), key(1), key(2)]);
      await t.prisma.circle.update({ where: { id: room.circleId }, data: { archivedAt: new Date() } });
      await t.prisma.appSetting.deleteMany({ where: { key: 'attendance.autoAbsentByCircle' } });
    });

    it('counts a stage exam entered by hand as presence, without undoing an absence the teacher marked', async () => {
      const room = await classroom();
      const mark = async () => (await t.prisma.evaluation.findFirst({ where: { studentId: room.student.id, attendanceOn: programDate() }, select: { attendance: true } }))?.attendance;
      const exam = () => room.teacher.client.post('/v1/teacher/stage-exams').send({ studentId: room.student.id, stage: 1, score: 9 }).expect(201);
      await exam();
      expect(await mark()).toBe('PRESENT');
      await t.prisma.evaluation.updateMany({ where: { studentId: room.student.id, attendanceOn: programDate() }, data: { attendance: 'ABSENT' } });
      await exam();
      expect(await mark()).toBe('ABSENT');
    });

    it('saves nothing when any student is outside the teacher\'s circles', async () => {
      const mine = await classroom();
      const other = await classroom();
      await mine.teacher.client
        .post('/v1/teacher/attendance/sheet')
        .send({ entries: [{ studentId: mine.student.id, attendance: 'PRESENT' }, { studentId: other.student.id, attendance: 'ABSENT' }] })
        .expect(404);
      expect(await t.prisma.evaluation.count({ where: { studentId: { in: [mine.student.id, other.student.id] } } })).toBe(0);
      await mine.teacher.client
        .post('/v1/teacher/attendance/sheet')
        .send({ entries: [{ studentId: mine.student.id, attendance: 'PRESENT' }, { studentId: mine.student.id, attendance: 'ABSENT' }] })
        .expect(400);
    });

    it("begins the program's day at the hour the administration sets", async () => {
      const before = (await admin.get('/v1/admin/settings').expect(200)).body.programDay;
      expect(before).toEqual({ startsAt: '04:00' });
      await admin.put('/v1/admin/settings/program-day').send({ startsAt: '12:00' }).expect(400);
      try {
        await admin.put('/v1/admin/settings/program-day').send({ startsAt: '05:30' }).expect(204);
        expect((await admin.get('/v1/admin/settings').expect(200)).body.programDay).toEqual({ startsAt: '05:30' });
        expect(programDayStartMinutes()).toBe(330);
      } finally {
        await admin.put('/v1/admin/settings/program-day').send(before).expect(204);
      }
    });

    it('takes the teacher\'s marks only while the administration\'s window is open', async () => {
      const room = await classroom();
      // HH:MM in Riyadh (UTC+3), some hours from now.
      const riyadhTime = (hoursFromNow: number) => new Date(Date.now() + (3 + hoursFromNow) * 3_600_000).toISOString().slice(11, 16);
      const window = async () =>
        ((await room.teacher.client.get('/v1/teacher/attendance').expect(200)).body as { window: { enabled: boolean; open: boolean; opensAt: string | null } }).window;
      const entries = [{ studentId: room.student.id, attendance: 'PRESENT' }];
      try {
        await admin.put('/v1/admin/settings/attendance').send({ enabled: true, opensAt: riyadhTime(2), hours: 1 }).expect(204);
        expect(await window()).toMatchObject({ enabled: true, open: false });
        const closed = await room.teacher.client.post('/v1/teacher/attendance/sheet').send({ entries }).expect(409);
        expect((closed.body as { code: string }).code).toBe('attendance_closed');
        await room.teacher.client.post('/v1/teacher/attendance').send(entries[0]).expect(409);
        expect(await t.prisma.evaluation.count({ where: { studentId: room.student.id } })).toBe(0);

        await admin.put('/v1/admin/settings/attendance').send({ enabled: true, opensAt: riyadhTime(-1), hours: 3 }).expect(204);
        expect(await window()).toMatchObject({ enabled: true, open: true });
        await room.teacher.client.post('/v1/teacher/attendance/sheet').send({ entries }).expect(200);
        await admin.put('/v1/admin/settings/attendance').send({ enabled: true, opensAt: '6:00', hours: 20 }).expect(400);
      } finally {
        await admin.put('/v1/admin/settings/attendance').send({ enabled: false, opensAt: '06:00', hours: 20 }).expect(204);
      }
      expect(await window()).toEqual({ enabled: false, open: true, opensAt: null, closesAt: null });
    });

    it('marks a student present as she comes into a session\'s room, keeping what the teacher marked', async () => {
      type Sheet = { circles: { students: { id: string; attendance: string | null; enteredAt: string | null }[] }[] };
      const own = async (teacher: Agent, studentId: string) =>
        ((await teacher.get('/v1/teacher/attendance').expect(200)).body as Sheet).circles.flatMap(({ students }) => students).find(({ id }) => id === studentId)!;
      // Coming in is recorded beside the call, so it may land a moment later.
      const settled = async (teacher: Agent, studentId: string) => {
        for (let tries = 0; tries < 30; tries++) {
          const row = await own(teacher, studentId);
          if (row.attendance) return row;
          await new Promise((resolve) => setTimeout(resolve, 100));
        }
        return own(teacher, studentId);
      };

      const { room, teacher, student } = await liveCall();
      const entered = await settled(room.teacher.client, room.student.id);
      expect(entered).toMatchObject({ attendance: 'PRESENT', enteredAt: expect.any(String) });

      // A mark she made before the student came in stays.
      const marked = await classroom();
      await marked.teacher.client.post('/v1/teacher/attendance').send({ studentId: marked.student.id, attendance: 'LATE' }).expect(201);
      const id = await newSession(marked);
      await marked.teacher.client.post(`/v1/teacher/sessions/${id}/start`).expect(200);
      const ticket = (await studentTicket(marked.student.accessToken, id).expect(200)).body as { ticket: string };
      const socket = await connect();
      socket.send({ type: 'join', ticket: ticket.ticket });
      expect(await socket.next()).toMatchObject({ type: 'joined' });
      await new Promise((resolve) => setTimeout(resolve, 300));
      expect(await own(marked.teacher.client, marked.student.id)).toMatchObject({ attendance: 'LATE', enteredAt: null });

      teacher.socket.close();
      student.socket.close();
      socket.socket.close();
    });
  });

  describe('حلقة الإسماع', () => {
    type Turn = {
      id: string;
      position: number;
      status: string;
      attendance: string | null;
      online: boolean;
      ahead: number;
      student: { id: string };
      marks: { id: string; kind: string; note: string | null }[];
      evaluation: { score: number } | null;
    };

    async function ismaRoom(entryMode: 'OPEN' | 'TURN') {
      const room = await classroom();
      const second = await newStudent();
      await supervisor.post(`/v1/supervisor/circles/${room.circleId}/students`).send({ studentId: second.id }).expect(204);
      const { body } = await room.teacher.client
        .post('/v1/teacher/sessions')
        .send({ kind: 'ISMA', title: 'إسماع جزء عم', entryMode, scheduledAt: new Date(Date.now() + 60_000).toISOString() })
        .expect(201);
      const id = (body as { id: string }).id;
      await room.teacher.client.post(`/v1/teacher/sessions/${id}/start`).expect(200);
      const turns = async () => ((await room.teacher.client.get(`/v1/teacher/sessions/${id}/isma`).expect(200)).body as { turns: Turn[] }).turns;
      return { ...room, second, id, turns };
    }

    it('runs the queue, the marks, attendance and evaluation from inside the session', async () => {
      const { teacher, student, second, id, circleId, turns } = await ismaRoom('OPEN');
      const base = `/v1/teacher/sessions/${id}/isma`;
      let queue = await turns();
      expect(queue.map(({ student: s }) => s.id)).toEqual([student.id, second.id]);
      expect(queue.map(({ ahead }) => ahead)).toEqual([0, 1]);
      // Each student heard her place when the session started.
      expect(await t.prisma.notification.count({ where: { userId: second.id, dedupeKey: `isma-start:${id}` } })).toBe(1);

      // The student sees her place from her circle.
      const circle = (await t.http().get('/v1/me/circle').set(bearer(second.accessToken)).expect(200)).body as {
        nextSession: { kind: string; isma: { entryMode: string; turn: { position: number; ahead: number } } };
      };
      expect(circle.nextSession).toMatchObject({ kind: 'ISMA', isma: { entryMode: 'OPEN', turn: { position: 2, ahead: 1 } } });

      // In the room: the teacher learns who came in, and the student where she stands.
      const teacherTicket = (await teacher.client.post(`/v1/teacher/sessions/${id}/voice-ticket`).expect(200)).body as { ticket: string };
      const teacherSocket = await connect();
      teacherSocket.send({ type: 'join', ticket: teacherTicket.ticket });
      expect(await teacherSocket.next()).toMatchObject({ type: 'joined', peers: [] });
      const ticket = (await studentTicket(second.accessToken, id).expect(200)).body as { ticket: string };
      const studentSocket = await connect();
      studentSocket.send({ type: 'join', ticket: ticket.ticket });
      expect(await studentSocket.next()).toMatchObject({ type: 'joined', peerPresent: true });
      expect(await teacherSocket.next()).toEqual({ type: 'peer-joined', peerId: second.id });
      expect(await studentSocket.next()).toEqual({ type: 'isma-state', state: { position: 2, ahead: 1, next: false, status: 'WAITING', entryMode: 'OPEN' } });
      queue = await turns();
      expect(queue[1]).toMatchObject({ online: true });

      // The teacher's signals reach only the student they name. A student can't name anyone.
      teacherSocket.send({ type: 'signal', to: second.id, data: { kind: 'offer', sdp: 'v=0' } });
      expect(await studentSocket.next()).toEqual({ type: 'signal', data: { kind: 'offer', sdp: 'v=0' } });

      // Moving her first tells her, on her phone and in the room.
      await teacher.client.put(`${base}/order`).send({ turnIds: [queue[1].id, queue[0].id] }).expect(204);
      expect(await studentSocket.next()).toMatchObject({ type: 'isma-notice', title: 'تغيّر ترتيب دورك في حلقة الإسماع' });
      expect(await studentSocket.next()).toEqual({ type: 'isma-state', state: { position: 1, ahead: 0, next: true, status: 'WAITING', entryMode: 'OPEN' } });
      await teacher.client.put(`${base}/order`).send({ turnIds: [queue[1].id] }).expect(400);

      queue = await turns();
      const mine = queue[0];
      await teacher.client.post(`${base}/turns/${mine.id}/activate`).expect(204);
      expect(await studentSocket.next()).toMatchObject({ type: 'isma-notice', title: 'حان دورك الآن في حلقة الإسماع' });
      expect(await studentSocket.next()).toEqual({ type: 'isma-state', state: { position: 1, ahead: 0, next: false, status: 'ACTIVE', entryMode: 'OPEN' } });

      // A mistake and a warning, each with its own note, and a slip of the finger undone.
      const mistake = (await teacher.client.post(`${base}/turns/${mine.id}/marks`).send({ kind: 'MISTAKE' }).expect(201)).body as { id: string };
      await teacher.client.patch(`${base}/marks/${mistake.id}`).send({ note: 'لحن جلي في الآية ٣' }).expect(204);
      const warning = (await teacher.client.post(`${base}/turns/${mine.id}/marks`).send({ kind: 'WARNING' }).expect(201)).body as { id: string };
      const extra = (await teacher.client.post(`${base}/turns/${mine.id}/marks`).send({ kind: 'MISTAKE' }).expect(201)).body as { id: string };
      await teacher.client.delete(`${base}/marks/${extra.id}`).expect(204);
      expect((await turns())[0].marks).toEqual([
        expect.objectContaining({ id: mistake.id, kind: 'MISTAKE', note: 'لحن جلي في الآية ٣' }),
        expect.objectContaining({ id: warning.id, kind: 'WARNING', note: null }),
      ]);

      // Attendance goes to the day's sheet at once.
      await teacher.client.put(`${base}/turns/${queue[1].id}/attendance`).send({ attendance: 'EXCUSED' }).expect(204);
      const sheet = (await teacher.client.get('/v1/teacher/attendance').expect(200)).body as {
        circles: { id: string; students: { id: string; attendance: string | null }[] }[];
      };
      expect(sheet.circles.find(({ id: c }) => c === circleId)!.students.find(({ id: s }) => s === student.id)!.attendance).toBe('EXCUSED');

      const evaluation = { surah: 78, fromAyah: 1, toAyah: 10, score: 9, segmentStatus: 'MASTERED', attendance: 'PRESENT', note: 'أحسنتِ' };
      await teacher.client.post(`${base}/turns/${mine.id}/evaluation`).send(evaluation).expect(201);
      await teacher.client.post(`${base}/turns/${mine.id}/evaluation`).send(evaluation).expect(409);
      expect((await turns())[0]).toMatchObject({ attendance: 'PRESENT', evaluation: { score: 9 } });

      // A reminder reaches only those still waiting, with what is left before each.
      expect((await teacher.client.post(`${base}/notify`).send({ kind: 'TURN_REMINDER' }).expect(201)).body).toEqual({ sent: 1 });
      const reminder = await t.prisma.notification.findFirstOrThrow({ where: { userId: student.id }, orderBy: { createdAt: 'desc' } });
      expect(reminder.title).toBe('دورك التالي في حلقة الإسماع');
      await teacher.client.post(`${base}/notify`).send({ kind: 'CUSTOM', studentId: second.id, body: 'افتحي المصحف على سورة النبأ' }).expect(201);
      expect(await studentSocket.next()).toMatchObject({ type: 'isma-notice', body: 'افتحي المصحف على سورة النبأ' });
      await teacher.client.post(`${base}/notify`).send({ kind: 'CUSTOM' }).expect(400);

      // Ending marks whoever came in present, and closes the room.
      await teacher.client.post(`/v1/teacher/sessions/${id}/end`).expect(200);
      expect(
        await t.prisma.ismaTurn.findMany({ where: { sessionId: id }, orderBy: { position: 'asc' }, select: { status: true, attendance: true } }),
      ).toEqual([
        { status: 'DONE', attendance: 'PRESENT' },
        { status: 'WAITING', attendance: 'EXCUSED' },
      ]);
      await Promise.all([teacherSocket.closed, studentSocket.closed]);
    });

    it('lets a student in for her turn only, when the teacher chose so', async () => {
      const { teacher, student, id, turns } = await ismaRoom('TURN');
      await studentTicket(student.accessToken, id).expect(403);
      const [first] = await turns();
      await teacher.client.post(`/v1/teacher/sessions/${id}/isma/turns/${first.id}/activate`).expect(204);
      await studentTicket(student.accessToken, id).expect(200);
      const stranger = await newStudent();
      await studentTicket(stranger.accessToken, id).expect(404);
    });

    it('keeps another teacher out of the queue', async () => {
      const { id } = await ismaRoom('OPEN');
      const other = await classroom();
      await other.teacher.client.get(`/v1/teacher/sessions/${id}/isma`).expect(404);
    });
  });

  describe('voice room', () => {
    it('gives a ticket only for the student\'s own session, once it has started', async () => {
      const room = await classroom();
      const id = await newSession(room);
      await studentTicket(room.student.accessToken, id).expect(409);
      await room.teacher.client.post(`/v1/teacher/sessions/${id}/voice-ticket`).expect(409);
      await room.teacher.client.post(`/v1/teacher/sessions/${id}/start`).expect(200);

      const stranger = await newStudent();
      await studentTicket(stranger.accessToken, id).expect(404);
      const otherTeacher = await newStaff('TEACHER');
      await otherTeacher.client.post(`/v1/teacher/sessions/${id}/voice-ticket`).expect(404);

      const { body } = await studentTicket(room.student.accessToken, id).expect(200);
      expect(body).toMatchObject({ ticket: expect.any(String), iceServers: [{ urls: expect.any(Array) }] });
    });

    it('carries the call setup between the two sides only, in the allowed direction', async () => {
      const { room, teacher, student } = await liveCall();

      teacher.send({ type: 'signal', data: { kind: 'offer', sdp: 'v=0 offer' } });
      expect(await student.next()).toEqual({ type: 'signal', data: { kind: 'offer', sdp: 'v=0 offer' } });
      student.send({ type: 'signal', data: { kind: 'answer', sdp: 'v=0 answer' } });
      expect(await teacher.next()).toEqual({ type: 'signal', data: { kind: 'answer', sdp: 'v=0 answer' }, peerId: room.student.id });
      student.send({ type: 'signal', data: { kind: 'ice', candidate: { candidate: 'x', sdpMid: '0', sdpMLineIndex: 0 } } });
      expect(await teacher.next()).toMatchObject({ type: 'signal', data: { kind: 'ice' } });

      student.send({ type: 'mute', muted: true });
      expect(await teacher.next()).toEqual({ type: 'peer-mute', muted: true, peerId: room.student.id });

      // Only the teacher offers. Anything else closes the connection, and the other side learns it left.
      student.send({ type: 'signal', data: { kind: 'offer', sdp: 'v=0' } });
      expect(await student.next()).toEqual({ type: 'error', code: 'invalid_message' });
      expect(await student.closed).toBe(4000);
      expect(await teacher.next()).toEqual({ type: 'peer-left', peerId: room.student.id });
      teacher.socket.close();
    });

    it('refuses a made-up, reused or malformed join', async () => {
      const made = await connect();
      made.send({ type: 'join', ticket: 'made-up' });
      expect(await made.next()).toEqual({ type: 'error', code: 'invalid_ticket' });

      const { teacher, student, usedTicket } = await liveCall();
      const again = await connect();
      again.send({ type: 'join', ticket: usedTicket });
      expect(await again.next()).toEqual({ type: 'error', code: 'invalid_ticket' });

      const garbage = await connect();
      garbage.socket.send('not json');
      expect(await garbage.next()).toEqual({ type: 'error', code: 'invalid_message' });

      const early = await connect();
      early.send({ type: 'mute', muted: true });
      expect(await early.next()).toEqual({ type: 'error', code: 'not_joined' });
      teacher.socket.close();
      student.socket.close();
    });

    it('ends for both sides when the teacher ends it, and nobody can come back', async () => {
      const { room, id, teacher, student } = await liveCall();
      await room.teacher.client.post(`/v1/teacher/sessions/${id}/end`).expect(200);
      expect(await teacher.next()).toEqual({ type: 'session-ended' });
      expect(await student.next()).toEqual({ type: 'session-ended' });
      await Promise.all([teacher.closed, student.closed]);
      await studentTicket(room.student.accessToken, id).expect(409);
    });

    it('lets a dropped student rejoin with a new ticket', async () => {
      const { room, id, teacher, student } = await liveCall();
      student.socket.close();
      expect(await teacher.next()).toEqual({ type: 'peer-left', peerId: room.student.id });

      const ticket = (await studentTicket(room.student.accessToken, id).expect(200)).body as { ticket: string };
      const back = await connect();
      back.send({ type: 'join', ticket: ticket.ticket });
      expect(await back.next()).toMatchObject({ type: 'joined', peerPresent: true });
      expect(await teacher.next()).toEqual({ type: 'peer-joined', peerId: room.student.id });
      teacher.socket.close();
      back.socket.close();
    });
  });

  it('tells the student when a session starts, and the alert opens the session', async () => {
    const room = await classroom();
    const id = await newSession(room);
    await room.teacher.client.post(`/v1/teacher/sessions/${id}/start`).expect(200);

    const list = async () =>
      (await t.http().get('/v1/me/notifications').set(bearer(room.student.accessToken)).expect(200)).body as { title: string; opens: string | null; readAt: string | null }[];
    const started = (await list()).find(({ title }) => title === 'بدأت جلستك الآن');
    expect(started).toMatchObject({ opens: 'session', readAt: null });

    await t.http().post('/v1/me/notifications/read-all').set(bearer(room.student.accessToken)).expect(204);
    expect((await list()).every(({ readAt }) => readAt !== null)).toBe(true);

    const circle = (await t.http().get('/v1/me/circle').set(bearer(room.student.accessToken)).expect(200)).body as { nextSession: object };
    expect(circle.nextSession).toMatchObject({ id, status: 'IN_PROGRESS', individual: true });
  });

  it('issues a certificate only for a finished track, with a date that doesn\'t move', async () => {
    const student = await newStudent();
    const board = async () =>
      (await t.http().get('/v1/me/badge-board').set(bearer(student.accessToken)).expect(200)).body as {
        certificate: { studentName: string; trackName: string; section: string; completedAt: string } | null;
      };
    expect((await board()).certificate).toBeNull();

    const completedAt = new Date('2026-01-15T10:00:00Z');
    await t.prisma.studentPlan.update({ where: { studentId: student.id }, data: { status: 'COMPLETED', completedAt } });
    expect((await board()).certificate).toEqual({
      studentName: 'نورة محمد العتيبي',
      trackName: 'مسار الحفظ المتأني',
      section: 'WOMEN',
      completedAt: completedAt.toISOString(),
    });
  });
});
