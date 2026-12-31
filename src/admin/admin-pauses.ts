import { Body, Controller, Delete, Get, HttpCode, Injectable, Param, Post, Put } from '@nestjs/common';
import { z } from 'zod';
import { CurrentStaff, Dashboard, Permissions, Roles, type StaffActor } from '../auth/staff.decorators.js';
import { ApiError } from '../common/api-error.js';
import { hijriPeriod } from '../common/hijri.js';
import { programDate } from '../common/program-day.js';
import { idSchema } from '../common/staff-api.js';
import { AuditService } from '../prisma/audit.service.js';
import { PrismaService } from '../prisma/prisma.service.js';
import { NotificationsService } from '../program/notifications.service.js';
import { currentPause, pausesFor, type StudentPause } from '../program/plan-pause.js';
import { StudentLeaveService } from '../program/student-leave.service.js';

// Days the plan stops, such as a stage exam week, set by the administration for the whole program, a track or a
// circle. While a pause lasts no new memorization opens, and its days count neither as missed nor as late.
// The students' leaves are listed with them, and given from the student's own file.

/** A pause may last up to two months. */
const MAX_PAUSE_DAYS = 62;
const DAY_MS = 24 * 60 * 60 * 1000;

/** The first day the plan goes on in each circle left out, as circle id to YYYY-MM-DD. */
const fromDaysSchema = z.record(idSchema, z.iso.date());

export const createPauseSchema = z
  .strictObject({
    scope: z.enum(['ALL', 'TRACK', 'CIRCLE']),
    trackId: idSchema.optional(),
    circleId: idSchema.optional(),
    /** Several circles at once, such as some circles of one track. Each gets its own pause. */
    circleIds: z.array(idSchema).min(1).max(300).optional(),
    /** Circles that go on with their plan during a pause of the program or of a track. */
    exceptCircleIds: z.array(idSchema).max(300).optional(),
    /** For those of them that do stop, and go on ahead of the rest. The others never stop. */
    exceptFromDays: fromDaysSchema.optional(),
    /** YYYY-MM-DD, both days included. */
    startsOn: z.iso.date(),
    endsOn: z.iso.date(),
    reason: z.string().trim().min(1).max(160),
    /** Whether the students it stops are told. On unless turned off. */
    notify: z.boolean().default(true),
  })
  .refine((dto) => dto.scope !== 'TRACK' || dto.trackId, { message: 'a track pause needs its track', path: ['trackId'] })
  .refine((dto) => dto.scope !== 'CIRCLE' || dto.circleId || dto.circleIds?.length, { message: 'a circle pause needs its circle', path: ['circleId'] })
  .refine((dto) => dto.scope !== 'CIRCLE' || !dto.exceptCircleIds?.length, { message: 'a pause of circles has no exceptions', path: ['exceptCircleIds'] })
  .refine((dto) => dto.endsOn >= dto.startsOn, { message: 'the pause must end on or after its start', path: ['endsOn'] });
export type CreatePauseDto = z.infer<typeof createPauseSchema>;

