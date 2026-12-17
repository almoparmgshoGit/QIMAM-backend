import { describe, expect, it, vi } from 'vitest';
import type { StaffActor } from '../auth/staff.decorators.js';
import { idSchema } from '../common/staff-api.js';
import { guestJoinSchema } from './tadabbur-lessons.schemas.js';
import { isLessonGuest, LESSON_GUEST_PREFIX, TadabburLessonsService } from './tadabbur-lessons.service.js';

const admin = {
  id: 'a'.repeat(32),
  role: 'ADMIN',
  permissions: [],
} as unknown as StaffActor;

const lessonRow = (changes: Record<string, unknown> = {}) => ({
  id: 'l'.repeat(32),
  surah: 2,
  trackTemplateId: 't'.repeat(32),
  section: 'WOMEN',
  title: 'درس تدبر سورة البقرة',
  mode: 'LIVE',
  link: null,
  sheikhId: 's'.repeat(32),
  guestSheikhName: null,
  scheduledAt: new Date('2026-12-12T18:00:00Z'),
  durationMinutes: 60,
  status: 'LIVE',
  startedAt: null,
  endedAt: null,
  track: { name: 'المسار الأول' },
  sheikh: { id: 's'.repeat(32), fullName: 'الشيخة فاطمة', role: 'TEACHER' },
  hosts: [],
  ...changes,
});

const setup = (row: Record<string, unknown> | null) => {
  const prisma = {
    tadabburLesson: {
      findUnique: vi.fn().mockResolvedValue(row),
      update: vi.fn().mockResolvedValue({}),
    },
  };
  const audit = { record: vi.fn().mockResolvedValue(undefined) };
  const livekit = {
    enabled: true,
    ticket: vi.fn(async (_room: string, person: { id: string; name: string; role: string }) => ({
      url: 'wss://voice',
      token: `jwt-${person.id}`,
    })),
    studentsInRoom: vi.fn().mockResolvedValue(['b'.repeat(32), `${LESSON_GUEST_PREFIX}${'x'.repeat(26)}`]),
    remove: vi.fn().mockResolvedValue(undefined),
  };
  const service = new TadabburLessonsService(prisma as never, audit as never, {} as never, livekit as never, { settleGates: vi.fn() } as never);
  return { service, prisma, audit, livekit };
};

describe('guestJoinSchema', () => {
  it('trims the name and takes out direction marks and control characters', () => {
    expect(guestJoinSchema.parse({ name: '  د. أحمد   الزائر ‮ ' })).toEqual({
      name: 'د. أحمد الزائر',
    });
    expect(guestJoinSchema.parse({ name: 'ولي\u0007أمر' })).toEqual({
      name: 'ولي أمر',
    });
  });

  it('refuses a name shorter than 2 or longer than 60 characters, and anything else in the body', () => {
    expect(guestJoinSchema.safeParse({ name: ' أ ' }).success).toBe(false);
    expect(guestJoinSchema.safeParse({ name: '‏‏' }).success).toBe(false);
    expect(guestJoinSchema.safeParse({ name: 'ب'.repeat(61) }).success).toBe(false);
    expect(guestJoinSchema.safeParse({ name: 'ب'.repeat(60) }).success).toBe(true);
    expect(guestJoinSchema.safeParse({ name: 'ضيف', role: 'SHEIKH' }).success).toBe(false);
  });
});

