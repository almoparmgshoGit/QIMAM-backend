import type { PrismaService } from '../prisma/prisma.service.js';
import { isUniqueViolation } from './staff-api.js';

/** The title of a day's attendance the program recorded because the student finished the day's wird. */
export const WIRD_DONE_TITLE = 'حضور بإتمام الورد';

/** The title of a day's attendance the program recorded because the student sat a stage exam that day. */
export const EXAM_TITLE = 'حضور بالاختبار المرحلي';

/**
 * Present for the day because of something she did: finished the day's wird, or recited to her teacher. Only an
 * absence gives way to it, since doing the work shows she was there. Lateness or an excuse the teacher marked on
 * the sheet stays. Returns whether the day changed.
 */
export async function presentFromWork(
  prisma: PrismaService,
  { studentId, teacherId, circleId, day, title }: { studentId: string; teacherId: string | null; circleId: string; day: Date; title: string },
): Promise<boolean> {
  const key = { studentId_attendanceOn: { studentId, attendanceOn: day } };
  const existing = await prisma.evaluation.findUnique({ where: key, select: { attendance: true, surah: true } });
  if (!existing) {
    try {
      await prisma.evaluation.create({ data: { studentId, teacherId, circleId, title, attendance: 'PRESENT', attendanceOn: day } });
      return true;
    } catch (error) {
      // Saved at the same moment by something else: it stands.
      if (isUniqueViolation(error)) return false;
      throw error;
    }
  }
  if (existing.attendance !== 'ABSENT') return false;
  const { count } = await prisma.evaluation.updateMany({
    where: { studentId, attendanceOn: day, attendance: 'ABSENT' },
    // An older record may also hold a recitation, whose title stays.
    data: { attendance: 'PRESENT', circleId, ...(existing.surah === null ? { title } : {}) },
  });
  return count > 0;
}
