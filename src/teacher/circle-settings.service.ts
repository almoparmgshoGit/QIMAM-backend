import { Injectable } from '@nestjs/common';
import { z } from 'zod';
import type { StaffActor } from '../auth/staff.decorators.js';
import { ApiError } from '../common/api-error.js';
import { assertRecitationFitsCircle } from '../common/circle-recitation.js';
import type { RecitationMode } from '../generated/prisma/enums.js';
import { AuditService } from '../prisma/audit.service.js';
import { PrismaService } from '../prisma/prisma.service.js';
import { DEFAULT_WIRD_STEPS, effectiveRecitationMode, stepOptions, type WirdStepDef } from '../program/plan-engine.js';
import { PlanService } from '../program/plan.service.js';

export const circleSettingsSchema = z
  .strictObject({
    /** جلسة صوتية: the teacher hears her students in voice sessions. */
    live: z.boolean().optional(),
    /** تسجيل: students send their recitation recorded from the app. */
    recording: z.boolean().optional(),
    /** «سمّعتُ»: a student confirms the session step herself. */
    selfConfirm: z.boolean().optional(),
    /** اعتماد السورة: the teacher approves each surah's gate. */
    gateApproval: z.boolean().optional(),
  })
  .refine((value) => Object.values(value).some((item) => item !== undefined), { message: 'empty' });
export type CircleSettingsDto = z.infer<typeof circleSettingsSchema>;

const CIRCLE_SELECT = {
  id: true,
  name: true,
  hasRecitation: true,
  recitationMode: true,
  selfConfirm: true,
  gateApproval: true,
  trackTemplate: { select: { name: true, recitationMode: true, wirdSteps: true } },
  teacher: { select: { section: true } },
} as const;

type CircleRow = {
  id: string;
  name: string;
  hasRecitation: boolean;
  recitationMode: RecitationMode | null;
  selfConfirm: boolean | null;
  gateApproval: boolean;
  trackTemplate: { name: string; recitationMode: RecitationMode; wirdSteps: unknown } | null;
  teacher: { section: 'MEN' | 'WOMEN' | null } | null;
};

/**
 * The teacher's own settings for each of her circles: how she hears her students (voice sessions, recordings, and
 * «سمّعتُ»), and whether she approves each surah. With none of the three, the wird has no session step at all.
 */
@Injectable()
export class CircleSettingsService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly audit: AuditService,
    private readonly plans: PlanService,
  ) {}

  async list(teacherId: string) {
    const circles = await this.prisma.circle.findMany({
      where: { teacherId, archivedAt: null },
      select: CIRCLE_SELECT,
      orderBy: { createdAt: 'asc' },
    });
    return circles.map((circle) => this.describe(circle));
  }

  async update(teacher: StaffActor, circleId: string, dto: CircleSettingsDto) {
    const circle = await this.prisma.circle.findFirst({ where: { id: circleId, teacherId: teacher.id, archivedAt: null }, select: CIRCLE_SELECT });
    if (!circle) throw new ApiError(404, 'not_found');
    const current = this.describe(circle);

    const data: { hasRecitation?: boolean; recitationMode?: RecitationMode; selfConfirm?: boolean; gateApproval?: boolean } = {};
    if (dto.live !== undefined || dto.recording !== undefined) {
      const live = dto.live ?? current.live;
      const recording = dto.recording ?? current.recording;
      if (live && !current.liveAllowed) throw new ApiError(409, 'recitation_mode_not_for_section');
      data.hasRecitation = live || recording;
      // Without either, the circle keeps its mode for when one is turned back on.
      if (live || recording) {
        data.recitationMode = live && recording ? 'BOTH' : live ? 'LIVE' : 'RECORDING';
        await assertRecitationFitsCircle(this.prisma, { circleId, teacherId: teacher.id, mode: data.recitationMode });
      }
    }
    // Kept as the circle's own from now on, so it stays what she saw whatever the track does later.
    data.selfConfirm = dto.selfConfirm ?? current.selfConfirm;
    if (dto.gateApproval !== undefined) data.gateApproval = dto.gateApproval;

    const updated = await this.prisma.circle.update({ where: { id: circleId }, data, select: CIRCLE_SELECT });
    await this.audit.record(teacher, 'circle.settings', { type: 'circle', id: circleId }, { ...dto });
    // Gates already waiting on her pass now where their conditions are met.
    if (circle.gateApproval && dto.gateApproval === false) {
      const members = await this.prisma.circleMembership.findMany({ where: { circleId, leftAt: null }, select: { studentId: true } });
      await this.plans.settleGates(members.map(({ studentId }) => studentId));
    }
    return this.describe(updated);
  }

  private describe(circle: CircleRow) {
    const section = circle.teacher?.section ?? null;
    const mode = effectiveRecitationMode(circle.trackTemplate?.recitationMode, circle, section);
    const steps = (circle.trackTemplate?.wirdSteps as WirdStepDef[] | null) ?? DEFAULT_WIRD_STEPS;
    const trackSelfConfirm = stepOptions(steps.find(({ kind }) => kind === 'SESSION')).selfConfirm;
    return {
      id: circle.id,
      name: circle.name,
      track: circle.trackTemplate?.name ?? null,
      live: mode === 'LIVE' || mode === 'BOTH',
      recording: mode === 'RECORDING' || mode === 'BOTH',
      // A circle without isma had no session step, so «سمّعتُ» was off there unless the teacher turned it on.
      selfConfirm: circle.selfConfirm ?? (circle.hasRecitation && trackSelfConfirm),
      gateApproval: circle.gateApproval,
      /** Men recite by recording only. */
      liveAllowed: section !== 'MEN',
    };
  }
}
