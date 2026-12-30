import { Body, Controller, Delete, Get, HttpCode, Injectable, Param, Post } from '@nestjs/common';
import { z } from 'zod';
import { CurrentStaff, Dashboard, Permissions, Roles, type StaffActor } from '../auth/staff.decorators.js';
import { ApiError } from '../common/api-error.js';
import { programDate } from '../common/program-day.js';
import { idSchema } from '../common/staff-api.js';
import { AuditService } from '../prisma/audit.service.js';
import { PrismaService } from '../prisma/prisma.service.js';
import { NotificationsService } from '../program/notifications.service.js';
import { StudentLeaveService } from '../program/student-leave.service.js';

// Days the plan stops, such as a stage exam week, set by the administration for the whole program, a track or a
// circle. While a pause lasts no new memorization opens, and its days count neither as missed nor as late.
// The students' leaves are listed with them, and given from the student's own file.

/** A pause may last up to two months. */
const MAX_PAUSE_DAYS = 62;
const DAY_MS = 24 * 60 * 60 * 1000;

export const createPauseSchema = z
  .strictObject({
    scope: z.enum(['ALL', 'TRACK', 'CIRCLE']),
    trackId: idSchema.optional(),
    circleId: idSchema.optional(),
    /** Several circles at once, such as some circles of one track. Each gets its own pause. */
    circleIds: z.array(idSchema).min(1).max(300).optional(),
    /** YYYY-MM-DD, both days included. */
    startsOn: z.iso.date(),
    endsOn: z.iso.date(),
    reason: z.string().trim().min(1).max(160),
    /** Whether the students it stops are told. On unless turned off. */
    notify: z.boolean().default(true),
  })
  .refine((dto) => dto.scope !== 'TRACK' || dto.trackId, { message: 'a track pause needs its track', path: ['trackId'] })
  .refine((dto) => dto.scope !== 'CIRCLE' || dto.circleId || dto.circleIds?.length, { message: 'a circle pause needs its circle', path: ['circleId'] })
  .refine((dto) => dto.endsOn >= dto.startsOn, { message: 'the pause must end on or after its start', path: ['endsOn'] });
export type CreatePauseDto = z.infer<typeof createPauseSchema>;

const dateOf = (value: string) => new Date(`${value}T00:00:00Z`);
const iso = (date: Date) => date.toISOString().slice(0, 10);

