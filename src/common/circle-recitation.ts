import type { StudentSection } from '../generated/prisma/enums.js';
import { ApiError } from './api-error.js';
import { trackFitsSection } from './sections.js';
import type { PrismaService } from '../prisma/prisma.service.js';
import { type CircleRecitation, effectiveRecitationMode, type RecitationMode } from '../program/plan-engine.js';

/** What a circle's recitation is read from. */
export const CIRCLE_RECITATION_SELECT = { hasRecitation: true, recitationMode: true, selfConfirm: true, companionRecitation: true } as const;

/**
 * What circleTakesLiveRecitation reads of a circle: its own recitation, its track's mode and its teacher's section,
 * which is the circle's (a men's circle reciting both ways sends recordings).
 */
export const CIRCLE_LIVE_SELECT = {
  ...CIRCLE_RECITATION_SELECT,
  trackTemplate: { select: { recitationMode: true } },
  teacher: { select: { section: true } },
} as const;

export type CircleLive = CircleRecitation & {
  trackTemplate: { recitationMode: RecitationMode } | null;
  teacher: { section: StudentSection | null } | null;
};

/**
 * Whether the teacher may hold voice sessions, isma or one student's recitation, for the circle: not without isma,
 * and not where the circle itself is set to recordings only. `blockRecordingCircles` is the administration's
 * liveSessions setting: on, every circle that recites by recording, by its track or its own mode, men's circles
 * included, is closed too. Off, circles of a track that recites by recording keep their isma, as they always had.
 */
export function circleTakesLiveRecitation(circle: CircleLive, blockRecordingCircles: boolean): boolean {
  if (!circle.hasRecitation || circle.recitationMode === 'RECORDING') return false;
  if (!blockRecordingCircles) return true;
  return effectiveRecitationMode(circle.trackTemplate?.recitationMode, circle, circle.teacher?.section) !== 'RECORDING';
}

/**
 * Whether a student may be given a voice session for her recitation: a woman who recites online, in a circle that
 * holds them (circleTakesLiveRecitation, with the same `blockRecordingCircles`).
 */
export function studentTakesLiveRecitation(
  section: StudentSection | null,
  trackMode: RecitationMode | null | undefined,
  circle: CircleLive | null,
  blockRecordingCircles: boolean,
): boolean {
  if (circle && !circleTakesLiveRecitation(circle, blockRecordingCircles)) return false;
  const mode = effectiveRecitationMode(trackMode, circle);
  return section !== 'MEN' && (mode === 'LIVE' || mode === 'BOTH');
}

/**
 * A circle's own mode must suit its section, as a track's must (trackFitsSection): online alone is for women only,
 * so a men's circle, by its teacher or its students, can't be set to it. An undefined mode reads the circle's own.
 */
export async function assertRecitationFitsCircle(
  prisma: PrismaService,
  { circleId, teacherId, mode }: { circleId?: string; teacherId?: string | null; mode?: RecitationMode | null },
): Promise<void> {
  const own = mode !== undefined ? mode : circleId ? (await prisma.circle.findUnique({ where: { id: circleId }, select: { recitationMode: true } }))?.recitationMode : null;
  if (!own || trackFitsSection(own, 'MEN')) return;
  const [menTeacher, menStudents] = await Promise.all([
    teacherId ? prisma.user.count({ where: { id: teacherId, section: 'MEN' } }) : 0,
    circleId ? prisma.circleMembership.count({ where: { circleId, leftAt: null, student: { section: 'MEN' } } }) : 0,
  ]);
  if (menTeacher + menStudents > 0) throw new ApiError(409, 'recitation_mode_not_for_section');
}

/**
 * The circle's recitation as it reaches one student the teacher opened recordings for: she may send a recording
 * beside however the circle recites, so voice sessions become both ways, and a circle without isma, or one hearing
 * by «سمّعتُ» alone, becomes recordings for her. `trackMode` is read where the circle follows its track.
 */
export function withOwnRecording(circle: CircleRecitation, recordingOpen: boolean, trackMode: RecitationMode | null | undefined): CircleRecitation {
  if (!recordingOpen) return circle;
  const mode = effectiveRecitationMode(trackMode, circle);
  if (mode === 'RECORDING' || mode === 'BOTH') return circle;
  return { ...circle, hasRecitation: true, recitationMode: mode === 'LIVE' ? 'BOTH' : 'RECORDING' };
}

/**
 * The student's current circle's recitation: whether it is a حلقة إسماع, and its own mode in place of her track's,
 * with the recording her teacher opened for her alone (withOwnRecording). Null for a student in no circle, who keeps
 * her track's recitation.
 */
export async function studentCircleRecitation(prisma: PrismaService, studentId: string): Promise<CircleRecitation | null> {
  const membership = await prisma.circleMembership.findFirst({
    where: { studentId, leftAt: null },
    select: { recordingOpen: true, circle: { select: CIRCLE_RECITATION_SELECT }, student: { select: { trackTemplate: { select: { recitationMode: true } } } } },
  });
  if (!membership) return null;
  return withOwnRecording(membership.circle, membership.recordingOpen, membership.student.trackTemplate?.recitationMode);
}

/** Everything effectiveRecitationMode reads for one student: her section, her track's mode and her circle's. */
export async function studentRecitation(
  prisma: PrismaService,
  studentId: string,
): Promise<{ section: StudentSection | null; trackMode: RecitationMode | null; circle: CircleRecitation | null }> {
  const [student, circle] = await Promise.all([
    prisma.user.findUnique({ where: { id: studentId }, select: { section: true, trackTemplate: { select: { recitationMode: true } } } }),
    studentCircleRecitation(prisma, studentId),
  ]);
  return { section: student?.section ?? null, trackMode: student?.trackTemplate?.recitationMode ?? null, circle };
}
