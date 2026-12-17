import type { SessionExcuseStatus } from '../generated/prisma/enums.js';
import { attendanceWindow, type AttendanceWindowSetting } from '../common/attendance-window.js';
import type { PrismaService } from '../prisma/prisma.service.js';
import type { RecitationMode } from './plan-engine.js';

const HOUR_MS = 60 * 60 * 1000;

/**
 * Where the wird's session step stands today for a student who recites in voice sessions. `ended`: a session she
 * was in for, her own or her circle's isma, ended in today's attendance day. `attended`: she is present or late on
 * that day's sheet, which coming into the room records. `excuse`: what she asked for today, having missed it.
 */
export interface SessionStepState {
  day: Date;
  ended: boolean;
  attended: boolean;
  excuse: SessionExcuseStatus | null;
}

export const takesVoiceSessions = (mode: RecitationMode) => mode === 'LIVE' || mode === 'BOTH';

export async function sessionStepState(
  prisma: PrismaService,
  attendance: AttendanceWindowSetting,
  studentId: string,
  circleId: string | null,
  now = new Date(),
): Promise<SessionStepState> {
  const { day } = attendanceWindow(attendance, now);
  const [sessions, present, excuse] = await Promise.all([
    prisma.liveSession.findMany({
      where: {
        status: 'COMPLETED',
        startedAt: { gte: new Date(now.getTime() - 30 * HOUR_MS) },
        OR: [{ kind: 'RECITATION', studentId }, ...(circleId ? [{ kind: 'ISMA' as const, circleId }] : [])],
      },
      select: { startedAt: true },
    }),
    prisma.evaluation.count({ where: { studentId, attendanceOn: day, attendance: { in: ['PRESENT', 'LATE'] } } }),
    prisma.sessionExcuse.findUnique({ where: { studentId_day: { studentId, day } }, select: { status: true } }),
  ]);
  const ended = sessions.some(({ startedAt }) => startedAt && attendanceWindow(attendance, startedAt).day.getTime() === day.getTime());
  return { day, ended, attended: present > 0, excuse: excuse?.status ?? null };
}

/**
 * A recording the teacher opened for her in place of a session she missed, in the last two days: she may send it,
 * and its evaluation finishes the session step whatever the step asks of a session.
 */
export async function hasRecordingExcuse(prisma: PrismaService, studentId: string): Promise<boolean> {
  const count = await prisma.sessionExcuse.count({
    where: { studentId, status: 'RECORDING', decidedAt: { gte: new Date(Date.now() - 48 * HOUR_MS) } },
  });
  return count > 0;
}
