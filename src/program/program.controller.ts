import { Body, Controller, Delete, Get, HttpCode, Param, Post, Put } from '@nestjs/common';
import { z } from 'zod';
import { scoreSchema } from '../common/score.js';
import { CurrentUserId } from '../auth/current-user.decorator.js';
import { CurrentStaff, Dashboard, Permissions, Roles, type StaffActor } from '../auth/staff.decorators.js';
import { idSchema, textField } from '../common/staff-api.js';
import { type AdmissionDecision, type AdmissionNotice, AdmissionService, type AssignTest } from './admission.service.js';
import {
  type RemoveWebPushDeviceDto,
  removeWebPushDeviceSchema,
  type WebPushDeviceDto,
  webPushDeviceSchema,
} from '../users/users.schemas.js';
import { NotificationsService } from './notifications.service.js';
import { PushService } from './push.service.js';

const decisionSchema = z.strictObject({
  accepted: z.boolean(),
  score: scoreSchema.nullable(),
  note: z.string().trim().max(500).nullable(),
  /** The track the tester chooses on acceptance. Left out, the student chooses it in the app. */
  trackId: idSchema.nullable().optional(),
  trackStart: z.enum(['KAHF', 'FATIHA']).nullable().optional(),
});

const assignSchema = z.strictObject({
  teacherId: idSchema,
  scheduledAt: z.iso.datetime({ offset: true }).nullable(),
});

/** A notice to students waiting for the test. Without student ids it goes to every one still waiting. */
const noticeSchema = z.strictObject({
  title: textField(160),
  body: textField(1000),
  studentIds: z.array(idSchema).min(1).max(200).optional(),
  /** Without student ids: those waiting for the test, or the waitlist (the administration only). */
  group: z.enum(['PENDING', 'WAITLISTED']).optional(),
});

const slotSchema = z.strictObject({ startsAt: z.iso.datetime({ offset: true }) });
const bookSchema = z.strictObject({ slotId: idSchema });

@Dashboard()
@Roles('SUPERVISOR', 'ADMIN')
@Permissions('admissions.manage')
@Controller('admissions')
export class AdmissionsController {
  constructor(private readonly admissions: AdmissionService) {}

  @Get()
  list(@CurrentStaff() staff: StaffActor) {
    return this.admissions.list(staff);
  }

  /** Tracks a student may be put on when accepted. */
  @Get('tracks')
  tracks() {
    return this.admissions.tracks();
  }

  /** The admission tests with a time, soonest first, and those in the room now. */
  @Get('schedule')
  schedule() {
    return this.admissions.schedule();
  }

  /** This staff member's own free times, which students book for a test they hold themselves. */
  @Get('slots')
  slots(@CurrentStaff() staff: StaffActor) {
    return this.admissions.slots(staff);
  }

  @Post('slots')
  addSlot(@CurrentStaff() staff: StaffActor, @Body({ schema: slotSchema }) body: { startsAt: string }) {
    return this.admissions.addSlot(staff, body.startsAt);
  }

  @Delete('slots/:id')
  @HttpCode(204)
  async removeSlot(@CurrentStaff() staff: StaffActor, @Param('id', { schema: idSchema }) id: string) {
    await this.admissions.removeSlot(staff, id);
  }

  /** Sends a notice to waiting students: those chosen, or all who still wait for the test. */
  @Post('notify')
  @HttpCode(200)
  notify(@CurrentStaff() staff: StaffActor, @Body({ schema: noticeSchema }) body: AdmissionNotice) {
    return this.admissions.notify(staff, body);
  }

  /** Teachers this staff member may give a test to. */
  @Get('teachers')
  teachers(@CurrentStaff() staff: StaffActor) {
    return this.admissions.teachers(staff);
  }

  @Put(':id/test')
  assign(
    @CurrentStaff() staff: StaffActor,
    @Param('id', { schema: idSchema }) id: string,
    @Body({ schema: assignSchema }) body: AssignTest,
  ) {
    return this.admissions.assign(staff, id, body);
  }

