import { describe, expect, it } from 'vitest';
import { classTimes, openableTime, teacherTakesClass, type WeeklyClass, weeklyClassesOf, weeklyClassesSchema } from './weekly-classes.js';

const make = (changes: Partial<WeeklyClass> = {}): WeeklyClass => ({
  id: 'a', title: '', day: 0, from: '20:00', minutes: 60, section: null, teacherId: null, ...changes,
});
// 2026-12-27 is a Sunday. Riyadh is three hours ahead of UTC.
const at = (riyadh: string) => new Date(`${riyadh}:00+03:00`);
const starts = (classes: WeeklyClass[], now: string) => classTimes(classes, at(now)).map(({ startsAt }) => startsAt.toISOString());

describe('classTimes', () => {
  it('gives the next time of each class, soonest first', () => {
    const classes = [make({ id: 'b', day: 2, from: '16:00' }), make()];
    expect(starts(classes, '2026-12-26T10:00')).toEqual(['2026-12-27T17:00:00.000Z', '2026-12-29T13:00:00.000Z']);
  });

  it('keeps a class until its hour ends, then gives next week', () => {
    expect(starts([make()], '2026-12-27T20:59')[0]).toBe('2026-12-27T17:00:00.000Z');
    expect(starts([make()], '2026-12-27T21:00')).toEqual(['2027-01-03T17:00:00.000Z']);
  });

  it('keeps a class that crosses midnight', () => {
    expect(starts([make({ from: '23:30' })], '2026-12-28T00:10')[0]).toBe('2026-12-27T20:30:00.000Z');
  });
});

describe('openableTime', () => {
  it('opens from ten minutes before until the end', () => {
    expect(openableTime(make(), at('2026-12-27T19:49'))).toBeNull();
    expect(openableTime(make(), at('2026-12-27T19:50'))).not.toBeNull();
    expect(openableTime(make(), at('2026-12-27T20:59'))).not.toBeNull();
    expect(openableTime(make(), at('2026-12-27T21:00'))).toBeNull();
  });
});

describe('teacherTakesClass', () => {
  const huda = { id: 't1', fullName: 'هدى', section: 'WOMEN' as const };
  const ali = { id: 't2', fullName: 'علي', section: 'MEN' as const };
  it('gives an assigned class to its teacher only', () => {
    expect(teacherTakesClass(make({ teacherId: 't1' }), huda, [huda, ali])).toBe(true);
    expect(teacherTakesClass(make({ teacherId: 't1' }), ali, [huda, ali])).toBe(false);
  });
  it('opens a class to its section when nobody is assigned, or she no longer corrects the track', () => {
    expect(teacherTakesClass(make({ section: 'WOMEN' }), ali, [huda, ali])).toBe(false);
    expect(teacherTakesClass(make({ teacherId: 'gone' }), ali, [huda, ali])).toBe(true);
  });
});

it('reads saved classes in the week order and leaves out what is malformed', () => {
  expect(weeklyClassesOf([make({ id: 'x', day: 3 }), { id: 'bad' }, make()]).map(({ id }) => id)).toEqual(['a', 'x']);
  expect(weeklyClassesOf(null)).toEqual([]);
  expect(weeklyClassesSchema.safeParse([make(), make()]).success).toBe(false);
});
