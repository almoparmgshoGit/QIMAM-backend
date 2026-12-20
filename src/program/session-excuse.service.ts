import { Injectable } from '@nestjs/common';
import type { StaffActor } from '../auth/staff.decorators.js';
import { ApiError } from '../common/api-error.js';
import { studentRecitation } from '../common/circle-recitation.js';
import { isUniqueViolation } from '../common/staff-api.js';
import { AuditService } from '../prisma/audit.service.js';
import { PrismaService } from '../prisma/prisma.service.js';
import { NotificationsService } from './notifications.service.js';
import { wirdConfigOf } from './plan-engine.js';
import { PlanService } from './plan.service.js';
import { sessionStepState, takesVoiceSessions } from './session-step.js';
import { SettingsService } from './settings.service.js';

export type ExcuseDecision = 'RECORDING' | 'EXCUSED';

/**
 * A student who can't attend the day's voice session, or missed it, asks to be excused from the wird's session step.
 * Her teacher lets her send a recording in its place, or excuses the step for the day.
 */
@Injectable()
export class SessionExcuseService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly settings: SettingsService,
    private readonly plans: PlanService,
    private readonly notifications: NotificationsService,
    private readonly audit: AuditService,
  ) {}

  /** Before the day's session or once it has ended without her, on a wird whose session step is still open. */
  async request(studentId: string): Promise<{ status: 'PENDING' }> {
    const [plan, recitation, membership] = await Promise.all([
      this.prisma.studentPlan.findUnique({
        where: { studentId },
        select: { id: true, status: true, template: { select: { wirdSteps: true, recitationMode: true, repeatTarget: true, reviewTarget: true, listenTarget: true } } },
      }),
      studentRecitation(this.prisma, studentId),
      this.prisma.circleMembership.findFirst({ where: { studentId, leftAt: null }, select: { circleId: true } }),
    ]);
    if (!plan || plan.status !== 'ACTIVE') throw new ApiError(404, 'no_plan');
    if (!membership) throw new ApiError(409, 'no_circle');
    const config = wirdConfigOf(plan.template, recitation.circle, recitation.section);
    if (!config.steps.some(({ kind }) => kind === 'SESSION') || !takesVoiceSessions(config.recitationMode)) {
      throw new ApiError(409, 'no_session_step');
    }
    if ((await this.plans.ownWirdToday(plan.id)) !== null) throw new ApiError(409, 'already_done');

    const state = await sessionStepState(this.prisma, await this.settings.get('attendance'), studentId, membership.circleId);
    // One who attended it was heard there.
    if (state.attended) throw new ApiError(409, 'session_not_missed');
    try {
      await this.prisma.sessionExcuse.create({ data: { studentId, circleId: membership.circleId, day: state.day } });
    } catch (error) {
      if (isUniqueViolation(error)) throw new ApiError(409, 'excuse_already_requested');
      throw error;
    }
    const student = await this.prisma.user.findUnique({ where: { id: studentId }, select: { fullName: true } });
    await this.notifications.notifyTeacherOf(studentId, {
      type: 'GENERAL',
      title: state.ended ? 'طلب استثناء من جلسة التسميع' : 'طلب التسميع بالتسجيل',
      body: state.ended
        ? `${student?.fullName ?? ''} {{فاته|فاتتها}} جلسة اليوم. {{افتح|افتحي}} «الاعتماد والطلبات» لفتح التسجيل أو الإعفاء.`
        : `${student?.fullName ?? ''} {{يطلب|تطلب}} التسميع بالتسجيل بدل جلسة اليوم. {{افتح|افتحي}} «الاعتماد والطلبات» لفتح التسجيل أو الإعفاء.`,
      dedupeKey: `session-excuse:${studentId}:${state.day.toISOString().slice(0, 10)}`,
    });
    return { status: 'PENDING' };
  }

  /** The requests waiting on the teacher, from the students now in her circles. */
  async pending(teacherId: string) {
    const rows = await this.prisma.sessionExcuse.findMany({
      where: { status: 'PENDING', circle: { teacherId, archivedAt: null }, student: { memberships: { some: { leftAt: null, circle: { teacherId } } } } },
      orderBy: { createdAt: 'asc' },
      select: { id: true, day: true, createdAt: true, student: { select: { id: true, fullName: true } }, circle: { select: { id: true, name: true } } },
    });
    return rows.map(({ student, ...row }) => ({ ...row, day: row.day.toISOString().slice(0, 10), student: { id: student.id, name: student.fullName } }));
  }

  async decide(teacher: StaffActor, id: string, decision: ExcuseDecision): Promise<void> {
    const row = await this.prisma.sessionExcuse.findFirst({
      where: { id, circle: { teacherId: teacher.id } },
      select: { id: true, studentId: true, status: true },
    });
    if (!row) throw new ApiError(404, 'not_found');
    const { count } = await this.prisma.sessionExcuse.updateMany({
      where: { id, status: 'PENDING' },
      data: { status: decision, decidedById: teacher.id, decidedAt: new Date() },
    });
    if (count !== 1) throw new ApiError(409, 'excuse_already_decided');

    if (decision === 'EXCUSED') await this.plans.markSessionStep(row.studentId, { kind: 'EXCUSED' });
    await this.notifications.send([row.studentId], {
      type: 'GENERAL',
      title: decision === 'EXCUSED' ? '{{أُعفيت|أُعفيتِ}} من جلسة التسميع اليوم' : 'يمكنك إرسال تسميعك مسجّلًا',
      body:
        decision === 'EXCUSED'
          ? '{{أعفاك المعلم|أعفتك المعلمة}} من جلسة اليوم، {{فأكمل|فأكملي}} وردك.'
          : '{{فتح لك المعلم|فتحت لك المعلمة}} التسجيل بدل جلسة اليوم. {{سجّل|سجّلي}} تسميعك من الورد.',
      dedupeKey: `session-excuse-decided:${row.id}`,
    });
    await this.audit.record(teacher, 'session_excuse.decide', { type: 'student', id: row.studentId }, { decision });
  }
}
