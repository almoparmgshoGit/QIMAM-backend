import { Injectable } from '@nestjs/common';
import { z } from 'zod';
import type { StaffActor } from '../auth/staff.decorators.js';
import { ApiError } from '../common/api-error.js';
import { supervisedCircle } from '../common/supervision.js';
import { assertTrackFitsSection } from '../common/sections.js';
import { idSchema, isUniqueViolation, phoneField, textField } from '../common/staff-api.js';
import type { StudentSection } from '../generated/prisma/enums.js';
import { AuditService } from '../prisma/audit.service.js';
import { PrismaService } from '../prisma/prisma.service.js';
import { AdmissionService } from '../program/admission.service.js';
import { PlanService } from '../program/plan.service.js';
import { assertStudentFitsCircle } from '../supervisor/circle-track.js';

/** A student added by a teacher or a supervisor straight into a circle. The circle gives the track and the section. */
export const intakeStudentSchema = z.strictObject({
  fullName: textField(120),
  phone: phoneField,
  country: textField(80),
  /** Given for a resident of Saudi Arabia. */
  region: textField(80).nullable().optional(),
  city: textField(80).nullable().optional(),
  /** A supervisor names the circle. A teacher with one circle may leave it out. */
  circleId: idSchema.optional(),
});
export type IntakeStudentDto = z.infer<typeof intakeStudentSchema>;

const ORIGINAL_TRACK = { advanced: 'ADVANCED', steady: 'STEADY', stabilization: 'STABILIZATION' } as const;

const notFound = () => new ApiError(404, 'not_found');

@Injectable()
export class StudentIntakeService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly audit: AuditService,
    private readonly plans: PlanService,
    private readonly admissions: AdmissionService,
  ) {}

  /** Into the teacher's own circle. */
  async addByTeacher(teacher: StaffActor, dto: IntakeStudentDto) {
    const circles = await this.prisma.circle.findMany({ where: { teacherId: teacher.id, archivedAt: null }, select: { id: true } });
    if (circles.length === 0) throw new ApiError(409, 'no_circle');
    const circleId = dto.circleId ?? (circles.length === 1 ? circles[0]!.id : null);
    if (!circleId) throw new ApiError(400, 'circle_required');
    if (!circles.some(({ id }) => id === circleId)) throw notFound();
    return this.createInCircle(teacher, circleId, dto);
  }

  /** Into a circle of one of the supervisor's teachers. */
  async addBySupervisor(supervisor: StaffActor, dto: IntakeStudentDto) {
    if (!dto.circleId) throw new ApiError(400, 'circle_required');
    const circle = await this.prisma.circle.findFirst({
      where: { id: dto.circleId, ...supervisedCircle(supervisor.id), archivedAt: null },
      select: { id: true },
    });
    if (!circle) throw notFound();
    return this.createInCircle(supervisor, circle.id, dto);
  }

  /**
   * Puts a student in a circle. Callers check access to the circle first. Shared with the supervisor's and the
   * administration's assignments, so every way into a circle passes the same checks.
   */
  async enroll(actor: StaffActor, circleId: string, studentId: string): Promise<void> {
    const student = await this.prisma.user.findFirst({ where: { id: studentId, role: 'STUDENT', status: 'ACTIVE' }, select: { id: true } });
    if (!student) throw notFound();
    await assertStudentFitsCircle(this.prisma, circleId, studentId);

    try {
      await this.prisma.$transaction(async (tx) => {
        // Serializes joins to this circle, so two at once can't pass the capacity check together.
        await tx.$queryRaw`SELECT pg_advisory_xact_lock(hashtextextended(${circleId}::text, 0))::text`;
        const circle = await tx.circle.findUniqueOrThrow({ where: { id: circleId }, select: { capacity: true } });
        const size = await tx.circleMembership.count({ where: { circleId, leftAt: null } });
        if (size >= circle.capacity) throw new ApiError(409, 'circle_full');
        await tx.circleMembership.create({ data: { studentId, circleId } });
      });
    } catch (error) {
      // The database allows one current circle per student, whatever arrives at the same moment.
      if (isUniqueViolation(error)) throw new ApiError(409, 'already_assigned');
      throw error;
    }
    // Staff may put a student in a circle before her admission test: joining it accepts her.
    await this.admissions.admitWithoutTest(actor, studentId);
    // Joining a circle is when the student's plan begins.
    await this.plans.startPlan(studentId);
    await this.audit.record(actor, 'student.assign', { type: 'student', id: studentId }, { circleId });
  }

  /**
   * The student signs in with this number by code, as any student the administration adds. When the circle can't take
   * her, she isn't kept: a student added from a circle belongs in it.
   */
  private async createInCircle(actor: StaffActor, circleId: string, dto: IntakeStudentDto) {
    const circle = await this.prisma.circle.findUniqueOrThrow({
      where: { id: circleId },
      select: {
        trackTemplate: { select: { id: true, code: true, recitationMode: true } },
        teacher: { select: { section: true } },
        memberships: { where: { leftAt: null }, take: 1, select: { student: { select: { section: true } } } },
      },
    });
    const track = circle.trackTemplate;
    if (!track) throw new ApiError(409, 'circle_has_no_track');
    const section = await this.sectionOf(actor, circle.teacher?.section ?? circle.memberships[0]?.student.section);
    assertTrackFitsSection(track.recitationMode, section);

    let studentId: string;
    try {
      const student = await this.prisma.user.create({
        data: {
          fullName: dto.fullName,
          phone: dto.phone,
          country: dto.country,
          region: dto.region ?? null,
          city: dto.city ?? null,
          section,
          trackTemplateId: track.id,
          trackId: ORIGINAL_TRACK[track.code as keyof typeof ORIGINAL_TRACK] ?? null,
        },
        select: { id: true },
      });
      studentId = student.id;
    } catch (error) {
      if (isUniqueViolation(error)) throw new ApiError(409, 'identity_taken');
      throw error;
    }

    try {
      await this.enroll(actor, circleId, studentId);
    } catch (error) {
      await this.prisma.user.delete({ where: { id: studentId } }).catch(() => undefined);
      throw error;
    }
    await this.audit.record(actor, 'student.create', { type: 'student', id: studentId }, { circleId });
    return { id: studentId };
  }

  /** The circle's own section, or for an empty circle with no teacher yet, the section of whoever adds her. */
  private async sectionOf(actor: StaffActor, circleSection: StudentSection | undefined): Promise<StudentSection> {
    if (circleSection) return circleSection;
    const staff = await this.prisma.user.findUniqueOrThrow({ where: { id: actor.id }, select: { section: true } });
    return staff.section;
  }
}
