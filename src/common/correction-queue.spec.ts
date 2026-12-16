import { describe, expect, it } from 'vitest';
import { type CorrectionCircleRow, type CorrectionTurnRow, correctionStateOf } from './correction-queue.js';

const turns: CorrectionTurnRow[] = [
  { studentId: 'a', circleId: 'c1', position: 1, status: 'DONE' },
  { studentId: 'b', circleId: 'c1', position: 2, status: 'ACTIVE' },
  { studentId: 'c', circleId: 'c2', position: 3, status: 'WAITING' },
  { studentId: 'd', circleId: 'c2', position: 4, status: 'WAITING' },
  { studentId: 'e', circleId: null, position: 5, status: 'WAITING' },
];
const circles: CorrectionCircleRow[] = [
  { circleId: 'c2', position: 1, status: 'ACTIVE' },
  { circleId: 'c1', position: 2, status: 'WAITING' },
];

describe('correctionStateOf', () => {
  it('lets everyone speak with no queue', () => {
    expect(correctionStateOf('GROUP', turns, circles, 'd')).toEqual({ mode: 'GROUP', speaking: true, position: null, ahead: 0, status: null });
  });

  it('opens the microphone of the student whose turn it is only', () => {
    expect(correctionStateOf('STUDENT_QUEUE', turns, circles, 'b')).toMatchObject({ speaking: true, position: 2, ahead: 0, status: 'ACTIVE' });
    // The one speaking now counts as before her.
    expect(correctionStateOf('STUDENT_QUEUE', turns, circles, 'd')).toMatchObject({ speaking: false, position: 4, ahead: 2, status: 'WAITING' });
    expect(correctionStateOf('STUDENT_QUEUE', turns, circles, 'a')).toMatchObject({ speaking: false, ahead: 0, status: 'DONE' });
  });

  it('goes by the circle in a circle queue', () => {
    expect(correctionStateOf('CIRCLE_QUEUE', turns, circles, 'c')).toMatchObject({ speaking: true, position: 1, status: 'ACTIVE' });
    expect(correctionStateOf('CIRCLE_QUEUE', turns, circles, 'a')).toMatchObject({ speaking: false, position: 2, ahead: 1, status: 'WAITING' });
    // A student with no circle in the queue listens.
    expect(correctionStateOf('CIRCLE_QUEUE', turns, circles, 'e')).toMatchObject({ speaking: false, position: null });
  });

  it('has nothing for a student not in the session', () => {
    expect(correctionStateOf('STUDENT_QUEUE', turns, circles, 'z')).toBeNull();
  });
});
