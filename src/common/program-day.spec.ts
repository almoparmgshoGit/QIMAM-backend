import { afterEach, describe, expect, it } from 'vitest';
import { programClock } from '../program/notifications.service.js';
import { attendanceWindow, circleAttendanceDay, circleLastClosedDay } from './attendance-window.js';
import { minutesAfterDayStart, minutesIntoProgramDate, PROGRAM_DAY_STARTS_AT_PATTERN, programDate, setProgramDayStart } from './program-day.js';

const iso = (day: Date) => day.toISOString().slice(0, 10);
// Riyadh is UTC+3: these are 00:30, 03:59 and 04:00 on the 22nd there.
const HALF_PAST_MIDNIGHT = new Date('2026-12-21T21:30:00Z');
const BEFORE_FOUR = new Date('2026-12-22T00:59:00Z');
const FOUR = new Date('2026-12-22T01:00:00Z');

afterEach(() => setProgramDayStart('00:00'));

describe("the program's day", () => {
  it('turns at midnight when set to midnight', () => {
    expect(iso(programDate(HALF_PAST_MIDNIGHT))).toBe('2026-12-22');
  });

  it('stays the day before until its hour', () => {
    setProgramDayStart('04:00');
    expect(iso(programDate(HALF_PAST_MIDNIGHT))).toBe('2026-12-21');
    expect(iso(programDate(BEFORE_FOUR))).toBe('2026-12-21');
    expect(iso(programDate(FOUR))).toBe('2026-12-22');
  });

  it("keeps a circle's attendance open as long as the day's wird", () => {
    setProgramDayStart('04:00');
    expect(iso(circleAttendanceDay('01:00', BEFORE_FOUR))).toBe('2026-12-21');
    expect(iso(circleLastClosedDay('01:00', BEFORE_FOUR))).toBe('2026-12-20');
    expect(iso(circleLastClosedDay('01:00', FOUR))).toBe('2026-12-21');
    // A circle that ends later keeps its own time.
    expect(iso(circleAttendanceDay('05:00', FOUR))).toBe('2026-12-21');
  });

  it('dates attendance with no open window by the program day', () => {
    setProgramDayStart('04:00');
    expect(iso(attendanceWindow({ enabled: false, opensAt: '06:00', hours: 20 }, BEFORE_FOUR).day)).toBe('2026-12-21');
    expect(iso(attendanceWindow({ enabled: true, opensAt: '04:00', hours: 21 }, BEFORE_FOUR).day)).toBe('2026-12-21');
  });

  it('counts deadlines and reminders from the day they belong to', () => {
    setProgramDayStart('04:00');
    expect(minutesIntoProgramDate(BEFORE_FOUR)).toBe(27 * 60 + 59);
    expect(minutesIntoProgramDate(FOUR)).toBe(4 * 60);
    expect(minutesAfterDayStart(21 * 60)).toBe(17 * 60);
    expect(minutesAfterDayStart(2 * 60)).toBe(22 * 60);
    const clock = programClock('Asia/Riyadh', HALF_PAST_MIDNIGHT);
    expect(clock.date).toBe('2026-12-21');
    expect(clock.weekday).toBe(1);
    expect(clock.minutes).toBe(20 * 60 + 30);
    expect(clock.dayStart.toISOString()).toBe('2026-12-21T01:00:00.000Z');
  });

  it('begins at midnight or in the morning only', () => {
    expect(PROGRAM_DAY_STARTS_AT_PATTERN.test('04:00')).toBe(true);
    expect(PROGRAM_DAY_STARTS_AT_PATTERN.test('11:59')).toBe(true);
    expect(PROGRAM_DAY_STARTS_AT_PATTERN.test('12:00')).toBe(false);
  });
});