  /** Holds the test session with this student now, in place of a teacher. */
  @Post(':id/session')
  @HttpCode(200)
  host(@CurrentStaff() staff: StaffActor, @Param('id', { schema: idSchema }) id: string) {
    return this.admissions.host(staff, id);
  }

  /** A one-time ticket into the room of a session this staff member holds. */
  @Post('tests/:id/voice-ticket')
  @HttpCode(200)
  voiceTicket(@CurrentStaff() staff: StaffActor, @Param('id', { schema: idSchema }) id: string) {
    return this.admissions.hostVoiceTicket(staff, id);
  }

  /** The WhatsApp message that calls her, with the app's link. */
  @Get('tests/:id/call')
  callText(@CurrentStaff() staff: StaffActor, @Param('id', { schema: idSchema }) id: string) {
    return this.admissions.callText(staff, id);
  }

  /** Calls the student again to a test that has begun without her. */
  @Post('tests/:id/call')
  @HttpCode(204)
  async call(@CurrentStaff() staff: StaffActor, @Param('id', { schema: idSchema }) id: string) {
    await this.admissions.call(staff, id);
  }

  @Post('tests/:id/end')
  @HttpCode(204)
  async end(@CurrentStaff() staff: StaffActor, @Param('id', { schema: idSchema }) id: string) {
    await this.admissions.hostEnd(staff, id);
  }

  /** Takes one student off the waitlist, to the test (or straight into her plan when no test is required). */
  @Post(':id/release')
  @HttpCode(200)
  release(@CurrentStaff() staff: StaffActor, @Param('id', { schema: idSchema }) id: string) {
    return this.admissions.release(staff, id);
  }

  @Post(':id/decision')
  @HttpCode(204)
  async decide(
    @CurrentStaff() staff: StaffActor,
    @Param('id', { schema: idSchema }) id: string,
    @Body({ schema: decisionSchema }) body: AdmissionDecision,
  ) {
    await this.admissions.decide(staff, id, body);
  }
}

/** The teacher's side of admission tests: her free times, the tests given to her, and their room. */
@Dashboard()
@Roles('TEACHER')
@Controller('teacher/admission')
export class TeacherAdmissionController {
  constructor(private readonly admissions: AdmissionService) {}

  @Get('tests')
  tests(@CurrentStaff() staff: StaffActor) {
    return this.admissions.teacherTests(staff);
  }

  /** The decided results of the tests she gave, with their scores. */
  @Get('results')
  results(@CurrentStaff() staff: StaffActor) {
    return this.admissions.teacherResults(staff);
  }

  /** Tracks the teacher may put a student on when accepting her. */
  @Get('tracks')
  tracks() {
    return this.admissions.tracks();
  }

  @Post('tests/:id/start')
  @HttpCode(204)
  async start(@CurrentStaff() staff: StaffActor, @Param('id', { schema: idSchema }) id: string) {
    await this.admissions.start(staff, id);
  }

  /** A one-time ticket into this test's voice room, once it has started. */
  @Post('tests/:id/voice-ticket')
  @HttpCode(200)
  voiceTicket(@CurrentStaff() staff: StaffActor, @Param('id', { schema: idSchema }) id: string) {
    return this.admissions.voiceTicketForTeacher(staff, id);
  }

  /** The WhatsApp message that calls her, with the app's link. */
  @Get('tests/:id/call')
  callText(@CurrentStaff() staff: StaffActor, @Param('id', { schema: idSchema }) id: string) {
    return this.admissions.callText(staff, id);
  }

  /** Calls the student again to a test that has begun without her. */
  @Post('tests/:id/call')
  @HttpCode(204)
  async call(@CurrentStaff() staff: StaffActor, @Param('id', { schema: idSchema }) id: string) {
    await this.admissions.call(staff, id);
  }

  @Post('tests/:id/end')
  @HttpCode(204)
  async end(@CurrentStaff() staff: StaffActor, @Param('id', { schema: idSchema }) id: string) {
    await this.admissions.end(staff, id);
  }

