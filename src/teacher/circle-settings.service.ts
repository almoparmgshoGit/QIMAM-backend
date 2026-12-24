import { Injectable } from '@nestjs/common';
import { z } from 'zod';
import type { StaffActor } from '../auth/staff.decorators.js';
import { ApiError } from '../common/api-error.js';
import { ATTENDANCE_ENDS_AT_PATTERN } from '../common/attendance-window.js';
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
    /** تسجيل: every student of the circle sends her recitation recorded from the app. */
    recording: z.boolean().optional(),
    /**
     * The students the recording is open for alone, where it isn't open for the whole circle. Replaces the list:
     * the circle's students left out of it are closed.
     */
    recordingStudents: z.array(z.string().min(1).max(32)).max(500).optional(),
    /** «سمّعتُ»: a student confirms the session step herself. */
    selfConfirm: z.boolean().optional(),
    /** «سمّعتُ مع رفيقة»: a student finishes the session step by reciting to a companion she names. */
    companion: z.boolean().optional(),
    /**
     * An exam with her after each surah before moving to the next. True puts one in her circle where the
     * administration set none; false waives it whatever the administration set.
     */
    gateApproval: z.boolean().optional(),
    /** Until when, after midnight, the circle's day runs for automatic attendance (HH:MM, 00:00 to 05:59). */
    attendanceEndsAt: z.string().regex(ATTENDANCE_ENDS_AT_PATTERN).optional(),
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
  companionRecitation: true,
  waiveGateApproval: true,
  requireExam: true,
  attendanceEndsAt: true,
  trackTemplate: { select: { name: true, recitationMode: true, wirdSteps: true, gateMode: true } },
  teacher: { select: { section: true } },
  memberships: {
    where: { leftAt: null },
    select: { recordingOpen: true, student: { select: { id: true, fullName: true } } },
    orderBy: [{ position: { sort: 'asc', nulls: 'last' } }, { joinedAt: 'asc' }],
  },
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
  companionRecitation: boolean;
  waiveGateApproval: boolean;
  requireExam: boolean;
  attendanceEndsAt: string;
  trackTemplate: { name: string; recitationMode: RecitationMode; wirdSteps: unknown; gateMode: GateMode } | null;
  teacher: { section: 'MEN' | 'WOMEN' | null } | null;
  memberships: { recordingOpen: boolean; student: { id: string; fullName: string } }[];
  gateExceptions: { type: string }[];
};

/**
 * The teacher's own settings for each of her circles: how she hears her students (voice sessions, recordings, and
 * «سمّعتُ», alone or with a companion). With none of them, the wird has no session step at all.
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

    const data: { hasRecitation?: boolean; recitationMode?: RecitationMode; selfConfirm?: boolean; companionRecitation?: boolean; waiveGateApproval?: boolean; requireExam?: boolean; attendanceEndsAt?: string } = {};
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
    if (dto.companion !== undefined) data.companionRecitation = dto.companion;
    if (dto.gateApproval !== undefined) {
      if (dto.gateApproval && !current.examAllowed) throw new ApiError(409, 'exam_not_for_circle');
      data.waiveGateApproval = !dto.gateApproval;
      // On only where the administration set none, so her circle follows it again if she turns it off and back on.
      data.requireExam = dto.gateApproval && !current.examSet;
    }

    if (dto.attendanceEndsAt !== undefined) data.attendanceEndsAt = dto.attendanceEndsAt;

    const members = new Set(circle.memberships.map(({ student }) => student.id));
    const chosen = dto.recordingStudents && [...new Set(dto.recordingStudents)];
    if (chosen?.some((id) => !members.has(id))) throw new ApiError(404, 'student_not_found');
    const updated = await this.prisma.$transaction(async (tx) => {
      if (chosen) {
        await tx.circleMembership.updateMany({ where: { circleId, leftAt: null, studentId: { notIn: chosen } }, data: { recordingOpen: false } });
        await tx.circleMembership.updateMany({ where: { circleId, leftAt: null, studentId: { in: chosen } }, data: { recordingOpen: true } });
      }
      return tx.circle.update({ where: { id: circleId }, data, select: circleSelect() });
    });
    await this.audit.record(teacher, 'circle.settings', { type: 'circle', id: circleId }, { ...dto });
    return this.describe(updated, examForAll);
  }

  /** Whether the administration's settings put an exam after each surah for this circle, before her own setting. */
  private examSet(circle: CircleRow, examForAll: boolean): boolean {
    const has = (type: string) => circle.gateExceptions.some((item) => item.type === type);
    const mode = circle.trackTemplate?.gateMode ?? 'ACTIVE';
    if (has('SKIP_EXAM')) return false;
    if (mode === 'TEACHER') return true;
    return mode === 'ACTIVE' && !has('RELAXED_GATE') && (examForAll || has('REQUIRE_EXAM'));
  }

  /**
   * Whether the circle's gates can hold an exam at all: a full gate, not lifted by the administration (SKIP_EXAM).
   * A relaxed or paused gate has none, whoever asks for it.
   */
  private examAllowed(circle: CircleRow): boolean {
    const has = (type: string) => circle.gateExceptions.some((item) => item.type === type);
    const mode = circle.trackTemplate?.gateMode ?? 'ACTIVE';
    if (has('SKIP_EXAM')) return false;
    return mode === 'TEACHER' || (mode === 'ACTIVE' && !has('RELAXED_GATE'));
  }

  private describe(circle: CircleRow, examForAll: boolean) {
    const section = circle.teacher?.section ?? null;
    const mode = effectiveRecitationMode(circle.trackTemplate?.recitationMode, circle, section);
    const steps = (circle.trackTemplate?.wirdSteps as WirdStepDef[] | null) ?? DEFAULT_WIRD_STEPS;
    const examSet = this.examSet(circle, examForAll);
    const trackSelfConfirm = stepOptions(steps.find(({ kind }) => kind === 'SESSION')).selfConfirm;
    return {
      id: circle.id,
      name: circle.name,
      track: circle.trackTemplate?.name ?? null,
      live: mode === 'LIVE' || mode === 'BOTH',
      recording: mode === 'RECORDING' || mode === 'BOTH',
      /** The circle's students, with whether she opened the recording for each alone (where it isn't for all). */
      students: circle.memberships.map(({ recordingOpen, student }) => ({ id: student.id, name: student.fullName, recordingOpen })),
      // A circle without isma had no session step, so «سمّعتُ» was off there unless the teacher turned it on.
      selfConfirm: circle.selfConfirm ?? (circle.hasRecitation && trackSelfConfirm),
      companion: circle.companionRecitation,
      /**
       * An exam with her after each surah, before moving to the next: the administration's, or her own. Off, a gate
       * passes by itself once its conditions are met.
       */
      gateApproval: !circle.waiveGateApproval && (circle.requireExam || examSet),
      /** The administration set an exam after each surah here. */
      examSet,
      /** The gate can hold an exam, so she may turn one on. */
      examAllowed: this.examAllowed(circle),
      /** Attendance is automatic: the wird finished before this, after midnight, counts for the day before. */
      attendanceEndsAt: circle.attendanceEndsAt,
      /** Men recite by recording only. */
      liveAllowed: section !== 'MEN',
    };
  }
}
