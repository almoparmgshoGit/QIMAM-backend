import { Injectable } from '@nestjs/common';
import { z } from 'zod';
import type { StaffActor } from '../auth/staff.decorators.js';
import { ApiError } from '../common/api-error.js';
import { programDate } from '../common/program-day.js';
import { CIRCLE_SUPERVISOR_SELECT } from '../common/supervision.js';
import { AuditService } from '../prisma/audit.service.js';
import { PrismaService } from '../prisma/prisma.service.js';
import { NotificationsService } from './notifications.service.js';
import { isByAdmin } from './student-leave.js';

const DAY_MS = 24 * 60 * 60 * 1000;
/** A longer leave is the administration's to give. */
export const TEACHER_LEAVE_DAYS = 14;
/** As long as any other pause of the plan. */
export const ADMIN_LEAVE_DAYS = 62;

export const studentLeaveSchema = z
  .strictObject({
    /** YYYY-MM-DD, both days included. */
    startsOn: z.iso.date(),
    endsOn: z.iso.date(),
    reason: z.string().trim().min(1).max(160),
  })
  .refine((dto) => dto.endsOn >= dto.startsOn, { message: 'the leave must end on or after its start', path: ['endsOn'] });
export type StudentLeaveDto = z.infer<typeof studentLeaveSchema>;

const dateOf = (value: string) => new Date(`${value}T00:00:00Z`);

/** Gives a student a leave and ends it. Callers check first that the student is theirs. */
@Injectable()
export class StudentLeaveService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly audit: AuditService,
    private readonly notifications: NotificationsService,
  ) {}

  async give(staff: StaffActor, studentId: string, dto: StudentLeaveDto, by: 'TEACHER' | 'ADMIN'): Promise<{ id: string }> {
    const today = programDate();
    const startsOn = dateOf(dto.startsOn);
    const endsOn = dateOf(dto.endsOn);
    // Days already gone were counted as they were, attendance included.
    if (startsOn < today) throw new ApiError(400, 'leave_in_past');
    const days = (endsOn.getTime() - startsOn.getTime()) / DAY_MS + 1;
    if (by === 'TEACHER' && days > TEACHER_LEAVE_DAYS) throw new ApiError(400, 'leave_too_long');
    if (days > ADMIN_LEAVE_DAYS) throw new ApiError(400, 'pause_too_long');

    const { id } = await this.prisma.$transaction(async (tx) => {
      // Held until the end, so two presses at once give one leave.
      await tx.$queryRaw`SELECT pg_advisory_xact_lock(hashtextextended(${studentId}::text, 0))::text`;
      if ((await tx.planPause.count({ where: { studentId, endsOn: { gte: today } } })) > 0) throw new ApiError(409, 'leave_exists');
      return tx.planPause.create({ data: { studentId, startsOn, endsOn, reason: dto.reason, createdById: staff.id }, select: { id: true } });
    });
    await this.audit.record(staff, 'student_leave.create', { type: 'student', id: studentId }, { startsOn: dto.startsOn, endsOn: dto.endsOn });

    const student = await this.prisma.user.findUniqueOrThrow({
      where: { id: studentId },
      select: {
        fullName: true,
        memberships: { where: { leftAt: null }, select: { circle: { select: { teacherId: true, ...CIRCLE_SUPERVISOR_SELECT } } } },
      },
    });
    const period = dto.startsOn === dto.endsOn ? `يوم ${dto.startsOn}` : `من ${dto.startsOn} إلى ${dto.endsOn}`;
    await this.notifications.send([studentId], {
      type: 'GENERAL',
      title: `إجازة: ${dto.reason}`,
      body: `تتوقف خطتك ${period}، فلا ورد جديد ولا تأخير ولا غياب، ثم {{تكمل|تكملين}} من الموضع نفسه.`,
      dedupeKey: `student-leave:${id}`,
    });
    const notice = {
      type: 'GENERAL' as const,
      title: `إجازة ${student.fullName}`,
      body: `${period}. السبب: ${dto.reason}.`,
      dedupeKey: `student-leave:${id}`,
    };
    const circle = student.memberships[0]?.circle;
    await this.notifications.notifySupervisor(circle?.teacher?.supervisorId, notice);
    if (by === 'ADMIN' && circle?.teacherId) await this.notifications.send([circle.teacherId], notice);
    return { id };
  }

  /**
   * Ends the student's leave, or calls off one still ahead. The days it already covered stay a leave, and today's wird
   * opens. A teacher can't end what the administration gave.
   */
  async end(staff: StaffActor, studentId: string, by: 'TEACHER' | 'ADMIN'): Promise<void> {
    const today = programDate();
    const leaves = await this.prisma.planPause.findMany({
      where: { studentId, endsOn: { gte: today } },
      select: { id: true, startsOn: true, createdBy: { select: { role: true } } },
    });
    if (leaves.length === 0) throw new ApiError(404, 'not_found');
    if (by === 'TEACHER' && leaves.some(({ createdBy }) => isByAdmin(createdBy))) throw new ApiError(403, 'leave_by_admin');
    const begun = leaves.filter(({ startsOn }) => startsOn < today).map(({ id }) => id);
    const unused = leaves.filter(({ startsOn }) => startsOn >= today).map(({ id }) => id);
    await this.prisma.$transaction([
      this.prisma.planPause.updateMany({ where: { id: { in: begun } }, data: { endsOn: new Date(today.getTime() - DAY_MS) } }),
      this.prisma.planPause.deleteMany({ where: { id: { in: unused } } }),
    ]);
    await this.audit.record(staff, 'student_leave.end', { type: 'student', id: studentId });
    const running = leaves.some(({ startsOn }) => startsOn <= today);
    await this.notifications.send([studentId], {
      type: 'GENERAL',
      title: running ? 'انتهت إجازتك' : 'أُلغيت إجازتك القادمة',
      body: running ? 'عادت خطتك من اليوم، {{فأكمل|فأكملي}} من الموضع الذي وقفت عنده.' : 'تسير خطتك كالمعتاد.',
      dedupeKey: `student-leave-end:${leaves[0].id}`,
    });
  }
}
