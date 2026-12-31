import { describe, expect, it } from 'vitest';
import { hijriDateTime, hijriDay, hijriPeriod } from './hijri.js';

const day = (value: string) => new Date(`${value}T00:00:00Z`);

describe('Hijri dates', () => {
  it('writes a calendar day in Umm al-Qura', () => {
    expect(hijriDay(day('2027-01-18'))).toBe('الاثنين، 10 شعبان');
  });

  it('writes one day, or a period', () => {
    expect(hijriPeriod(day('2027-01-18'), day('2027-01-18'))).toBe('يوم الاثنين، 10 شعبان');
    expect(hijriPeriod(day('2027-01-01'), day('2027-01-17'))).toBe('من الجمعة، 23 رجب إلى الأحد، 9 شعبان');
  });

  it('follows the clock of the zone, also past midnight', () => {
    expect(hijriDateTime(new Date('2027-01-17T22:30:00Z'), 'Asia/Riyadh')).toMatch(/^الاثنين، 10 شعبان.*1:30/);
    expect(hijriDateTime(new Date('2027-01-17T22:30:00Z'), 'UTC')).toMatch(/^الأحد، 9 شعبان.*10:30/);
  });
});
