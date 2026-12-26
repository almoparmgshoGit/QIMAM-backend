import { riyadhDate, riyadhDayStart } from './staff-api.js';

const MINUTE_MS = 60 * 1000;
const DAY_MINUTES = 24 * 60;

/** HH:MM from 00:00 to 11:59: the program's day begins at midnight or in the morning after it. */
export const PROGRAM_DAY_STARTS_AT_PATTERN = /^(0\d|1[01]):[0-5]\d$/;

/** Kept in memory so any code can ask for the day at once. SettingsService sets it at startup and on every save. */
let startMinutes = 0;

export function setProgramDayStart(startsAt: string): void {
  const [hours, minutes] = startsAt.split(':').map(Number);
  startMinutes = hours * 60 + minutes;
}

/** Minutes after midnight, Riyadh time, at which the program's day begins. */
export const programDayStartMinutes = (): number => startMinutes;

/** The moment moved back by the day's start, so its calendar date is the program's day. */
export const toProgramDay = (now = new Date()): Date => new Date(now.getTime() - startMinutes * MINUTE_MS);

/**
 * The day a student's wird, review and attendance are for now, as a date-only value. Until the hour the administration
 * set, it is still the day before: with 04:00, a review done at 02:00 on Tuesday is Monday's.
 */
export const programDate = (now = new Date()): Date => riyadhDate(toProgramDay(now));

/** Minutes since the midnight the program's day is named after. Past 24 hours in the part that runs after midnight. */
export const minutesIntoProgramDate = (now = new Date()): number =>
  Math.floor((now.getTime() - riyadhDayStart(toProgramDay(now)).getTime()) / MINUTE_MS);

/** How long after the program's day begins a time of day (minutes after midnight) comes. */
export const minutesAfterDayStart = (timeOfDay: number): number => (timeOfDay - startMinutes + DAY_MINUTES) % DAY_MINUTES;