  @Post('tests/:id/decision')
  @HttpCode(204)
  async decide(
    @CurrentStaff() staff: StaffActor,
    @Param('id', { schema: idSchema }) id: string,
    @Body({ schema: decisionSchema }) body: AdmissionDecision,
  ) {
    await this.admissions.teacherDecide(staff, id, body);
  }

  @Get('slots')
  slots(@CurrentStaff() staff: StaffActor) {
    return this.admissions.slots(staff);
  }

  @Post('slots')
  addSlot(@CurrentStaff() staff: StaffActor, @Body({ schema: slotSchema }) body: { startsAt: string }) {
    return this.admissions.addSlot(staff, body.startsAt);
  }

  @Delete('slots/:id')
  @HttpCode(204)
  async removeSlot(@CurrentStaff() staff: StaffActor, @Param('id', { schema: idSchema }) id: string) {
    await this.admissions.removeSlot(staff, id);
  }
}

// There is no student id in these routes: a student can only ever reach her own test.
@Controller('me/admission')
export class StudentAdmissionController {
  constructor(private readonly admissions: AdmissionService) {}

  @Get()
  get(@CurrentUserId() id: string) {
    return this.admissions.forStudent(id);
  }

  @Post('book')
  @HttpCode(200)
  book(@CurrentUserId() id: string, @Body({ schema: bookSchema }) body: { slotId: string }) {
    return this.admissions.book(id, body.slotId);
  }

  @Post('tests/:id/voice-ticket')
  @HttpCode(200)
  voiceTicket(@CurrentUserId() id: string, @Param('id', { schema: idSchema }) testId: string) {
    return this.admissions.voiceTicketForStudent(id, testId);
  }
}

/** The bell in the dashboard. Every query is limited to the signed-in staff member. */
@Dashboard()
@Roles('TEACHER', 'SUPERVISOR', 'ADMIN', 'EMPLOYEE')
@Controller('staff/notifications')
export class StaffNotificationsController {
  constructor(private readonly notifications: NotificationsService) {}

  @Get()
  list(@CurrentStaff() staff: StaffActor) {
    return this.notifications.inbox(staff.id);
  }

  @Post('read-all')
  @HttpCode(204)
  async readAll(@CurrentStaff() staff: StaffActor) {
    await this.notifications.markAllRead(staff.id);
  }

  @Post(':id/read')
  @HttpCode(204)
  async read(@CurrentStaff() staff: StaffActor, @Param('id', { schema: idSchema }) id: string) {
    await this.notifications.markRead(staff.id, id);
  }
}

/**
 * The staff member's browser receives their notices (Web Push), also while the dashboard is closed. An admin in a
 * window on another account never subscribes their own browser to that account's notices.
 */
@Dashboard()
@Roles('TEACHER', 'SUPERVISOR', 'ADMIN', 'EMPLOYEE')
@Controller('staff/web-push')
export class StaffWebPushController {
  constructor(private readonly push: PushService) {}

  /** The key the dashboard subscribes the browser with. Null while the server has no VAPID keys. */
  @Get()
  key(@CurrentStaff() staff: StaffActor) {
    return { publicKey: staff.impersonatorId ? null : this.push.webPushKey };
  }

  /** At every visit once allowed, so a subscription the browser replaced reaches the server by itself. */
  @Post()
  @HttpCode(204)
  async register(@CurrentStaff() staff: StaffActor, @Body({ schema: webPushDeviceSchema }) body: WebPushDeviceDto) {
    if (staff.impersonatorId) return;
    await this.push.registerWebDevice(staff.id, body);
  }

  /** Before signing out: this browser stops receiving the staff member's notices. */
  @Post('remove')
  @HttpCode(204)
  async remove(@CurrentStaff() staff: StaffActor, @Body({ schema: removeWebPushDeviceSchema }) body: RemoveWebPushDeviceDto) {
    if (staff.impersonatorId) return;
    await this.push.removeDevice(staff.id, body.endpoint);
  }
}