const exceptionsSchema = z.strictObject({
  circleIds: z.array(idSchema).max(300),
  /** Circles in circleIds that go on from a later day. The others go on now. Left out altogether, no day set before changes. */
  fromDays: fromDaysSchema.optional(),
});
type ExceptionsDto = z.infer<typeof exceptionsSchema>;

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
        exceptions: { orderBy: { circle: { name: 'asc' as const } }, select: { fromDay: true, circle: { select: { id: true, name: true } } } },
      },
    };
    // Apart, so many leaves don't push the program's own pauses off the list.
    const [pauses, leaves] = await Promise.all([
      this.prisma.planPause.findMany({ ...query, where: { endsOn, studentId: null }, take: 100 }),
      this.prisma.planPause.findMany({ ...query, where: { endsOn, studentId: { not: null } }, take: 300 }),
    ]);
    const rows = [...pauses, ...leaves].sort((a, b) => b.startsOn.getTime() - a.startsOn.getTime());
    return rows.map(({ startsOn, endsOn, track, circle, student, createdBy, exceptions, ...row }) => ({
      ...row,
      scope: student ? 'STUDENT' : track ? 'TRACK' : circle ? 'CIRCLE' : 'ALL',
      track,
      circle,
      student: student && { id: student.id, name: student.fullName },
      startsOn: iso(startsOn),
      endsOn: iso(endsOn),
      createdBy: createdBy?.fullName ?? null,
      /** Circles whose plan goes on during it, and since when. */
      exceptions: exceptions.map(({ circle: { id, name }, fromDay }) => ({ id, name, from: iso(fromDay) })),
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

    const exceptIds = [...new Set(dto.exceptCircleIds ?? [])];
    await this.assertCircles(exceptIds, trackId);
    const fromDayOf = (circleId: string) => this.exceptionDay(dto.exceptFromDays?.[circleId], startsOn, endsOn);
    const exceptions = exceptIds.map((circleId) => ({ circleId, fromDay: fromDayOf(circleId) }));

    // One pause per circle, so each can be removed on its own.
    const targets: (string | null)[] = circleIds.length > 0 ? circleIds : [null];
    const pauses = await this.prisma.planPause.createManyAndReturn({
      data: targets.map((circleId) => ({ trackId, circleId, startsOn, endsOn, reason: dto.reason, createdById: admin.id })),
      select: { id: true },
    });
    const pause = pauses[0];
    if (exceptions.length > 0) await this.prisma.planPauseException.createMany({ data: exceptions.map((exception) => ({ pauseId: pause.id, ...exception })) });
    for (const { id } of pauses) {
      await this.audit.record(admin, 'plan_pause.create', { type: 'plan_pause', id }, { scope: dto.scope, startsOn: dto.startsOn, endsOn: dto.endsOn, exceptCircleIds: exceptIds, exceptFromDays: dto.exceptFromDays });
    }

    let notified = 0;
    if (dto.notify && endsOn >= programDate()) {
      // Each is told the last day of her own pause: a circle left out never stops, or goes on ahead of the rest.
      const lastDays = new Map((await this.studentsOf(trackId, circleIds)).map((id) => [id, endsOn]));
      for (const { circleId, fromDay } of exceptions) {
        for (const id of await this.studentsOf(null, [circleId])) if (lastDays.has(id)) lastDays.set(id, new Date(fromDay.getTime() - DAY_MS));
      }
      for (const lastDay of new Set([...lastDays.values()].map((day) => day.getTime()))) {
        if (lastDay < startsOn.getTime()) continue;
        notified += await this.notifications.send(
          [...lastDays].filter(([, day]) => day.getTime() === lastDay).map(([id]) => id),
          {
            type: 'GENERAL',
            title: `إيقاف الخطة: ${dto.reason}`,
            body: `تتوقف الخطة ${hijriPeriod(startsOn, new Date(lastDay))}، فلا ورد جديد في هذه الأيام ولا تُحسب تأخيرًا.`,
            dedupeKey: `plan-pause:${pause.id}`,
          },
        );
      }
    }
    return { id: pause.id, ids: pauses.map(({ id }) => id), notified };
  }

  /** The day asked for, inside the days the circle would stop, or their first when none was: it goes on with no stop. */
  private exceptionDay(wanted: string | undefined, first: Date, endsOn: Date): Date {
    if (!wanted) return first;
    const day = dateOf(wanted);
    if (day < first || day > endsOn) throw new ApiError(400, 'exception_day_outside_pause');
    return day;
  }

  /** The circles exist, and are of the track when the pause is a track's. */
  private async assertCircles(circleIds: string[], trackId: string | null): Promise<void> {
    if (circleIds.length === 0) return;
    const count = await this.prisma.circle.count({ where: { id: { in: circleIds }, ...(trackId ? { trackTemplateId: trackId } : {}) } });
    if (count !== circleIds.length) throw new ApiError(404, 'not_found');
  }

  /**
   * Sets the circles that go on with their plan during a pause of the program or of a track, each now or from a day of
   * its own. The days one already stopped stay a pause. One taken off stops with the rest again, and one that went on
   * before today keeps its day, since the days since then were not a pause for it.
   */
  async setExceptions(admin: StaffActor, id: string, { circleIds: wanted, fromDays }: ExceptionsDto): Promise<{ notified: number }> {
    const today = programDate();
    const pause = await this.prisma.planPause.findUnique({
      where: { id },
      select: { startsOn: true, endsOn: true, trackId: true, circleId: true, studentId: true, exceptions: { select: { circleId: true, fromDay: true } } },
    });
    if (!pause) throw new ApiError(404, 'not_found');
    if (pause.circleId || pause.studentId) throw new ApiError(409, 'pause_has_no_exceptions');
    if (pause.endsOn < today) throw new ApiError(409, 'pause_not_running');
    const circleIds = [...new Set(wanted)];
    const had = new Map(pause.exceptions.map(({ circleId, fromDay }) => [circleId, fromDay]));
    await this.assertCircles(circleIds.filter((circleId) => !had.has(circleId)), pause.trackId);
    const first = pause.startsOn > today ? pause.startsOn : today;
    const changed = circleIds.flatMap((circleId) => {
      const current = had.get(circleId);
      if (current && (current < today || !fromDays)) return [];
      const fromDay = this.exceptionDay(fromDays?.[circleId], first, pause.endsOn);
      return current?.getTime() === fromDay.getTime() ? [] : [{ circleId, fromDay }];
    });

    const students = changed.length > 0 ? [...new Set(await this.studentsOf(null, changed.map(({ circleId }) => circleId)))] : [];
    const before = await pausesFor(this.prisma, students);
    await this.prisma.$transaction([
      this.prisma.planPauseException.deleteMany({ where: { pauseId: id, circleId: { notIn: circleIds } } }),
      ...changed.map(({ circleId, fromDay }) =>
        this.prisma.planPauseException.upsert({
          where: { pauseId_circleId: { pauseId: id, circleId } },
          create: { pauseId: id, circleId, fromDay },
          update: { fromDay },
        }),
      ),
    ]);
    await this.audit.record(admin, 'plan_pause.exceptions', { type: 'plan_pause', id }, { circleIds, fromDays });
    return { notified: await this.tellPlanIsBack(students, before, `plan-pause-except:${id}:${iso(today)}`) };
  }

  /** Tells the students whose plan was stopped today and no longer is. Another pause, or a leave, may still stop one. */
  private async tellPlanIsBack(students: string[], before: Map<string, StudentPause[]>, dedupeKey: string): Promise<number> {
    const today = programDate();
    const after = await pausesFor(this.prisma, students);
    return this.notifications.send(
      students.filter((studentId) => currentPause(before.get(studentId), today) && !currentPause(after.get(studentId), today)),
      { type: 'GENERAL', title: 'عادت خطتك من اليوم', body: 'انتهى إيقاف الخطة، {{فأكمل|فأكملي}} من الموضع الذي وقفت عنده.', dedupeKey },
    );
  }

  private async studentsOf(trackId: string | null, circleIds: string[]): Promise<string[]> {
    if (trackId) return this.notifications.resolve({ type: 'TRACK', trackTemplateId: trackId });
    if (circleIds.length === 0) return this.notifications.resolve({ type: 'ALL' });
    return (await Promise.all(circleIds.map((circleId) => this.notifications.resolve({ type: 'CIRCLE', circleId })))).flat();
  }

  /**
   * Brings the plan back today, ahead of the pause's last day. The days it already covered stay a pause, so they
   * don't turn late on anyone, unlike removing it. The students whose plan is back are told.
   */
  async end(admin: StaffActor, id: string): Promise<{ notified: number }> {
    const today = programDate();
    const pause = await this.prisma.planPause.findUnique({ where: { id }, select: { startsOn: true, endsOn: true, trackId: true, circleId: true, studentId: true } });
    if (!pause) throw new ApiError(404, 'not_found');
    if (pause.startsOn > today || pause.endsOn < today) throw new ApiError(409, 'pause_not_running');
    if (pause.studentId) {
      await this.leaves.end(admin, pause.studentId, 'ADMIN');
      return { notified: 1 };
    }
    const students = [...new Set(await this.studentsOf(pause.trackId, pause.circleId ? [pause.circleId] : []))];
    const before = await pausesFor(this.prisma, students);
    // Begun today, it covered no day yet.
    const running = { id, endsOn: { gte: today } };
    const { count } =
      pause.startsOn < today
        ? await this.prisma.planPause.updateMany({ where: running, data: { endsOn: new Date(today.getTime() - DAY_MS) } })
        : await this.prisma.planPause.deleteMany({ where: running });
    if (count !== 1) throw new ApiError(409, 'pause_not_running');
    await this.audit.record(admin, 'plan_pause.end', { type: 'plan_pause', id });
    return { notified: await this.tellPlanIsBack(students, before, `plan-pause-end:${id}`) };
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

  @Post(':id/end')
  @Permissions('tracks.manage')
  @HttpCode(200)
  end(@CurrentStaff() staff: StaffActor, @Param('id', { schema: idSchema }) id: string) {
    return this.pauses.end(staff, id);
  }

  @Put(':id/exceptions')
  @Permissions('tracks.manage')
  setExceptions(@CurrentStaff() staff: StaffActor, @Param('id', { schema: idSchema }) id: string, @Body({ schema: exceptionsSchema }) body: ExceptionsDto) {
    return this.pauses.setExceptions(staff, id, body);
  }

  @Delete(':id')
  @Permissions('tracks.manage')
  @HttpCode(204)
  async remove(@CurrentStaff() staff: StaffActor, @Param('id', { schema: idSchema }) id: string) {
    await this.pauses.remove(staff, id);
  }
}
