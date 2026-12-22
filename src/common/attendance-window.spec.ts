import { describe, expect, it } from 'vitest';
import { attendanceWindow, circleAttendanceDay, circleLastClosedDay, lastClosedDay } from './attendance-window.js';

// Riyadh is UTC+3, so 06:00 there is 03:00Z.
const at = (iso: string) => new Date(iso);
const day = (date: string) => new Date(`${date}T00:00:00Z`);
const setting = { enabled: true, opensAt: '06:00', hours: 20 };

describe('the daily attendance window', () => {
  it('is always open, for the Riyadh calendar day, when the administration set none', () => {
    const window = attendanceWindow({ ...setting, enabled: false }, at('2026-12-12T22:30:00Z'));
    expect(window).toEqual({ enabled: false, open: true, day: day('2026-12-13'), opensAt: null, closesAt: null });
  });

  it('opens at its time and closes the given hours later', () => {
    expect(attendanceWindow(setting, at('2026-12-12T02:59:00Z')).open).toBe(false);
    const open = attendanceWindow(setting, at('2026-12-12T03:00:00Z'));
    expect(open).toEqual({
      enabled: true,
      open: true,
      day: day('2026-12-12'),
      opensAt: at('2026-12-12T03:00:00Z'),
      closesAt: at('2026-12-12T23:00:00Z'),
    });
  });

  it('records the day it opened on after midnight', () => {
    // 01:30 on the 13th in Riyadh, inside the window that opened at 06:00 on the 12th and closes at 02:00.
    const window = attendanceWindow(setting, at('2026-12-12T22:30:00Z'));
    expect(window.open).toBe(true);
    expect(window.day).toEqual(day('2026-12-12'));
    expect(window.closesAt).toEqual(at('2026-12-12T23:00:00Z'));
  });

  it('names the next opening while closed', () => {
    // 03:00 on the 13th in Riyadh: the 12th's window closed at 02:00, the 13th's opens at 06:00.
    const window = attendanceWindow(setting, at('2026-12-13T00:00:00Z'));
    expect(window).toMatchObject({ open: false, day: day('2026-12-13'), opensAt: at('2026-12-13T03:00:00Z') });

    // After a short window has closed the same day, the next one is tomorrow's.
    const evening = attendanceWindow({ ...setting, opensAt: '16:00', hours: 2 }, at('2026-12-12T17:00:00Z'));
    expect(evening).toMatchObject({ open: false, day: day('2026-12-12'), opensAt: at('2026-12-13T13:00:00Z') });
  });

  it('never closes when it lasts the whole day', () => {
    const allDay = { ...setting, hours: 24 };
    for (const iso of ['2026-12-12T02:59:00Z', '2026-12-12T03:00:00Z', '2026-12-12T23:59:00Z']) {
      expect(attendanceWindow(allDay, at(iso)).open).toBe(true);
    }
    // Before the 12th's opening, it is still the 11th's window.
    expect(attendanceWindow(allDay, at('2026-12-12T02:59:00Z')).day).toEqual(day('2026-12-11'));
  });
});

describe('the last day whose attendance closed', () => {
  // 06:00 for 20 hours: the 12th's window closes at 02:00 on the 13th in Riyadh, 23:00Z on the 12th.
  it('is a day only once its window has closed', () => {
    expect(lastClosedDay(setting, at('2026-12-12T22:59:00Z'))).toEqual(day('2026-12-11'));
    expect(lastClosedDay(setting, at('2026-12-12T23:00:00Z'))).toEqual(day('2026-12-12'));
    expect(lastClosedDay(setting, at('2026-12-13T12:00:00Z'))).toEqual(day('2026-12-12'));
  });

  it('is yesterday in Riyadh without a window', () => {
    expect(lastClosedDay({ ...setting, enabled: false }, at('2026-12-12T21:30:00Z'))).toEqual(day('2026-12-12'));
    expect(lastClosedDay({ ...setting, enabled: false }, at('2026-12-12T20:30:00Z'))).toEqual(day('2026-12-11'));
  });
});

describe('circleAttendanceDay', () => {
  // Riyadh is UTC+3: 21:30Z is 00:30 the next day there.
  it('keeps the minutes after midnight, up to the circle end, on the day before', () => {
    expect(circleAttendanceDay('01:00', new Date('2026-12-21T21:30:00Z')).toISOString().slice(0, 10)).toBe('2026-12-21');
  });

  it('moves to the new day once the circle end has passed', () => {
    expect(circleAttendanceDay('01:00', new Date('2026-12-21T22:00:00Z')).toISOString().slice(0, 10)).toBe('2026-12-22');
    expect(circleAttendanceDay('00:00', new Date('2026-12-21T21:30:00Z')).toISOString().slice(0, 10)).toBe('2026-12-22');
  });

  it('is the calendar day during the day', () => {
    expect(circleAttendanceDay('01:00', new Date('2026-12-22T10:00:00Z')).toISOString().slice(0, 10)).toBe('2026-12-22');
  });

  it('closes a day only at the circle end', () => {
    expect(circleLastClosedDay('01:00', new Date('2026-12-21T21:59:00Z')).toISOString().slice(0, 10)).toBe('2026-12-20');
    expect(circleLastClosedDay('01:00', new Date('2026-12-21T22:00:00Z')).toISOString().slice(0, 10)).toBe('2026-12-21');
  });
});
