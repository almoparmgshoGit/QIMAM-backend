import type { AttendanceStatus } from '../generated/prisma/enums.js';

/** How a student has been attending lately. Apart from her plan: a student who attends daily may still owe portions. */
export type AttendanceStanding = 'regular' | 'intermittent' | 'repeated' | 'no_record';

/** The standing covers this many days, today included. */
export const STANDING_DAYS = 7;
const REPEATED_ABSENCES = 3;

/**
 * From the attendance counts of the last STANDING_DAYS days. Three absences or more are repeated. One absence among
 * more days attended is still regular. Excused days don't count either way.
 */
export function attendanceStanding(counts: Partial<Record<AttendanceStatus, number>>): AttendanceStanding {
  const attended = (counts.PRESENT ?? 0) + (counts.LATE ?? 0);
  const absent = counts.ABSENT ?? 0;
  if (attended + absent === 0) return 'no_record';
  if (absent >= REPEATED_ABSENCES) return 'repeated';
  if (absent === 0 || (absent === 1 && attended > 1)) return 'regular';
  return 'intermittent';
}
