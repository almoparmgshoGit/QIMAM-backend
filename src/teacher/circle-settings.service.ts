import { Injectable } from '@nestjs/common';
import { z } from 'zod';
import type { StaffActor } from '../auth/staff.decorators.js';
import { ApiError } from '../common/api-error.js';
import { assertRecitationFitsCircle } from '../common/circle-recitation.js';
import type { Prisma } from '../generated/prisma/client.js';
import type { GateMode, RecitationMode } from '../generated/prisma/enums.js';
import { AuditService } from '../prisma/audit.service.js';
import { SettingsService } from '../program/settings.service.js';
import { PrismaService } from '../prisma/prisma.service.js';
import { DEFAULT_WIRD_STEPS, effectiveRecitationMode, stepOptions, type WirdStepDef } from '../program/plan-engine.js';

export const circleSettingsSchema = z
  .strictObject({
    /** جلسة صوتية: the teacher hears her students in voice sessions. */
    live: z.boolean().optional(),
    /** تسجيل: students send their recitation recorded from the app. */
    recording: z.boolean().optional(),
    /** «سمّعتُ»: a student confirms the session step herself. */
    selfConfirm: z.boolean().optional(),
    /** Moving to the next surah waits on her approval (the exam) where the administration set one. False waives it. */
    gateApproval: z.boolean().optional(),
  })
  .refine((value) => Object.values(value).some((item) => item !== undefined), { message: 'empty' });
export type CircleSettingsDto = z.infer<typeof circleSettingsSchema>;

/** Built per query, so the exceptions read are the ones still running now. */
const circleSelect = () =>
  ({
  id: true,
  name: true,
  hasRecitation: true,
  recitationMode: true,
  selfConfirm: true,
  waiveGateApproval: true,
  trackTemplate: { select: { name: true, recitationMode: true, wirdSteps: true, gateMode: true } },
  teacher: { select: { section: true } },
  gateExceptions: {
    where: { type: { in: ['SKIP_EXAM', 'REQUIRE_EXAM', 'RELAXED_GATE'] }, OR: [{ expiresAt: null }, { expiresAt: { gt: new Date() } }] },
    select: { type: true },
  },
  }) satisfies Prisma.CircleSelect;

type CircleRow = {
  id: string;
  name: string;
  hasRecitation: boolean;
  recitationMode: RecitationMode | null;
  selfConfirm: boolean | null;
  waiveGateApproval: boolean;
  trackTemplate: { name: string; recitationMode: RecitationMode; wirdSteps: unknown; gateMode: GateMode } | null;
  teacher: { section: 'MEN' | 'WOMEN' | null } | null;
  gateExceptions: { type: string }[];
};

/**
 * The teacher's own settings for each of her circles: how she hears her students (voice sessions, recordings, and
 * «سمّعتُ»). With none of the three, the wird has no session step at all.
 */
@Injectable()
export class CircleSettingsService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly audit: AuditService,
    private readonly settings: SettingsService,
  ) {}

  async list(teacherId: string) {
    const [circles, gate] = await Promise.all([
      this.prisma.circle.findMany({
        where: { teacherId, archivedAt: null },
        select: circleSelect(),
        orderBy: { createdAt: 'asc' },
      }),
      this.settings.get('gate'),
    ]);
    return circles.map((circle) => this.describe(circle, gate.exam));
  }

  async update(teacher: StaffActor, circleId: string, dto: CircleSettingsDto) {
    const circle = await this.prisma.circle.findFirst({ where: { id: circleId, teacherId: teacher.id, archivedAt: null }, select: circleSelect() });
    if (!circle) throw new ApiError(404, 'not_found');
    const examForAll = (await this.settings.get('gate')).exam;
    const current = this.describe(circle, examForAll);

    const data: { hasRecitation?: boolean; recitationMode?: RecitationMode; selfConfirm?: boolean; waiveGateApproval?: boolean } = {};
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
    if (dto.gateApproval !== undefined) data.waiveGateApproval = !dto.gateApproval;

    const updated = await this.prisma.circle.update({ where: { id: circleId }, data, select: circleSelect() });
    await this.audit.record(teacher, 'circle.settings', { type: 'circle', id: circleId }, { ...dto });
    return this.describe(updated, examForAll);
  }

  /** Whether the administration's settings put an exam after each surah for this circle, before her waiver. */
  private examSet(circle: CircleRow, examForAll: boolean): boolean {
    const has = (type: string) => circle.gateExceptions.some((item) => item.type === type);
    const mode = circle.trackTemplate?.gateMode ?? 'ACTIVE';
    if (has('SKIP_EXAM')) return false;
    if (mode === 'TEACHER') return true;
    return mode === 'ACTIVE' && !has('RELAXED_GATE') && (examForAll || has('REQUIRE_EXAM'));
  }

  private describe(circle: CircleRow, examForAll: boolean) {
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
      /** Moving to the next surah waits on her approval. Off, a gate passes by itself once its conditions are met. */
      gateApproval: !circle.waiveGateApproval,
      /** The administration set an exam after each surah here, so the switch above has something to waive. */
      examSet: this.examSet(circle, examForAll),
      /** Men recite by recording only. */
      liveAllowed: section !== 'MEN',
    };
  }
}
