import { Injectable } from '@nestjs/common';
import { StaffAuthService } from '../auth/staff-auth.service.js';
import { isAdministrationRole, type StaffActor } from '../auth/staff.decorators.js';
import { TokensService } from '../auth/tokens.service.js';
import { ApiError } from '../common/api-error.js';
import { assertRecitationFitsCircle } from '../common/circle-recitation.js';
import { assertStudentsOfSection, assertTrackFitsSection } from '../common/sections.js';
import { isUniqueViolation, pageArgs } from '../common/staff-api.js';
import type { StudentSection } from '../generated/prisma/enums.js';
import { AuditService } from '../prisma/audit.service.js';
import { SettingsService } from '../program/settings.service.js';
import { PHONE_SELECT, phoneOf } from '../common/student-phone.js';
import type { Prisma } from '../generated/prisma/client.js';
import { PrismaService } from '../prisma/prisma.service.js';
import { NotificationsService } from '../program/notifications.service.js';
import { effectiveRecitationMode } from '../program/plan-engine.js';
import { PlanService } from '../program/plan.service.js';
import { assertOpenTrack } from '../supervisor/circle-track.js';
import type {
  CreateAdminCircleDto,
  CreateStaffDto,
  CreateStudentDto,
  ListAuditDto,
  ListStaffDto,
  ListStudentsDto,
  ListTransfersDto,
  UpdateStaffDto,
} from './admin.schemas.js';

const notFound = () => new ApiError(404, 'not_found');

export const STAFF_SELECT = {
  id: true,
  fullName: true,
  email: true,
  phone: true,
  role: true,
  status: true,
  section: true,
  supervisor: { select: { id: true, fullName: true } },
  rank: { select: { id: true, name: true } },
  correctionTracks: { select: { trackTemplate: { select: { id: true, name: true } } } },
  createdAt: true,
  staffCredential: { select: { passwordHash: true } },
} as const;

type StaffRow = {
  id: string;
  fullName: string;
  email: string | null;
  phone: string | null;
  role: string;
  status: string;
  section: string;
  supervisor: { id: string; fullName: string } | null;
  rank: { id: string; name: string } | null;
  correctionTracks: { trackTemplate: { id: string; name: string } }[];
  createdAt: Date;
  staffCredential: { passwordHash: string | null } | null;
};


export const toStaff = ({ staffCredential, fullName, supervisor, correctionTracks, ...row }: StaffRow) => ({
  ...row,
  /** A correction teacher's tracks. Empty for everyone else. */
  correctionTracks: correctionTracks.map(({ trackTemplate }) => trackTemplate),
  name: fullName,
  supervisor: supervisor && { id: supervisor.id, name: supervisor.fullName },
  // Whether a password exists, never the hash.
  passwordSet: Boolean(staffCredential?.passwordHash),
});

/** A student without a circle, by where her admission stands. Only an accepted one waits for a circle. */
const WITHOUT_CIRCLE = { awaitingAssignment: 'ACCEPTED', awaitingAdmission: 'PENDING', rejected: 'REJECTED', waitlisted: 'WAITLISTED' } as const;
const CIRCLELESS_STATUS = { ACCEPTED: 'awaitingAssignment', PENDING: 'awaitingAdmission', REJECTED: 'rejected', WAITLISTED: 'waitlisted' } as const;

