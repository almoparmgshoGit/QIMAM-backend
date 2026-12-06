import type { PrismaService } from '../prisma/prisma.service.js';

/**
 * Whether the student's current circle is a حلقة إسماع. A circle without it leaves the session step out of her wird.
 * A student in no circle keeps her track's recitation.
 */
export async function studentCircleHasRecitation(prisma: PrismaService, studentId: string): Promise<boolean> {
  const membership = await prisma.circleMembership.findFirst({
    where: { studentId, leftAt: null },
    select: { circle: { select: { hasRecitation: true } } },
  });
  return membership?.circle.hasRecitation ?? true;
}
