import { describe, expect, it } from 'vitest';
import { attendanceStanding } from './attendance-standing.js';

describe('attendanceStanding', () => {
  it.each([
    [{}, 'no_record'],
    [{ EXCUSED: 3 }, 'no_record'],
    [{ PRESENT: 1 }, 'regular'],
    [{ PRESENT: 4, LATE: 2, ABSENT: 1 }, 'regular'],
    [{ ABSENT: 1 }, 'intermittent'],
    [{ PRESENT: 1, ABSENT: 1 }, 'intermittent'],
    [{ PRESENT: 5, ABSENT: 2 }, 'intermittent'],
    [{ PRESENT: 4, ABSENT: 3 }, 'repeated'],
    [{ PRESENT: 1, ABSENT: 3, EXCUSED: 2 }, 'repeated'],
  ] as const)('%o is %s', (counts, expected) => {
    expect(attendanceStanding(counts)).toBe(expected);
  });
});