@Injectable()
export class AdminService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly audit: AuditService,
    private readonly staffAuth: StaffAuthService,
    private readonly tokens: TokensService,
    private readonly plans: PlanService,
    private readonly notifications: NotificationsService,
    private readonly settings: SettingsService,
  ) {}

  async listStaff(query: ListStaffDto) {
    const { trackId, assigned } = query;
    const where: Prisma.UserWhereInput = {
      role: query.role ?? { not: 'STUDENT' as const },
      ...(query.supervisorId ? { supervisorId: query.supervisorId === 'none' ? null : query.supervisorId } : {}),
      AND: [
        ...(trackId
          ? [{ OR: [{ taughtCircles: { some: { archivedAt: null, trackTemplateId: trackId } } }, { correctionTracks: { some: { trackTemplateId: trackId } } }] }]
          : []),
        ...(assigned === 'yes' ? [{ OR: [{ taughtCircles: { some: { archivedAt: null } } }, { correctionTracks: { some: {} } }] }] : []),
        ...(assigned === 'no' ? [{ taughtCircles: { none: { archivedAt: null } }, correctionTracks: { none: {} } }] : []),
      ],
      ...(query.status ? { status: query.status } : {}),
      ...(query.section ? { section: query.section } : {}),
      ...(query.search
        ? {
            OR: [
              { fullName: { contains: query.search, mode: 'insensitive' as const } },
              { email: { contains: query.search, mode: 'insensitive' as const } },
              { phone: { contains: query.search.replace(/[\s-]/g, '') } },
            ],
          }
        : {}),
    };
    const [total, items] = await Promise.all([
      this.prisma.user.count({ where }),
      this.prisma.user.findMany({ where, ...pageArgs(query), orderBy: { createdAt: 'desc' }, select: STAFF_SELECT }),
    ]);
    return { total, items: await this.withAssignments(items.map(toStaff)) };
  }

  /** What each account answers for: a supervisor for her teachers' circles, a teacher for her own. */
  private async withAssignments(rows: ReturnType<typeof toStaff>[]) {
    const teacherIds = rows.filter(({ role }) => role === 'TEACHER').map(({ id }) => id);
    const supervisorIds = rows.filter(({ role }) => role === 'SUPERVISOR').map(({ id }) => id);
    const [circles, teachers] = await Promise.all([
      this.prisma.circle.findMany({
        where: { archivedAt: null, OR: [{ teacherId: { in: teacherIds } }, { teacher: { is: { supervisorId: { in: supervisorIds } } } }] },
        orderBy: { createdAt: 'asc' },
        select: {
          id: true,
          name: true,
          teacherId: true,
          teacher: { select: { supervisorId: true } },
          _count: { select: { memberships: { where: { leftAt: null } } } },
        },
      }),
      this.prisma.user.groupBy({ by: ['supervisorId'], where: { role: 'TEACHER', supervisorId: { in: supervisorIds } }, _count: true }),
    ]);

    return rows.map((row) => {
      const isSupervisor = row.role === 'SUPERVISOR';
      const own = circles.filter(({ teacher, teacherId }) => (isSupervisor ? teacher?.supervisorId === row.id : teacherId === row.id));
      return {
        ...row,
        circles: own.map(({ id, name, _count }) => ({ id, name, students: _count.memberships })),
        students: own.reduce((sum, { _count }) => sum + _count.memberships, 0),
        teachers: isSupervisor ? (teachers.find(({ supervisorId }) => supervisorId === row.id)?._count ?? 0) : null,
      };
    });
  }

  /**
   * The administration sets the password and hands it over with the sign-in page. Without one, the account has no
   * password until its owner sets one through the single-use link returned here.
   */
  async createStaff(admin: StaffActor, { password, correctionTrackIds, ...dto }: CreateStaffDto) {
    // Only an administrator makes administration accounts, so no employee can make one above their own rank.
    if (admin.role !== 'ADMIN' && (isAdministrationRole(dto.role) || dto.rankId)) throw new ApiError(403, 'forbidden');
    if (dto.rankId) await this.assertRank(dto.rankId);
    if (dto.supervisorId) await this.assertSupervisor(dto.supervisorId, dto.section);
    if (correctionTrackIds?.length) await this.assertTracks(correctionTrackIds);
    const passwordHash = password ? await this.staffAuth.hashNewPassword(password, dto) : undefined;
    if (dto.circleId) {
      const free = await this.prisma.circle.findFirst({ where: { id: dto.circleId, teacherId: null, archivedAt: null }, select: { id: true } });
      if (!free) throw new ApiError(409, 'circle_not_free');
      await assertStudentsOfSection(this.prisma, dto.circleId, dto.section);
    }
    try {
      const user = await this.prisma.user.create({
        data: {
          fullName: dto.fullName,
          email: dto.email,
          phone: dto.phone,
          role: dto.role,
          section: dto.section,
          supervisorId: dto.supervisorId,
          rankId: dto.rankId,
          staffCredential: { create: passwordHash ? { passwordHash, passwordChangedAt: new Date() } : {} },
          ...(correctionTrackIds?.length
            ? { correctionTracks: { createMany: { data: correctionTrackIds.map((trackTemplateId) => ({ trackTemplateId })) } } }
            : {}),
        },
        select: STAFF_SELECT,
      });
      if (dto.circleId) {
        // The condition means two new teachers can't take the same circle.
        const { count } = await this.prisma.circle.updateMany({ where: { id: dto.circleId, teacherId: null }, data: { teacherId: user.id } });
        if (count !== 1) {
          await this.prisma.user.delete({ where: { id: user.id } });
          throw new ApiError(409, 'circle_not_free');
        }
      }
      await this.audit.record(
        admin,
        'staff.create',
        { type: 'user', id: user.id },
        {
          role: dto.role,
          rankId: dto.rankId ?? null,
          supervisorId: dto.supervisorId ?? null,
          passwordSetByAdmin: Boolean(passwordHash),
          correctionTracks: correctionTrackIds?.length ?? 0,
        },
      );
      if (passwordHash) return { staff: toStaff(user) };
      return { staff: toStaff(user), ...(await this.staffAuth.issueSetupToken(user.id)) };
    } catch (error) {
      if (isUniqueViolation(error)) throw new ApiError(409, 'identity_taken');
      throw error;
    }
  }

  async updateStaff(admin: StaffActor, staffId: string, { correctionTrackIds, ...dto }: UpdateStaffDto) {
    // Stops an administrator from locking out the last way in by accident.
    if (staffId === admin.id && (dto.status || dto.role || dto.rankId !== undefined)) throw new ApiError(409, 'cannot_change_own_account');
    const staff = await this.staffOrThrow(staffId, admin);
    const roleChanged = dto.role !== undefined && dto.role !== staff.role;

    if (correctionTrackIds !== undefined) {
      if (staff.role !== 'TEACHER' || (dto.role && dto.role !== 'TEACHER')) {
        if (correctionTrackIds.length > 0) throw new ApiError(400, 'only_teachers_correct');
      } else {
        await this.assertTracks(correctionTrackIds);
      }
    }
    if (dto.rankId !== undefined) {
      if (admin.role !== 'ADMIN') throw new ApiError(403, 'forbidden');
      const isEmployee = staff.role === 'EMPLOYEE';
      // An employee always has one. A teacher or supervisor may have one, to work in the administration too.
      if (dto.rankId ? staff.role === 'ADMIN' : isEmployee) throw new ApiError(400, 'only_employees_have_rank');
      if (dto.rankId) await this.assertRank(dto.rankId);
    }
    if (roleChanged) {
      if (isAdministrationRole(staff.role)) throw new ApiError(409, 'admin_role_fixed');
      // A supervisor has no circle of her own, so a teacher hands hers over first.
      const circles = await this.prisma.circle.count({ where: { teacherId: staffId, archivedAt: null } });
      if (circles > 0) throw new ApiError(409, 'teacher_has_circles');
      // A supervisor's teachers go to another supervisor first, so none is left unseen by mistake.
      const teachers = await this.prisma.user.count({ where: { supervisorId: staffId } });
      if (teachers > 0) throw new ApiError(409, 'supervisor_has_teachers');
    }
    // An account keeps at least one way to sign in.
    const email = dto.email === undefined ? staff.email : dto.email;
    const phone = dto.phone === undefined ? staff.phone : dto.phone;
    if (!email && !phone) throw new ApiError(400, 'identity_required');

    if (dto.status === 'SUSPENDED') {
      const circles = await this.prisma.circle.count({ where: { teacherId: staffId, archivedAt: null } });
      if (circles > 0) throw new ApiError(409, 'teacher_has_circles');
    }
    // Her circles' students are of her section, so the section moves only when they are all of the new one,
    // as when an account was filed under the wrong section. An empty circle moves with her.
    if (dto.section && dto.section !== staff.section) {
      const circles = await this.prisma.circle.findMany({ where: { teacherId: staffId, archivedAt: null }, select: { id: true } });
      for (const { id } of circles) await assertStudentsOfSection(this.prisma, id, dto.section);
      // A supervisor serves her own section, so her teachers go to another supervisor before she moves.
      if (staff.role === 'SUPERVISOR' && (await this.prisma.user.count({ where: { supervisorId: staffId } })) > 0) {
        throw new ApiError(409, 'supervisor_has_teachers');
      }
    }
    // A teacher who moves to the other section leaves her supervisor, who serves the section she left.
    const leavesSupervisor = staff.role === 'TEACHER' && staff.supervisorId !== null && dto.section !== undefined && dto.section !== staff.section;

    // Whoever changes between teacher and supervisor leaves the administration, unless a rank is sent with the change.
    const rankId = roleChanged ? (dto.rankId ?? null) : dto.rankId;
    const rankChanged = rankId !== undefined && rankId !== staff.rankId;
    // Gaining or losing the second role, not moving between ranks.
    const secondRoleChanged = staff.role !== 'EMPLOYEE' && rankChanged && (rankId === null || staff.rankId === null);

    try {
      // A supervisor has no supervisor of her own.
      const data = { ...dto, rankId, ...((roleChanged && dto.role === 'SUPERVISOR') || leavesSupervisor ? { supervisorId: null } : {}) };
      // A teacher who becomes a supervisor corrects no longer. Otherwise the tracks sent replace hers.
      const tracks = roleChanged && dto.role === 'SUPERVISOR' ? [] : correctionTrackIds;
      const updated = await this.prisma.user.update({
        where: { id: staffId },
        data: {
          ...data,
          ...(tracks !== undefined
            ? { correctionTracks: { deleteMany: {}, createMany: { data: tracks.map((trackTemplateId) => ({ trackTemplateId })) } } }
            : {}),
        },
        select: STAFF_SELECT,
      });
      // A new role signs in again, and so does a teacher or supervisor given a second role or left with one.
      if (dto.status === 'SUSPENDED' || roleChanged || secondRoleChanged) await this.tokens.revokeAllForUser(staffId);
      // Which contact details changed, not their values.
      await this.audit.record(
        admin,
        'staff.update',
        { type: 'user', id: staffId },
        {
          status: dto.status ?? null,
          role: roleChanged ? dto.role : null,
          section: dto.section ?? null,
          rankId: rankChanged ? rankId : null,
          ...(rankChanged && rankId === null ? { rankRemoved: true } : {}),
          correctionTracks: correctionTrackIds?.length ?? null,
          emailChanged: dto.email !== undefined,
          phoneChanged: dto.phone !== undefined,
        },
      );
      return toStaff(updated);
    } catch (error) {
      if (isUniqueViolation(error)) throw new ApiError(409, 'identity_taken');
      throw error;
    }
  }

  /**
   * For an account made by mistake or no longer needed. Her past records stay, without her name on them,
   * so suspending is the choice whenever she may come back.
   */
  async deleteStaff(admin: StaffActor, staffId: string): Promise<void> {
    if (staffId === admin.id) throw new ApiError(409, 'cannot_change_own_account');
    const staff = await this.staffOrThrow(staffId, admin);
    if (staff.role === 'ADMIN') throw new ApiError(409, 'admin_role_fixed');
    const circles = await this.prisma.circle.count({ where: { teacherId: staffId, archivedAt: null } });
    if (circles > 0) throw new ApiError(409, 'teacher_has_circles');

    await this.prisma.$transaction([
      // Archived circles keep their teacher for the record, which would otherwise block the delete.
      this.prisma.circle.updateMany({ where: { teacherId: staffId }, data: { teacherId: null } }),
      this.prisma.user.delete({ where: { id: staffId } }),
    ]);
    await this.audit.record(admin, 'staff.delete', { type: 'user', id: staffId }, { role: staff.role });
  }

  /**
   * For a forgotten password: it is replaced by the one the administration sets. Without one, the password is cleared
   * and a new setup link is issued.
   */
  async resetStaffCredentials(admin: StaffActor, staffId: string, password?: string) {
    if (staffId === admin.id) throw new ApiError(409, 'cannot_change_own_account');
    const staff = await this.staffOrThrow(staffId, admin);
    const passwordHash = password ? await this.staffAuth.hashNewPassword(password, staff) : null;

    await this.prisma.staffCredential.upsert({
      where: { userId: staffId },
      update: {
        passwordHash,
        passwordChangedAt: passwordHash ? new Date() : undefined,
        failedAttempts: 0,
        lockedUntil: null,
      },
      create: passwordHash ? { userId: staffId, passwordHash, passwordChangedAt: new Date() } : { userId: staffId },
    });
    await this.tokens.revokeAllForUser(staffId);
    await this.audit.record(admin, 'staff.reset_credentials', { type: 'user', id: staffId }, { passwordSetByAdmin: Boolean(passwordHash) });
    if (passwordHash) return {};
    return this.staffAuth.issueSetupToken(staffId);
  }

  async listStudents(query: ListStudentsDto) {
    const where = {
      role: 'STUDENT' as const,
      ...(query.search ? { fullName: { contains: query.search, mode: 'insensitive' as const } } : {}),
      ...(query.country ? { country: query.country } : {}),
      ...(query.trackId ? { trackTemplateId: query.trackId } : {}),
      ...(query.section ? { section: query.section } : {}),
      ...(query.circleTime ? { circleTime: query.circleTime } : {}),
      ...(query.status === 'suspended' ? { status: 'SUSPENDED' as const } : {}),
      ...(query.status === 'active' ? { status: 'ACTIVE' as const, memberships: { some: { leftAt: null } } } : {}),
      ...(query.status && query.status in WITHOUT_CIRCLE
        ? { status: 'ACTIVE' as const, admissionStatus: WITHOUT_CIRCLE[query.status as keyof typeof WITHOUT_CIRCLE], memberships: { none: { leftAt: null } } }
        : {}),
      ...(query.circleId ? { AND: [{ memberships: { some: { circleId: query.circleId, leftAt: null } } }] } : {}),
    };
    const [circleTimeOf, total, items] = await Promise.all([
      this.settings.circleTimesById(),
      this.prisma.user.count({ where }),
      this.prisma.user.findMany({
        where,
        ...pageArgs(query),
        orderBy: { createdAt: 'desc' },
        select: {
          id: true,
          fullName: true,
          ...PHONE_SELECT,
          country: true,
          ageBand: true,
          circleTime: true,
          section: true,
          trackTemplate: { select: { id: true, name: true } },
          status: true,
          admissionStatus: true,
          createdAt: true,
          memberships: { where: { leftAt: null }, select: { circle: { select: { id: true, name: true } } } },
        },
      }),
    ]);
    return {
      total,
      items: items.map(({ fullName, memberships, trackTemplate, status, admissionStatus, circleTime, phone, contactPhone, ...row }) => ({
        ...row,
        phone: phoneOf({ phone, contactPhone }),
        circleTime: circleTimeOf(circleTime),
        admissionPending: admissionStatus === 'PENDING',
        name: fullName,
        track: trackTemplate,
        circle: memberships[0]?.circle ?? null,
        status: status === 'SUSPENDED' ? 'suspended' : memberships.length > 0 ? 'active' : CIRCLELESS_STATUS[admissionStatus],
      })),
    };
  }

  /** The student signs in with this number by code. They accept the pledges when they first complete sign-up. */
  async createStudent(admin: StaffActor, dto: CreateStudentDto) {
    const track = await this.prisma.trackTemplate.findFirst({ where: { id: dto.trackId, active: true }, select: { id: true, code: true, recitationMode: true } });
    if (!track) throw new ApiError(409, 'track_closed');
    assertTrackFitsSection(track.recitationMode, dto.section);
    if (dto.circleTime && !(await this.settings.circleTimesById())(dto.circleTime)) throw new ApiError(409, 'circle_time_closed');
    const original = { advanced: 'ADVANCED', steady: 'STEADY', stabilization: 'STABILIZATION' } as const;
    const email = dto.email?.toLowerCase() ?? null;
    // Her Google or Apple sign-in finds the account by this email, so it must be no one else's.
    if (email && (await this.prisma.user.count({ where: { OR: [{ email }, { contactEmail: { equals: email, mode: 'insensitive' } }] } })) > 0) {
      throw new ApiError(409, 'identity_taken');
    }
    try {
      const student = await this.prisma.user.create({
        data: {
          fullName: dto.fullName,
          phone: dto.phone ?? null,
          contactEmail: email,
          admissionStatus: dto.admission,
          admissionDecidedAt: dto.admission === 'ACCEPTED' ? new Date() : null,
          country: dto.country,
          region: dto.region ?? null,
          city: dto.city ?? null,
          section: dto.section,
          circleTime: dto.circleTime ?? null,
          trackTemplateId: track.id,
          trackId: original[track.code as keyof typeof original] ?? null,
        },
        select: { id: true },
      });
      await this.audit.record(admin, 'student.create', { type: 'student', id: student.id }, { admission: dto.admission, byEmail: Boolean(email) });
      return student;
    } catch (error) {
      if (isUniqueViolation(error)) throw new ApiError(409, 'identity_taken');
      throw error;
    }
  }

  async listCircles() {
    const circles = await this.prisma.circle.findMany({
      where: { archivedAt: null },
      orderBy: { createdAt: 'asc' },
      select: {
        id: true,
        name: true,
        capacity: true,
        hasRecitation: true,
        recitationMode: true,
        consolidationDays: true,
        attendanceEndsAt: true,
        planStartsOn: true,
        teacher: { select: { id: true, fullName: true, section: true, supervisor: { select: { id: true, fullName: true } } } },
        trackTemplate: { select: { id: true, name: true, recitationMode: true } },
        _count: { select: { memberships: { where: { leftAt: null } } } },
      },
    });
    return circles.map(({ _count, teacher, trackTemplate, planStartsOn, ...circle }) => ({
      ...circle,
      /** The day its students' plans begin, as YYYY-MM-DD. Null follows the track. */
      planStartsOn: planStartsOn?.toISOString().slice(0, 10) ?? null,
      /** How its students recite: its own mode, or else its track's, as its teacher's section allows. */
      effectiveRecitationMode: effectiveRecitationMode(trackTemplate?.recitationMode, circle, teacher?.section),
      teacher: teacher && { id: teacher.id, name: teacher.fullName, section: teacher.section },
      supervisor: teacher?.supervisor ? { id: teacher.supervisor.id, name: teacher.supervisor.fullName } : null,
      track: trackTemplate,
      students: _count.memberships,
    }));
  }

  async createCircle(admin: StaffActor, dto: CreateAdminCircleDto) {
    await assertOpenTrack(this.prisma, dto.trackId);
    if (dto.teacherId) {
      const teacher = await this.prisma.user.findFirst({
        where: { id: dto.teacherId, role: 'TEACHER', status: 'ACTIVE' },
        select: { taughtCircles: { where: { archivedAt: null }, select: { id: true } } },
      });
      if (!teacher) throw notFound();
      if (teacher.taughtCircles.length > 0) throw new ApiError(409, 'teacher_busy');
    }
    await assertRecitationFitsCircle(this.prisma, { teacherId: dto.teacherId, mode: dto.recitationMode ?? null });
    const circle = await this.prisma.circle.create({
      data: {
        name: dto.name,
        teacherId: dto.teacherId,
        capacity: dto.capacity,
        trackTemplateId: dto.trackId,
        hasRecitation: dto.hasRecitation,
        recitationMode: dto.recitationMode,
        consolidationDays: dto.consolidationDays,
        attendanceEndsAt: dto.attendanceEndsAt,
      },
      select: { id: true },
    });
    await this.audit.record(admin, 'circle.create', { type: 'circle', id: circle.id });
    return circle;
  }


  async listTransfers(query: ListTransfersDto) {
    const where = { status: query.status };
    const [total, items] = await Promise.all([
      this.prisma.transferRequest.count({ where }),
      this.prisma.transferRequest.findMany({
        where,
        ...pageArgs(query),
        orderBy: { createdAt: 'asc' },
        select: {
          id: true,
          status: true,
          createdAt: true,
          student: { select: { id: true, fullName: true } },
          fromCircle: { select: { id: true, name: true } },
          toCircle: { select: { id: true, name: true } },
        },
      }),
    ]);
    return {
      total,
      items: items.map(({ student, ...row }) => ({ ...row, student: { id: student.id, name: student.fullName } })),
    };
  }

  approveTransfer(admin: StaffActor, id: string) {
    return this.decideTransfer(admin, id, 'PENDING_TEACHER', 'transfer.approve');
  }

  rejectTransfer(admin: StaffActor, id: string) {
    return this.decideTransfer(admin, id, 'REJECTED', 'transfer.deny');
  }

  async listAudit(query: ListAuditDto) {
    const where = query.actorId ? { actorId: query.actorId } : {};
    const [total, items] = await Promise.all([
      this.prisma.auditLog.count({ where }),
      this.prisma.auditLog.findMany({ where, ...pageArgs(query), orderBy: { createdAt: 'desc' } }),
    ]);
    return { total, items };
  }

  private async decideTransfer(admin: StaffActor, id: string, status: 'PENDING_TEACHER' | 'REJECTED', action: string): Promise<void> {
    const { count } = await this.prisma.transferRequest.updateMany({ where: { id, status: 'PENDING_ADMIN' }, data: { status } });
    if (count !== 1) throw notFound();
    await this.audit.record(admin, action, { type: 'transfer', id });
    if (status === 'PENDING_TEACHER') await this.notifications.transferAwaitsTeacher(id);
    else await this.notifications.transferDecided(id, false);
  }

  /**
   * The account an action is on. An employee manages teachers and supervisors only: never an administrator's
   * account, another employee's, or that of a teacher or supervisor with a rank, which would let them raise their own rank or
   * reach past it, such as by resetting her password.
   */
  private async staffOrThrow(staffId: string, actor: StaffActor) {
    const staff = await this.prisma.user.findFirst({
      where: { id: staffId, role: { not: 'STUDENT' } },
      select: { id: true, fullName: true, role: true, supervisorId: true, section: true, email: true, phone: true, rankId: true },
    });
    if (!staff) throw notFound();
    if (actor.role !== 'ADMIN' && (isAdministrationRole(staff.role) || staff.rankId)) throw new ApiError(403, 'forbidden');
    return staff;
  }

  /** Every track named exists. Any track may be one a teacher corrects, whatever its kind. */
  private async assertTracks(trackIds: string[]): Promise<void> {
    const found = await this.prisma.trackTemplate.count({ where: { id: { in: trackIds } } });
    if (found !== trackIds.length) throw new ApiError(404, 'track_not_found');
  }

  private async assertRank(rankId: string): Promise<void> {
    const rank = await this.prisma.staffRank.findUnique({ where: { id: rankId }, select: { id: true } });
    if (!rank) throw new ApiError(404, 'rank_not_found');
  }

  /** An active supervisor of the teacher's section: men supervise the men's section, and women the women's. */
  async assertSupervisor(supervisorId: string, section: StudentSection): Promise<void> {
    const supervisor = await this.prisma.user.findFirst({
      where: { id: supervisorId, role: 'SUPERVISOR', status: 'ACTIVE' },
      select: { section: true },
    });
    if (!supervisor) throw new ApiError(400, 'unknown_supervisor');
    if (supervisor.section !== section) throw new ApiError(409, 'section_mismatch');
  }
}
