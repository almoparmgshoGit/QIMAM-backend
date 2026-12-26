import { describe, expect, it, vi } from 'vitest';
import { NotificationsService } from './notifications.service.js';

const NOW = new Date('2026-12-26T18:00:00Z');
const EVERY_DAY = [0, 1, 2, 3, 4, 5, 6];

/** A service over a stand-in database, where the first plan's student was deleted after the plans were read. */
function serviceWith(wirdDays: number[]) {
  const student = { timeZone: 'Asia/Riyadh', reminderMinutes: 0, dayCompletions: [] };
  const plan = (studentId: string, of: typeof student | null) => ({ studentId, templateId: 't', template: { wirdDays }, student: of, logs: [] });
  const prisma = {
    studentPlan: { findMany: () => Promise.resolve([plan('deleted', null), plan('kept', student)]) },
    circleMembership: { findMany: () => Promise.resolve([]) },
    planPause: { findMany: () => Promise.resolve([]) },
  };
  const service = new NotificationsService(prisma as never, {} as never, {} as never);
  const send = vi.spyOn(service, 'send').mockImplementation((ids) => Promise.resolve(ids.length));
  return { service, send };
}

describe('reminders while a student deletes her account', () => {
  it('still sends the wird reminder to the others', async () => {
    const { service, send } = serviceWith(EVERY_DAY);
    expect(await service.sendWirdReminders(NOW)).toBe(1);
    expect(send).toHaveBeenCalledWith(['kept'], expect.objectContaining({ type: 'DAILY_WIRD' }));
  });

  it('still sends the review reminder to the others', async () => {
    const { service, send } = serviceWith([]);
    expect(await service.sendReviewReminders(NOW)).toBe(1);
    expect(send).toHaveBeenCalledWith(['kept'], expect.objectContaining({ type: 'WEEKLY_REVIEW' }));
  });
});
