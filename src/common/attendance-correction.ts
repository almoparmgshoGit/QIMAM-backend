import { riyadhDate } from './staff-api.js';

const DAY_MS = 24 * 60 * 60 * 1000;

/** How far back the administration can correct a day's attendance, today included. */
export const ATTENDANCE_CORRECTION_DAYS = 90;

/**
 * The day a correction is for, as a date-only value, or why it can't be corrected: a day still to come, or one
 * older than the correction period. `date` is YYYY-MM-DD in Riyadh's calendar, already checked as a date.
 */
export function correctionDay(date: string, now = new Date()): { day: Date } | { error: 'future' | 'too_old' } {
  const day = new Date(`${date}T00:00:00Z`);
  const today = riyadhDate(now);
  if (day > today) return { error: 'future' };
  if (today.getTime() - day.getTime() >= ATTENDANCE_CORRECTION_DAYS * DAY_MS) return { error: 'too_old' };
  return { day };
}

/** What a day's record holds besides its attendance. */
export interface DayRecord {
  surah: number | null;
  score: unknown;
  comment: string | null;
  segmentStatus: string | null;
  liveSessionId: string | null;
}

/**
 * How clearing a day's attendance treats its record. A row that is only the day's attendance goes. One that also
 * holds a recitation, as older records may, keeps the recitation and stops being the day's attendance.
 */
export function clearingAction(row: DayRecord): 'delete' | 'detach' {
  const recited = row.surah !== null || row.score !== null || row.comment !== null || row.segmentStatus !== null || row.liveSessionId !== null;
  return recited ? 'detach' : 'delete';
}
