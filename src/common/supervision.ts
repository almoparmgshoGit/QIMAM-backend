import type { Prisma } from '../generated/prisma/client.js';

/**
 * A supervisor oversees the teachers the administration assigned to her, their circles and the students in them.
 * A circle with no teacher has no supervisor: only the administration reaches it.
 */
export const supervisedTeacher = (supervisorId: string) => ({ role: 'TEACHER', supervisorId }) satisfies Prisma.UserWhereInput;

export const supervisedCircle = (supervisorId: string) =>
  ({ teacher: { is: { supervisorId } } }) satisfies Prisma.CircleWhereInput;

/** The supervisor of the circle, through its teacher. */
export const CIRCLE_SUPERVISOR_SELECT = { teacher: { select: { supervisorId: true } } } as const;