describe('lesson guests', () => {
  it('enters an open room as a listener, under an identity of its own that the student routes accept', async () => {
    const { service, livekit } = setup(lessonRow());
    const ticket = await service.guestJoin('g'.repeat(32), 'ضيف كريم');
    const [room, person] = livekit.ticket.mock.calls[0];
    expect(room).toBe(`tadabbur-${'l'.repeat(32)}`);
    expect(person.role).toBe('STUDENT');
    expect(person.name).toBe('ضيف كريم');
    expect(isLessonGuest(person.id)).toBe(true);
    expect(idSchema.safeParse(person.id).success).toBe(true);
    expect(ticket.title).toBe('درس تدبر سورة البقرة');

    await service.guestJoin('g'.repeat(32), 'ضيف كريم');
    expect(livekit.ticket.mock.calls[1][1].id).not.toBe(person.id);
  });

  it('never opens the room: before it starts, and after it ends, the link lets nobody in', async () => {
    for (const [status, code] of [
      ['SCHEDULED', 'lesson_not_started'],
      ['ENDED', 'lesson_over'],
      ['CANCELLED', 'lesson_over'],
    ]) {
      const { service, livekit, prisma } = setup(lessonRow({ status }));
      await expect(service.guestJoin('g'.repeat(32), 'ضيف')).rejects.toMatchObject({ response: { code } });
      expect(livekit.ticket).not.toHaveBeenCalled();
      expect(prisma.tadabburLesson.update).not.toHaveBeenCalled();
    }
  });

  it('finds nothing by a renewed link or for a lesson on a meeting link', async () => {
    await expect(setup(null).service.guestLink('g'.repeat(32))).rejects.toMatchObject({ response: { code: 'guest_link_not_found' } });
    await expect(setup(lessonRow({ mode: 'LINK' })).service.guestJoin('g'.repeat(32), 'ضيف')).rejects.toMatchObject({
      response: { code: 'guest_link_not_found' },
    });
  });

  it('shows the lesson and its sheikh, whether of the staff or a guest, and nothing of its students', async () => {
    const staffSheikh = await setup(lessonRow({ status: 'SCHEDULED' })).service.guestLink('g'.repeat(32));
    expect(staffSheikh).toMatchObject({
      sheikhName: 'الشيخة فاطمة',
      canEnter: false,
      section: 'WOMEN',
    });
    expect(staffSheikh).not.toHaveProperty('id');

    const guestSheikh = await setup(
      lessonRow({
        sheikhId: null,
        sheikh: null,
        guestSheikhName: 'الشيخ الضيف',
      }),
    ).service.guestLink('g'.repeat(32));
    expect(guestSheikh).toMatchObject({
      sheikhName: 'الشيخ الضيف',
      canEnter: true,
    });
  });
});

describe("the guests' link", () => {
  it('is made the first time and recorded, with nobody to take out of the room', async () => {
    const { service, prisma, audit, livekit } = setup({
      mode: 'LIVE',
      status: 'SCHEDULED',
      guestToken: null,
    });
    const { guestToken } = await service.renewGuestLink(admin, 'l'.repeat(32));
    expect(guestToken).toMatch(/^[A-Za-z0-9_-]{32}$/);
    expect(prisma.tadabburLesson.update).toHaveBeenCalledWith({
      where: { id: 'l'.repeat(32) },
      data: { guestToken },
    });
    expect(audit.record).toHaveBeenCalledWith(
      admin,
      'tadabbur.lesson_guest_link',
      { type: 'tadabbur_lesson', id: 'l'.repeat(32) },
      { renewed: false },
    );
    expect(livekit.remove).not.toHaveBeenCalled();
  });

  it('made anew in a live lesson, takes out the guests who came by the old one and no student', async () => {
    const { service, audit, livekit } = setup({
      mode: 'LIVE',
      status: 'LIVE',
      guestToken: 'o'.repeat(32),
    });
    const { guestToken } = await service.renewGuestLink(admin, 'l'.repeat(32));
    expect(guestToken).not.toBe('o'.repeat(32));
    expect(livekit.remove).toHaveBeenCalledTimes(1);
    expect(livekit.remove).toHaveBeenCalledWith(`tadabbur-${'l'.repeat(32)}`, `${LESSON_GUEST_PREFIX}${'x'.repeat(26)}`);
    expect(audit.record.mock.calls[0][3]).toEqual({ renewed: true });
  });

  it('belongs only to a lesson in the app room that is not over', async () => {
    await expect(
      setup({
        mode: 'LINK',
        status: 'SCHEDULED',
        guestToken: null,
      }).service.renewGuestLink(admin, 'l'.repeat(32)),
    ).rejects.toMatchObject({
      response: { code: 'not_a_live_lesson' },
    });
    await expect(
      setup({
        mode: 'LIVE',
        status: 'ENDED',
        guestToken: null,
      }).service.renewGuestLink(admin, 'l'.repeat(32)),
    ).rejects.toMatchObject({
      response: { code: 'lesson_over' },
    });
  });
});
