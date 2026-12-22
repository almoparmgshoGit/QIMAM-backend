import { Injectable } from '@nestjs/common';
import type { StaffActor } from '../auth/staff.decorators.js';
import { ApiError } from '../common/api-error.js';
import { assertRecitationFitsCircle } from '../common/circle-recitation.js';
import { assertTeacherFitsCircle } from '../common/sections.js';
import { isUniqueViolation } from '../common/staff-api.js';
import { supervisedCircle, supervisedTeacher } from '../common/supervision.js';
import { AuditService } from '../prisma/audit.service.js';
import { PrismaService } from '../prisma/prisma.service.js';
import { assertStudentFitsCircle, assertTrackFitsCircle } from '../supervisor/circle-track.js';
import type { RequestTransferDto } from '../supervisor/supervisor.schemas.js';
import { NotificationsService } from '../program/notifications.service.js';
import { PlanService } from '../program/plan.service.js';
import { SupervisorService } from '../supervisor/supervisor.service.js';
import type { UpdateAdminCircleDto } from './admin.schemas.js';
import { AdminService, STAFF_SELECT, toStaff } from './admin.service.js';

const OPEN_TRANSFER = ['PENDING_ADMIN', 'PENDING_TEACHER'] as const;
const RECENT_ANNOUNCEMENTS = 10;

const notFound = () => new ApiError(404, 'not_found');

const TRANSFER_SELECT = {
  id: true,
  status: true,
  createdAt: true,
  student: { select: { id: true, fullName: true } },
  fromCircle: { select: { id: true, name: true } },
  toCircle: { select: { id: true, name: true } },
} as const;

type TransferRow = {
  id: string;
  status: string;
  createdAt: Date;
  student: { id: string; fullName: string };
  fromCircle: { id: string; name: string } | null;
  toCircle: { id: string; name: string };
};

const toTransfer = ({ student, ...row }: TransferRow) => ({ ...row, student: { id: student.id, name: student.fullName } });

