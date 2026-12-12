import { Body, Controller, Delete, Get, HttpCode, Param, Post, Put, Query } from '@nestjs/common';
import { Throttle } from '@nestjs/throttler';
import { z } from 'zod';
import { CurrentUserId } from '../auth/current-user.decorator.js';
import { ANY_EMPLOYEE } from '../auth/permissions.js';
import { Public } from '../auth/public.decorator.js';
import { CurrentStaff, Dashboard, Permissions, Roles, type StaffActor } from '../auth/staff.decorators.js';
import { idSchema } from '../common/staff-api.js';
import {
  guestJoinSchema,
  guestTokenSchema,
  inviteTokenSchema,
  type LessonDto,
  lessonSchema,
  lessonsQuery,
  remindSchema,
  speakSchema,
} from './tadabbur-lessons.schemas.js';
import { TadabburLessonsService } from './tadabbur-lessons.service.js';

/** Setting lessons up belongs with the rest of the tadabbur content. */
@Dashboard()
@Roles('ADMIN')
@Permissions('content.manage')
@Controller('admin/tadabbur-lessons')
export class AdminTadabburLessonsController {
  constructor(private readonly lessons: TadabburLessonsService) {}

  @Get()
  list(@Query({ schema: lessonsQuery }) query: z.infer<typeof lessonsQuery>) {
    return this.lessons.listForSurah(query.surah);
  }

  @Get('staff')
  staff() {
    return this.lessons.staffOptions();
  }

  @Post()
  create(@CurrentStaff() staff: StaffActor, @Body({ schema: lessonSchema }) body: LessonDto) {
    return this.lessons.create(staff, body);
  }

  @Put(':id')
  update(@CurrentStaff() staff: StaffActor, @Param('id', { schema: idSchema }) id: string, @Body({ schema: lessonSchema }) body: LessonDto) {
    return this.lessons.update(staff, id, body);
  }

  /** A new invite link for the lesson's guest sheikh, ending the old one. */
  @Post(':id/invite')
  renewInvite(@CurrentStaff() staff: StaffActor, @Param('id', { schema: idSchema }) id: string) {
    return this.lessons.renewInvite(staff, id);
  }

  /** The guests' link: made the first time, then made anew, ending the old one. */
  @Post(':id/guest-link')
  renewGuestLink(@CurrentStaff() staff: StaffActor, @Param('id', { schema: idSchema }) id: string) {
    return this.lessons.renewGuestLink(staff, id);
  }

  @Delete(':id')
  @HttpCode(204)
  async cancel(@CurrentStaff() staff: StaffActor, @Param('id', { schema: idSchema }) id: string): Promise<void> {
    await this.lessons.cancel(staff, id);
  }
}

/** The lesson's sheikh and hosts, whatever their role. The service checks each one runs the lesson. */
@Dashboard()
@Roles('TEACHER', 'SUPERVISOR', 'ADMIN', 'EMPLOYEE')
@Permissions(ANY_EMPLOYEE)
@Controller('staff/tadabbur-lessons')
export class StaffTadabburLessonsController {
  constructor(private readonly lessons: TadabburLessonsService) {}

  @Get()
  mine(@CurrentStaff() staff: StaffActor) {
    return this.lessons.mine(staff);
  }

  @Get(':id')
  detail(@CurrentStaff() staff: StaffActor, @Param('id', { schema: idSchema }) id: string) {
    return this.lessons.detail(staff, id);
  }

  /** Opens the room and tells the students. Opening one already open just hands back a ticket. */
  @Post(':id/start')
  start(@CurrentStaff() staff: StaffActor, @Param('id', { schema: idSchema }) id: string) {
    return this.lessons.start(staff, id);
  }

  @Post(':id/ticket')
  ticket(@CurrentStaff() staff: StaffActor, @Param('id', { schema: idSchema }) id: string) {
    return this.lessons.hostTicket(staff, id);
  }

  @Post(':id/end')
  @HttpCode(204)
  async end(@CurrentStaff() staff: StaffActor, @Param('id', { schema: idSchema }) id: string): Promise<void> {
    await this.lessons.end(staff, id);
  }

  @Post(':id/mute-all')
  @HttpCode(204)
  async muteAll(@CurrentStaff() staff: StaffActor, @Param('id', { schema: idSchema }) id: string): Promise<void> {
    await this.lessons.muteAll(staff, id);
  }

  @Post(':id/remind')
  remind(@CurrentStaff() staff: StaffActor, @Param('id', { schema: idSchema }) id: string, @Body({ schema: remindSchema }) body: z.infer<typeof remindSchema>) {
    return this.lessons.remind(staff, id, body.studentId);
  }

  @Post(':id/students/:studentId/speak')
  @HttpCode(204)
  async speak(
    @CurrentStaff() staff: StaffActor,
    @Param('id', { schema: idSchema }) id: string,
    @Param('studentId', { schema: idSchema }) studentId: string,
    @Body({ schema: speakSchema }) body: z.infer<typeof speakSchema>,
  ): Promise<void> {
    await this.lessons.setSpeaking(staff, id, studentId, body.speaking);
  }