@Injectable()
export class AdminPausesService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly audit: AuditService,
    private readonly notifications: NotificationsService,
    private readonly leaves: StudentLeaveService,
  ) {}

  /** Pauses still running or coming, then the last ones that ended, newest first. */
  async list() {
    const today = programDate();
    const endsOn = { gte: new Date(today.getTime() - 90 * DAY_MS) };
    const query = {
      orderBy: [{ startsOn: 'desc' as const }],
      select: {
        id: true,
        startsOn: true,
        endsOn: true,
        reason: true,
        createdAt: true,
        track: { select: { id: true, name: true } },
        circle: { select: { id: true, name: true } },
        student: { select: { id: true, fullName: true } },
        createdBy: { select: { fullName: true } },
      },
    };
    // Apart, so many leaves don't push the program's own pauses off the list.
    const [pauses, leaves] = await Promise.all([
      this.prisma.planPause.findMany({ ...query, where: { endsOn, studentId: null }, take: 100 }),
      this.prisma.planPause.findMany({ ...query, where: { endsOn, studentId: { not: null } }, take: 300 }),
    ]);
    const rows = [...pauses, ...leaves].sort((a, b) => b.startsOn.getTime() - a.startsOn.getTime());
    return rows.map(({ startsOn, endsOn, track, circle, student, createdBy, ...row }) => ({
      ...row,
      scope: student ? 'STUDENT' : track ? 'TRACK' : circle ? 'CIRCLE' : 'ALL',
      track,
      circle,
      student: student && { id: student.id, name: student.fullName },
      startsOn: iso(startsOn),
      endsOn: iso(endsOn),
      createdBy: createdBy?.fullName ?? null,
      /** running: today is inside it; upcoming: it starts later; ended: it is over. */
      status: endsOn < today ? 'ended' : startsOn > today ? 'upcoming' : 'running',
    }));
  }

  async create(admin: StaffActor, dto: CreatePauseDto) {
    const startsOn = dateOf(dto.startsOn);
    const endsOn = dateOf(dto.endsOn);
    if ((endsOn.getTime() - startsOn.getTime()) / DAY_MS + 1 > MAX_PAUSE_DAYS) throw new ApiError(400, 'pause_too_long');
    const trackId = dto.scope === 'TRACK' ? dto.trackId! : null;
    const circleIds = dto.scope === 'CIRCLE' ? [...new Set([...(dto.circleIds ?? []), ...(dto.circleId ? [dto.circleId] : [])])] : [];
    if (trackId && (await this.prisma.trackTemplate.count({ where: { id: trackId } })) === 0) throw new ApiError(404, 'not_found');
    if (circleIds.length > 0 && (await this.prisma.circle.count({ where: { id: { in: circleIds } } })) !== circleIds.length) throw new ApiError(404, 'not_found');

    // One pause per circle, so each can be removed on its own.
    const targets: (string | null)[] = circleIds.length > 0 ? circleIds : [null];
    const pauses = await this.prisma.planPause.createManyAndReturn({
      data: targets.map((circleId) => ({ trackId, circleId, startsOn, endsOn, reason: dto.reason, createdById: admin.id })),
      select: { id: true },
    });
    const pause = pauses[0];
    for (const { id } of pauses) {
      await this.audit.record(admin, 'plan_pause.create', { type: 'plan_pause', id }, { scope: dto.scope, startsOn: dto.startsOn, endsOn: dto.endsOn });
    }

    let notified = 0;
    if (dto.notify && endsOn >= programDate()) {
      const recipients = trackId
        ? await this.notifications.resolve({ type: 'TRACK', trackTemplateId: trackId })
        : circleIds.length > 0
          ? (await Promise.all(circleIds.map((circleId) => this.notifications.resolve({ type: 'CIRCLE', circleId })))).flat()
          : await this.notifications.resolve({ type: 'ALL' });
      notified = await this.notifications.send(recipients, {
        type: 'GENERAL',
        title: `إيقاف الخطة: ${dto.reason}`,
        body: `تتوقف الخطة من ${dto.startsOn} إلى ${dto.endsOn}، فلا ورد جديد في هذه الأيام ولا تُحسب تأخيرًا.`,
        dedupeKey: `plan-pause:${pause.id}`,
      });
    }
    return { id: pause.id, ids: pauses.map(({ id }) => id), notified };
  }

  async remove(admin: StaffActor, id: string): Promise<void> {
    const leave = await this.prisma.planPause.findFirst({ where: { id, studentId: { not: null }, endsOn: { gte: programDate() } }, select: { studentId: true } });
    // A leave under way ends today: the days she was away stay a leave rather than turning late on her.
    if (leave) return this.leaves.end(admin, leave.studentId!, 'ADMIN');
    const { count } = await this.prisma.planPause.deleteMany({ where: { id } });
    if (count !== 1) throw new ApiError(404, 'not_found');
    await this.audit.record(admin, 'plan_pause.remove', { type: 'plan_pause', id });
  }
}

@Dashboard()
@Roles('ADMIN')
@Controller('admin/plan-pauses')
export class AdminPausesController {
  constructor(private readonly pauses: AdminPausesService) {}

  @Get()
  @Permissions('tracks.manage')
  list() {
    return this.pauses.list();
  }

  @Post()
  @Permissions('tracks.manage')
  create(@CurrentStaff() staff: StaffActor, @Body({ schema: createPauseSchema }) body: CreatePauseDto) {
    return this.pauses.create(staff, body);
  }

  @Delete(':id')
  @Permissions('tracks.manage')
  @HttpCode(204)
  async remove(@CurrentStaff() staff: StaffActor, @Param('id', { schema: idSchema }) id: string) {
    await this.pauses.remove(staff, id);
  }
}
