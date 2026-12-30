import { programDate, programDayStartMinutes } from './program-day.js';
import { riyadhDate } from './staff-api.js';

const MINUTE_MS = 60 * 1000;
const HOUR_MS = 60 * MINUTE_MS;
const DAY_MS = 24 * HOUR_MS;
// Riyadh keeps UTC+3 all year.
const RIYADH_OFFSET_MS = 3 * HOUR_MS;

export interface AttendanceWindowSetting {
  enabled: boolean;
  /** HH:MM, Riyadh time. */
  opensAt: string;
  hours: number;
}

export interface AttendanceWindow {
  enabled: boolean;
  /** Always true when the administration set no window. */
  open: boolean;
  /** The day attendance taken now is for: the day the open window opened on, otherwise the program's day. */
  day: Date;
  /** The open window's times, or the next one's while closed. Null with no window. */
  opensAt: Date | null;
  closesAt: Date | null;
}

/** When the window opens on a day, a date-only value. */
function openingOn(day: Date, opensAt: string): Date {
  const [hours, minutes] = opensAt.split(':').map(Number);
  return new Date(day.getTime() + (hours * 60 + minutes) * MINUTE_MS - RIYADH_OFFSET_MS);
}

/**
 * Where the daily attendance window stands at a moment. A window that opened on day D records D, even once it has
 * run past midnight, so a day's sheet is the same sheet from its opening to its closing.
 */
export function attendanceWindow(setting: AttendanceWindowSetting, now = new Date()): AttendanceWindow {
  const today = riyadhDate(now);
  if (!setting.enabled) return { enabled: false, open: true, day: programDate(now), opensAt: null, closesAt: null };

  const length = setting.hours * HOUR_MS;
  // Today's window, then yesterday's in case it is still running. At most 24 hours long, the two never overlap.
  for (const day of [today, new Date(today.getTime() - DAY_MS)]) {
    const opens = openingOn(day, setting.opensAt);
    if (now >= opens && now.getTime() < opens.getTime() + length) {
      return { enabled: true, open: true, day, opensAt: opens, closesAt: new Date(opens.getTime() + length) };
    }
  }
  const todays = openingOn(today, setting.opensAt);
  const next = todays > now ? todays : openingOn(new Date(today.getTime() + DAY_MS), setting.opensAt);
  return { enabled: true, open: false, day: programDate(now), opensAt: next, closesAt: new Date(next.getTime() + length) };
}

/**
 * The latest day whose attendance taking has closed by `now`: its window's end, or with no window, the start of
 * the program's next day. What wasn't recorded for it by then is an absence.
 */
export function lastClosedDay(setting: AttendanceWindowSetting, now = new Date()): Date {
  const today = riyadhDate(now);
  if (!setting.enabled) return new Date(programDate(now).getTime() - DAY_MS);
  const length = setting.hours * HOUR_MS;
  for (const day of [today, new Date(today.getTime() - DAY_MS)]) {
    if (openingOn(day, setting.opensAt).getTime() + length <= now.getTime()) return day;
  }
  return new Date(today.getTime() - 2 * DAY_MS);
}

/** A circle's day runs until this, after midnight, unless its teacher or the administration sets another time. */
export const DEFAULT_ATTENDANCE_ENDS_AT = '01:00';

/** HH:MM from 00:00 to 05:59: a circle's day ends after midnight, never before it. */
export const ATTENDANCE_ENDS_AT_PATTERN = /^0[0-5]:[0-5]\d$/;

function minutesOf(time: string): number {
  const [hours, minutes] = time.split(':').map(Number);
  return hours * 60 + minutes;
}

/**
 * The day a moment's automatic attendance is for, in a circle whose day runs until `endsAt` after midnight: from
 * midnight to `endsAt` still belongs to the day before. It never ends before the program's own day does, or a student
 * would be absent for a day whose wird is still open.
 */
export function circleAttendanceDay(endsAt: string, now = new Date()): Date {
  return riyadhDate(new Date(now.getTime() - Math.max(minutesOf(endsAt), programDayStartMinutes()) * MINUTE_MS));
}

/** The moments a circle's day runs between, its end left out: what circleAttendanceDay puts on `day`. */
export function circleDayBounds(endsAt: string, day: Date): { gte: Date; lt: Date } {
  const begins = day.getTime() - RIYADH_OFFSET_MS + Math.max(minutesOf(endsAt), programDayStartMinutes()) * MINUTE_MS;
  return { gte: new Date(begins), lt: new Date(begins + DAY_MS) };
}

/** The latest day of a circle whose attendance has ended by `now`. */
export function circleLastClosedDay(endsAt: string, now = new Date()): Date {
  return new Date(circleAttendanceDay(endsAt, now).getTime() - DAY_MS);
}
