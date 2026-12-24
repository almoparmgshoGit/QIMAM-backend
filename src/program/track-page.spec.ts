import { describe, expect, it } from 'vitest';
import { publicTrackPage, trackPageOf, trackPageSchema } from './track-page.js';

const track = { code: 'steady', page: null as unknown, kind: 'MEMORIZATION', recitationMode: 'LIVE', consolidationDays: 2, audience: 'الفئة' };

describe('the words of a track page', () => {
  it('keeps the original words until the administration saves its own', () => {
    expect(trackPageOf(track).description).toContain('للمبتدئات');
    const page = { ...trackPageOf(track), description: 'نص الإدارة' };
    expect(trackPageOf({ ...track, page }).description).toBe('نص الإدارة');
    expect(trackPageSchema.safeParse(trackPageOf({ code: 'advanced', page: null })).success).toBe(true);
  });

  it('fills in the consolidation days, and drops the row with none', () => {
    expect(publicTrackPage(track).afterRows[0].title).toBe('يومان للتثبيت والتفسير');
    expect(publicTrackPage({ ...track, consolidationDays: 0 }).afterRows).toHaveLength(1);
  });

  it('shows the online tag on tracks that recite online only, never on a correction track', () => {
    expect(publicTrackPage(track).liveTag).toBe('تسميع مباشر · للطالبات');
    expect(publicTrackPage({ ...track, recitationMode: 'RECORDING' }).liveTag).toBeNull();
    expect(publicTrackPage({ ...track, kind: 'CORRECTION' }).liveTag).toBeNull();
    expect(publicTrackPage({ ...track, page: { ...trackPageOf(track), liveTag: '' } }).liveTag).toBeNull();
  });

  it('describes a track with no words of its own by its audience', () => {
    expect(publicTrackPage({ ...track, code: 'other' }).description).toBe('الفئة');
  });
});