  @Post(':id/students/:studentId/lower-hand')
  @HttpCode(204)
  async lowerHand(
    @CurrentStaff() staff: StaffActor,
    @Param('id', { schema: idSchema }) id: string,
    @Param('studentId', { schema: idSchema }) studentId: string,
  ): Promise<void> {
    await this.lessons.lowerHand(staff, id, studentId);
  }

  @Post(':id/students/:studentId/remove')
  @HttpCode(204)
  async remove(
    @CurrentStaff() staff: StaffActor,
    @Param('id', { schema: idSchema }) id: string,
    @Param('studentId', { schema: idSchema }) studentId: string,
  ): Promise<void> {
    await this.lessons.removeFromRoom(staff, id, studentId);
  }

  @Post(':id/students/:studentId/confirm')
  @HttpCode(204)
  async confirm(
    @CurrentStaff() staff: StaffActor,
    @Param('id', { schema: idSchema }) id: string,
    @Param('studentId', { schema: idSchema }) studentId: string,
  ): Promise<void> {
    await this.lessons.confirm(staff, id, studentId);
  }

  @Post(':id/students/:studentId/reject')
  @HttpCode(204)
  async reject(
    @CurrentStaff() staff: StaffActor,
    @Param('id', { schema: idSchema }) id: string,
    @Param('studentId', { schema: idSchema }) studentId: string,
  ): Promise<void> {
    await this.lessons.reject(staff, id, studentId);
  }
}

// There is no student id in these routes: a student only ever reaches her own track's lessons.
@Controller('me/tadabbur-lessons')
export class StudentTadabburLessonsController {
  constructor(private readonly lessons: TadabburLessonsService) {}

  @Get()
  list(@CurrentUserId() id: string) {
    return this.lessons.forStudent(id);
  }

  /** A ticket for the room. Joining is her attendance. */
  @Post(':id/join')
  join(@CurrentUserId() studentId: string, @Param('id', { schema: idSchema }) id: string) {
    return this.lessons.join(studentId, id);
  }

  @Post(':id/attended')
  @HttpCode(204)
  async declare(@CurrentUserId() studentId: string, @Param('id', { schema: idSchema }) id: string): Promise<void> {
    await this.lessons.declare(studentId, id);
  }
}

/**
 * A sheikh from outside the platform, by the invite link the administration made for him. The secret in the link is
 * the only credential, so it is long and random, and guessing is slowed per IP.
 */
@Public()
@Throttle({ default: { limit: 60, ttl: 60_000 } })
@Controller('lesson-invites/:token')
export class LessonInvitesController {
  constructor(private readonly lessons: TadabburLessonsService) {}

  @Get()
  invite(@Param('token', { schema: inviteTokenSchema }) token: string) {
    return this.lessons.invite(token);
  }

  /** Opens the room when it is time, and hands back a ticket for it. */
  @Post('enter')
  enter(@Param('token', { schema: inviteTokenSchema }) token: string) {
    return this.lessons.guestEnter(token);
  }

  @Post('end')
  @HttpCode(204)
  async end(@Param('token', { schema: inviteTokenSchema }) token: string): Promise<void> {
    await this.lessons.guestEnd(token);
  }

  @Post('mute-all')
  @HttpCode(204)
  async muteAll(@Param('token', { schema: inviteTokenSchema }) token: string): Promise<void> {
    await this.lessons.guestMuteAll(token);
  }

  @Post('students/:studentId/speak')
  @HttpCode(204)
  async speak(
    @Param('token', { schema: inviteTokenSchema }) token: string,
    @Param('studentId', { schema: idSchema }) studentId: string,
    @Body({ schema: speakSchema }) body: z.infer<typeof speakSchema>,
  ): Promise<void> {
    await this.lessons.guestSetSpeaking(token, studentId, body.speaking);
  }

  @Post('students/:studentId/lower-hand')
  @HttpCode(204)
  async lowerHand(@Param('token', { schema: inviteTokenSchema }) token: string, @Param('studentId', { schema: idSchema }) studentId: string): Promise<void> {
    await this.lessons.guestLowerHand(token, studentId);
  }

  @Post('students/:studentId/remove')
  @HttpCode(204)
  async remove(@Param('token', { schema: inviteTokenSchema }) token: string, @Param('studentId', { schema: idSchema }) studentId: string): Promise<void> {
    await this.lessons.guestRemove(token, studentId);
  }
}

/**
 * A lesson's guests, by the one link the administration shares with them: no account, only a name. As with the
 * sheikh's link the secret is the only credential, so guessing is slowed per IP, and entering more so: every entry
 * is a new person in the room.
 */
@Public()
@Throttle({ default: { limit: 60, ttl: 60_000 } })
@Controller('lesson-guests/:token')
export class LessonGuestsController {
  constructor(private readonly lessons: TadabburLessonsService) {}

  @Get()
  link(@Param('token', { schema: guestTokenSchema }) token: string) {
    return this.lessons.guestLink(token);
  }

  /** A ticket to listen, while the room is open. */
  @Post('enter')
  @Throttle({ default: { limit: 10, ttl: 60_000 } })
  enter(@Param('token', { schema: guestTokenSchema }) token: string, @Body({ schema: guestJoinSchema }) body: z.infer<typeof guestJoinSchema>) {
    return this.lessons.guestJoin(token, body.name);
  }
}
