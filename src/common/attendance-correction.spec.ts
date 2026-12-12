import { describe, expect, it } from 'vitest';
import { clearingAction, correctionDay } from './attendance-correction.js';

const day = (date: string) => new Date(`${date}T00:00:00Z`);
// 22:30Z on the 12th is already the 13th in Riyadh.
const now = new Date('2026-12-12T22:30:00Z');
const pure = { surah: null, score: null, comment: null, segmentStatus: null, liveSessionId: null };

describe('correcting a day of attendance', () => {
  it("takes today in Riyadh's calendar and refuses the days after it", () => {
    expect(correctionDay('2026-12-13', now)).toEqual({ day: day('2026-12-13') });
    expect(correctionDay('2026-12-14', now)).toEqual({ error: 'future' });
  });

  it('goes back 90 days, today included', () => {
    expect(correctionDay('2026-09-15', now)).toEqual({ day: day('2026-09-15') });
    expect(correctionDay('2026-09-14', now)).toEqual({ error: 'too_old' });
  });

  it('removes a row that is only the day attendance', () => {
    expect(clearingAction(pure)).toBe('delete');
  });

  it('keeps a recitation that also holds the day', () => {
    expect(clearingAction({ ...pure, surah: 2, score: '8.5' })).toBe('detach');
    expect(clearingAction({ ...pure, comment: 'أحسنت' })).toBe('detach');
    expect(clearingAction({ ...pure, liveSessionId: 'x' })).toBe('detach');
  });
});
