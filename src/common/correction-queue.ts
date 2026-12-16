import type { CorrectionMode, IsmaTurnStatus } from '../generated/prisma/enums.js';

/** One student in a correction session's queue. */
export type CorrectionTurnRow = { studentId: string; circleId: string | null; position: number; status: IsmaTurnStatus };
/** One circle in a correction session's circle queue. */
export type CorrectionCircleRow = { circleId: string; position: number; status: IsmaTurnStatus };

/**
 * What a student sees of the queue in the room, sent to her as an attribute of her place in it. `speaking` says
 * whether her microphone may be on now. With no queue everyone may speak.
 */
export type CorrectionQueueState = {
  mode: CorrectionMode;
  speaking: boolean;
  /** Her place, or her circle's in a circle queue, from 1. Null with no queue, or with no place in it. */
  position: number | null;
  /** How many are still before her: students, or circles in a circle queue. The one speaking now counts. */
  ahead: number;
  /** Hers, or her circle's. */
  status: IsmaTurnStatus | null;
};

const byPosition = <T extends { position: number }>(rows: T[]) => [...rows].sort((a, b) => a.position - b.position);

/** Where one entry of a queue stands: its number, and how many wait before it, the one speaking now included. */
function placeIn<T extends { position: number; status: IsmaTurnStatus }>(rows: T[], index: number) {
  const ordered = byPosition(rows);
  const own = rows[index];
  const at = ordered.indexOf(own);
  const speakingNow = ordered.some(({ status }) => status === 'ACTIVE') ? 1 : 0;
  const waitingBefore = ordered.slice(0, at).filter(({ status }) => status === 'WAITING').length;
  return { position: at + 1, ahead: own.status === 'WAITING' ? waitingBefore + speakingNow : 0, status: own.status };
}

export function correctionStateOf(
  mode: CorrectionMode,
  turns: CorrectionTurnRow[],
  circles: CorrectionCircleRow[],
  studentId: string,
): CorrectionQueueState | null {
  const index = turns.findIndex((turn) => turn.studentId === studentId);
  if (index < 0) return null;
  const turn = turns[index];

  if (mode === 'STUDENT_QUEUE') {
    const place = placeIn(turns, index);
    return { mode, speaking: turn.status === 'ACTIVE', ...place };
  }
  if (mode === 'CIRCLE_QUEUE') {
    const circleIndex = circles.findIndex((circle) => circle.circleId === turn.circleId);
    // A student with no circle in the queue only listens.
    if (circleIndex < 0) return { mode, speaking: false, position: null, ahead: 0, status: null };
    const place = placeIn(circles, circleIndex);
    return { mode, speaking: circles[circleIndex].status === 'ACTIVE', ...place };
  }
  return { mode, speaking: true, position: null, ahead: 0, status: null };
}
