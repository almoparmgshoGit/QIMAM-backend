import { Injectable } from '@nestjs/common';
import type { StaffActor } from '../auth/staff.decorators.js';
import { ApiError } from '../common/api-error.js';
import { AuditService } from '../prisma/audit.service.js';
import { PrismaService } from '../prisma/prisma.service.js';
import { NotificationsService } from '../program/notifications.service.js';
import { assertImage, nextWeekStart, weekPlanUrl, weekStartOf } from '../program/week-plan-image.js';
import { filePaths, StorageService } from '../storage/storage.service.js';

export type PlanWeek = 'current' | 'next';

const iso = (date: Date) => date.toISOString().slice(0, 10);

/**
 * A teacher's picture of each week's plan, one for each of her circles and week. Only circles whose track allows it
 * take one, and a circle outside her own answers as if it didn't exist.
 */
@Injectable()
export class WeekPlanService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly audit: AuditService,
    private readonly storage: StorageService,
    private readonly notifications: NotificationsService,
  ) {}

  /** Her circles, each with this week's picture and next week's, and whether its track allows them. */
  async list(teacher: StaffActor) {
    const current = weekStartOf();
    const next = nextWeekStart();
    const circles = await this.prisma.circle.findMany({
      where: { teacherId: teacher.id, archivedAt: null },
      orderBy: { createdAt: 'asc' },
      select: {
        id: true,
        name: true,
        trackTemplate: { select: { name: true, teacherWeekPlans: true } },
        weekPlans: { where: { weekStart: { in: [current, next] } }, select: { id: true, weekStart: true, createdAt: true } },
      },
    });
    const picture = (rows: { id: string; weekStart: Date; createdAt: Date }[], week: Date) => {
      const row = rows.find(({ weekStart }) => weekStart.getTime() === week.getTime());
      return row ? { url: weekPlanUrl(row), uploadedAt: row.createdAt } : null;
    };
    return {
      weeks: { current: iso(current), next: iso(next) },
      circles: circles.map((circle) => ({
        id: circle.id,
        name: circle.name,
        trackName: circle.trackTemplate?.name ?? null,
        allowed: circle.trackTemplate?.teacherWeekPlans ?? false,
        current: picture(circle.weekPlans, current),
        next: picture(circle.weekPlans, next),
      })),
    };
  }

  /** Replaces any picture already there for that week. A picture for this week tells the circle's students. */
  async upload(teacher: StaffActor, circleId: string, week: PlanWeek, file: { buffer: Buffer } | undefined) {
    await this.ownCircle(teacher, circleId);
    const { data, mimeType } = assertImage(file);
    const weekStart = week === 'current' ? weekStartOf() : nextWeekStart();

    const previous = await this.prisma.weekPlanImage.findUnique({ where: { circleId_weekStart: { circleId, weekStart } }, select: { id: true, mimeType: true } });
    const image = await this.prisma.$transaction(async (tx) => {
      if (previous) await tx.weekPlanImage.delete({ where: { id: previous.id } });
      return tx.weekPlanImage.create({ data: { circleId, weekStart, mimeType, uploadedById: teacher.id }, select: { id: true, createdAt: true } });
    });
    try {
      await this.storage.write(filePaths.weekPlan(image.id, mimeType), data);
    } catch (error) {
      await this.prisma.weekPlanImage.delete({ where: { id: image.id } }).catch(() => undefined);
      throw error;
    }
    if (previous) await this.storage.remove(filePaths.weekPlan(previous.id, previous.mimeType));
    await this.audit.record(teacher, 'week_plan.upload', { type: 'circle', id: circleId }, { week: iso(weekStart) });

    if (week === 'current') {
      const students = await this.notifications.resolve({ type: 'CIRCLE', circleId });
      await this.notifications.send(students, {
        type: 'GENERAL',
        title: 'خطة الأسبوع',
        body: '{{رفع معلمك|رفعت معلمتك}} خطة هذا الأسبوع، {{تجدها|تجدينها}} في صفحة خطة الأسبوع.',
        // One notice an upload: a replaced picture tells them again.
        dedupeKey: `week-plan:${image.id}`,
      });
    }
    return { url: weekPlanUrl(image), uploadedAt: image.createdAt };
  }

  async remove(teacher: StaffActor, circleId: string, week: PlanWeek): Promise<void> {
    await this.ownCircle(teacher, circleId, false);
    const weekStart = week === 'current' ? weekStartOf() : nextWeekStart();
    const image = await this.prisma.weekPlanImage.findUnique({ where: { circleId_weekStart: { circleId, weekStart } }, select: { id: true, mimeType: true } });
    if (!image) return;
    await this.prisma.weekPlanImage.delete({ where: { id: image.id } });
    await this.storage.remove(filePaths.weekPlan(image.id, image.mimeType));
    await this.audit.record(teacher, 'week_plan.remove', { type: 'circle', id: circleId }, { week: iso(weekStart) });
  }

  /** Her own open circle. Uploading also needs its track to allow it; removing doesn't, so a picture can always go. */
  private async ownCircle(teacher: StaffActor, circleId: string, mustAllow = true) {
    const circle = await this.prisma.circle.findFirst({
      where: { id: circleId, teacherId: teacher.id, archivedAt: null },
      select: { trackTemplate: { select: { teacherWeekPlans: true } } },
    });
    if (!circle) throw new ApiError(404, 'not_found');
    if (mustAllow && !circle.trackTemplate?.teacherWeekPlans) throw new ApiError(403, 'week_plans_off');
  }
}