/** The administration's view of who answers for what: supervisor, her teachers, their circles and students. */
@Injectable()
export class AdminStaffService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly audit: AuditService,
    private readonly accounts: AdminService,
    private readonly supervisors: SupervisorService,
    private readonly notifications: NotificationsService,
    private readonly plans: PlanService,
  ) {}

  async supervisorDetail(supervisorId: string) {
    const supervisor = await this.prisma.user.findFirst({ where: { id: supervisorId, role: 'SUPERVISOR' }, select: STAFF_SELECT });
    if (!supervisor) throw notFound();
    const account = toStaff(supervisor);

    // A supervisor with no teachers yet answers for nothing, which the page shows as empty.
    const [overview, teachers, transfers, announcements] = await Promise.all([
      this.supervisors.supervisorOverview(supervisorId),
      this.prisma.user.findMany({
        where: supervisedTeacher(supervisorId),
        orderBy: { fullName: 'asc' },
        select: {
          id: true,
          fullName: true,
          status: true,
          taughtCircles: {
            where: { archivedAt: null },
            select: { id: true, name: true, _count: { select: { memberships: { where: { leftAt: null } } } } },
          },
        },
      }),
      this.prisma.transferRequest.findMany({
        where: { status: { in: [...OPEN_TRANSFER] }, OR: [{ toCircle: supervisedCircle(supervisorId) }, { fromCircle: supervisedCircle(supervisorId) }] },
        orderBy: { createdAt: 'desc' },
        select: TRANSFER_SELECT,
      }),
      this.prisma.announcement.findMany({
        where: { OR: [{ supervisorId }, { circle: supervisedCircle(supervisorId) }] },
        orderBy: { createdAt: 'desc' },
        take: RECENT_ANNOUNCEMENTS,
        select: {
          id: true,
          title: true,
          publishedAt: true,
          createdAt: true,
          circle: { select: { id: true, name: true } },
          author: { select: { id: true, fullName: true } },
        },
      }),
    ]);

    return {
      account,
      stats: overview.stats,
      circles: overview.circles,
      teachers: teachers.map(({ id, fullName, status, taughtCircles }) => ({
        id,
        name: fullName,
        status,
        circles: taughtCircles.map(({ id: circleId, name, _count }) => ({ id: circleId, name, students: _count.memberships })),
      })),
      transfers: transfers.map(toTransfer),
      announcements: announcements.map(({ author, ...row }) => ({ ...row, author: author?.fullName ?? null })),
    };
  }

  async teacherDetail(teacherId: string) {
    const teacher = await this.prisma.user.findFirst({ where: { id: teacherId, role: 'TEACHER' }, select: STAFF_SELECT });
    if (!teacher) throw notFound();
    const account = toStaff(teacher);

    const [overview, transfers] = await Promise.all([
      this.supervisors.teacherOverview(teacherId),
      this.prisma.transferRequest.findMany({
        where: {
          status: { in: [...OPEN_TRANSFER] },
          OR: [{ toCircle: { teacherId } }, { fromCircle: { teacherId } }],
        },
        orderBy: { createdAt: 'desc' },
        select: TRANSFER_SELECT,
      }),
    ]);

    return {
      account,
      ...overview,
      transfers: transfers.map(toTransfer),
    };
  }

  /** Assigns a teacher to a supervisor, or leaves her without one. Her circles and their students go with her. */
  async moveTeacher(admin: StaffActor, teacherId: string, supervisorId: string | null): Promise<void> {
    const teacher = await this.prisma.user.findFirst({ where: { id: teacherId, role: 'TEACHER' }, select: { supervisorId: true, section: true } });
    if (!teacher) throw notFound();
    if (teacher.supervisorId === supervisorId) return;
    if (supervisorId) await this.accounts.assertSupervisor(supervisorId, teacher.section);

    await this.prisma.user.update({ where: { id: teacherId }, data: { supervisorId } });
    await this.audit.record(admin, 'teacher.assign_supervisor', { type: 'user', id: teacherId }, { supervisorId });
  }

  /** Sets the day plans in the circle begin, or clears it to follow the track. Plans not yet worked on move with it. */
  async setCirclePlanStart(admin: StaffActor, circleId: string, startsOn: string | null): Promise<{ moved: number; begun: number }> {
    await this.activeCircle(circleId);
    const result = await this.plans.setCircleStartDate(circleId, startsOn === null ? null : new Date(`${startsOn}T00:00:00Z`));
    await this.audit.record(admin, 'circle.plan_start', { type: 'circle', id: circleId }, { startsOn, ...result });
    return result;
  }

  async updateCircle(admin: StaffActor, circleId: string, dto: UpdateAdminCircleDto): Promise<void> {
    const circle = await this.activeCircle(circleId);
    const teacherId = dto.teacherId === undefined ? circle.teacherId : dto.teacherId;
    const teacherChanged = teacherId !== circle.teacherId;

    if (teacherId && teacherChanged) {
      // Any active teacher without a circle. The circle then reaches her supervisor.
      const teacher = await this.prisma.user.findFirst({
        where: { id: teacherId, role: 'TEACHER', status: 'ACTIVE' },
        select: { taughtCircles: { where: { archivedAt: null }, select: { id: true } } },
      });
      if (!teacher) throw notFound();
      if (teacher.taughtCircles.length > 0) throw new ApiError(409, 'teacher_busy');
      await assertTeacherFitsCircle(this.prisma, circleId, teacherId);
    }
    if (dto.capacity !== undefined) {
      const size = await this.prisma.circleMembership.count({ where: { circleId, leftAt: null } });
      if (dto.capacity < size) throw new ApiError(409, 'capacity_below_students');
    }
    if (dto.trackId) {
      const track = await this.prisma.trackTemplate.findUnique({ where: { id: dto.trackId }, select: { id: true } });
      if (!track) throw new ApiError(400, 'unknown_track');
      await assertTrackFitsCircle(this.prisma, circleId, dto.trackId);
    }
    if (dto.recitationMode !== undefined || teacherChanged) await assertRecitationFitsCircle(this.prisma, { circleId, teacherId, mode: dto.recitationMode });

    await this.prisma.$transaction([
      this.prisma.circle.update({
        where: { id: circleId },
        data: {
          name: dto.name,
          capacity: dto.capacity,
          teacherId,
          trackTemplateId: dto.trackId,
          hasRecitation: dto.hasRecitation,
          recitationMode: dto.recitationMode,
          consolidationDays: dto.consolidationDays,
          attendanceEndsAt: dto.attendanceEndsAt,
        },
      }),
      // The previous teacher can no longer reach these students, so her upcoming sessions can't take place.
      ...(teacherChanged && circle.teacherId
        ? [this.prisma.liveSession.updateMany({ where: { circleId, teacherId: circle.teacherId, status: 'SCHEDULED' }, data: { status: 'CANCELLED' } })]
        : []),
    ]);
    await this.audit.record(admin, 'circle.update', { type: 'circle', id: circleId }, { ...dto });
  }

  /**
   * Removes the circle only: its students go back to awaiting assignment, keeping their plans and records, and the
   * circle leaves every list. Its history stays, so marks, sessions and certificates given in it are not lost.
   */
  async archiveCircle(admin: StaffActor, circleId: string): Promise<void> {
    await this.activeCircle(circleId);
    const members = await this.prisma.circleMembership.findMany({ where: { circleId, leftAt: null }, select: { studentId: true } });
    for (const { studentId } of members) await this.supervisors.removeFromCircle(admin, circleId, studentId);
    await this.supervisors.archiveEmptyCircle(admin, circleId);
  }

  async assignStudent(admin: StaffActor, circleId: string, studentId: string): Promise<void> {
    await this.activeCircle(circleId);
    await this.supervisors.enrollStudent(admin, circleId, studentId);
  }

  async removeStudent(admin: StaffActor, circleId: string, studentId: string): Promise<void> {
    await this.supervisors.removeFromCircle(admin, circleId, studentId);
  }

  /** The administration's own request needs no permission step, but the new teacher still accepts it. */
  async requestTransfer(admin: StaffActor, { studentId, toCircleId }: RequestTransferDto) {
    const circle = await this.activeCircle(toCircleId);
    if (!circle.teacherId) throw new ApiError(409, 'circle_has_no_teacher');
    const membership = await this.prisma.circleMembership.findFirst({ where: { studentId, leftAt: null }, select: { circleId: true } });
    if (!membership) throw notFound();
    if (membership.circleId === toCircleId) throw new ApiError(409, 'already_in_circle');
    await assertStudentFitsCircle(this.prisma, toCircleId, studentId);

    try {
      const transfer = await this.prisma.transferRequest.create({
        data: { studentId, fromCircleId: membership.circleId, toCircleId, requestedById: admin.id, status: 'PENDING_TEACHER' },
        select: { id: true, status: true },
      });
      await this.audit.record(admin, 'transfer.request', { type: 'transfer', id: transfer.id }, { studentId, toCircleId });
      await this.notifications.transferAwaitsTeacher(transfer.id);
      return transfer;
    } catch (error) {
      if (isUniqueViolation(error)) throw new ApiError(409, 'transfer_in_progress');
      throw error;
    }
  }

  async cancelTransfer(admin: StaffActor, transferId: string): Promise<void> {
    const { count } = await this.prisma.transferRequest.updateMany({
      where: { id: transferId, status: { in: [...OPEN_TRANSFER] } },
      data: { status: 'CANCELLED' },
    });
    if (count !== 1) throw notFound();
    await this.audit.record(admin, 'transfer.cancel', { type: 'transfer', id: transferId });
  }

  private async activeCircle(circleId: string) {
    const circle = await this.prisma.circle.findFirst({
      where: { id: circleId, archivedAt: null },
      select: { id: true, teacherId: true },
    });
    if (!circle) throw notFound();
    return circle;
  }
}
