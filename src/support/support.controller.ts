import { Body, Controller, Get, HttpCode, Param, Patch, Post, Query } from '@nestjs/common';
import { Throttle } from '@nestjs/throttler';
import { CurrentUserId } from '../auth/current-user.decorator.js';
import { CurrentStaff, Dashboard, Permissions, Roles, type StaffActor } from '../auth/staff.decorators.js';
import { Public } from '../auth/public.decorator.js';
import { idSchema } from '../common/staff-api.js';
import { PushService } from '../program/push.service.js';
import {
  type PushDeviceDto,
  pushDeviceSchema,
  type WebPushDeviceDto,
  webPushDeviceSchema,
} from '../users/users.schemas.js';
import { GuestKeyHash, guestHubId, OptionalGuestKeyHash } from './guest-key.js';
import { SupportHub } from './support-hub.service.js';
import {
  type CreateGuestTicketDto,
  createGuestTicketSchema,
  type CreateTicketDto,
  createTicketSchema,
  type MessagesQueryDto,
  messagesQuerySchema,
  type MyTicketsQueryDto,
  myTicketsQuerySchema,
  type SendMessageDto,
  sendMessageSchema,
  type SupportTicketsQueryDto,
  supportTicketsQuerySchema,
  type UpdateTicketDto,
  updateTicketSchema,
} from './support.schemas.js';
import { SupportService } from './support.service.js';

const CREATE_LIMIT = { default: { limit: 10, ttl: 60 * 60_000 } };
const MESSAGE_LIMIT = { default: { limit: 30, ttl: 60_000 } };
/** Per IP address: anyone may open a guest conversation, so fewer than a signed-in requester. */
const GUEST_CREATE_LIMIT = { default: { limit: 5, ttl: 60 * 60_000 } };

/**
 * A student's own conversations. The dashboard's StaffSupportController has the same routes for teachers and
 * supervisors. There is no requester id in them, so each only ever reaches her own conversations.
 */
@Controller('me/support')
export class StudentSupportController {
  constructor(
    private readonly support: SupportService,
    private readonly hub: SupportHub,
  ) {}

  @Get('tickets')
  list(@CurrentUserId() userId: string, @Query({ schema: myTicketsQuerySchema }) query: MyTicketsQueryDto) {
    return this.support.listMine({ userId: userId }, query);
  }

  @Get('unread')
  unread(@CurrentUserId() userId: string) {
    return this.support.unreadMine({ userId: userId });
  }

  @Post('tickets')
  @Throttle(CREATE_LIMIT)
  create(@CurrentUserId() userId: string, @Body({ schema: createTicketSchema }) body: CreateTicketDto) {
    return this.support.create(userId, body);
  }

  @Get('tickets/:id')
  get(@CurrentUserId() userId: string, @Param('id', { schema: idSchema }) id: string, @Query({ schema: messagesQuerySchema }) query: MessagesQueryDto) {
    return this.support.getMine({ userId: userId }, id, query);
  }

  @Post('tickets/:id/messages')
  @Throttle(MESSAGE_LIMIT)
  reply(@CurrentUserId() userId: string, @Param('id', { schema: idSchema }) id: string, @Body({ schema: sendMessageSchema }) body: SendMessageDto) {
    return this.support.replyAsRequester({ userId: userId }, id, body.body);
  }

  @Post('tickets/:id/read')
  @HttpCode(204)
  async read(@CurrentUserId() userId: string, @Param('id', { schema: idSchema }) id: string) {
    await this.support.readMine({ userId: userId }, id);
  }

  @Post('tickets/:id/close')
  close(@CurrentUserId() userId: string, @Param('id', { schema: idSchema }) id: string) {
    return this.support.closeMine({ userId: userId }, id);
  }

  /** A one-time ticket for the live updates socket at /v1/support. */
  @Post('socket-ticket')
  socketTicket(@CurrentUserId() userId: string) {
    return this.hub.issue(userId, 'REQUESTER');
  }
}

/**
 * Someone who isn't signed in, such as a visitor who can't get in, asking for help from the app, the website or the
 * dashboard's sign-in page. They reach the same support staff. Their device proves the conversations are theirs
 * with the guest key it was given, sent as `Authorization: Guest <key>`.
 */
@Public()
@Controller('support/guest')
export class GuestSupportController {
  constructor(
    private readonly support: SupportService,
    private readonly hub: SupportHub,
    private readonly push: PushService,
  ) {}

  @Get('tickets')
  list(@GuestKeyHash() guestKeyHash: string, @Query({ schema: myTicketsQuerySchema }) query: MyTicketsQueryDto) {
    return this.support.listMine({ guestKeyHash }, query);
  }

  @Get('unread')
  unread(@GuestKeyHash() guestKeyHash: string) {
    return this.support.unreadMine({ guestKeyHash });
  }

  /** The answer carries guestKey on a device's first conversation: it must keep it to come back to it. */
  @Post('tickets')
  @Throttle(GUEST_CREATE_LIMIT)
  create(@OptionalGuestKeyHash() guestKeyHash: string | null, @Body({ schema: createGuestTicketSchema }) body: CreateGuestTicketDto) {
    return this.support.createAsGuest(guestKeyHash, body);
  }

  @Get('tickets/:id')
  get(@GuestKeyHash() guestKeyHash: string, @Param('id', { schema: idSchema }) id: string, @Query({ schema: messagesQuerySchema }) query: MessagesQueryDto) {
    return this.support.getMine({ guestKeyHash }, id, query);
  }

  @Post('tickets/:id/messages')
  @Throttle(MESSAGE_LIMIT)
  reply(@GuestKeyHash() guestKeyHash: string, @Param('id', { schema: idSchema }) id: string, @Body({ schema: sendMessageSchema }) body: SendMessageDto) {
    return this.support.replyAsRequester({ guestKeyHash }, id, body.body);
  }

  @Post('tickets/:id/read')
  @HttpCode(204)
  async read(@GuestKeyHash() guestKeyHash: string, @Param('id', { schema: idSchema }) id: string) {
    await this.support.readMine({ guestKeyHash }, id);
  }

  @Post('tickets/:id/close')
  close(@GuestKeyHash() guestKeyHash: string, @Param('id', { schema: idSchema }) id: string) {
    return this.support.closeMine({ guestKeyHash }, id);
  }

  @Post('socket-ticket')
  socketTicket(@GuestKeyHash() guestKeyHash: string) {
    return this.hub.issue(guestHubId(guestKeyHash), 'REQUESTER');
  }

  /** The phone's token, so support's replies reach it as notifications. Sent after the first conversation and at each launch. */
  @Post('push-devices')
  @HttpCode(204)
  async registerPush(@GuestKeyHash() guestKeyHash: string, @Body({ schema: pushDeviceSchema }) body: PushDeviceDto) {
    await this.push.registerGuestDevice(guestKeyHash, body.pushToken, body.platform === 'ios' ? 'IOS' : 'ANDROID');
  }

  /** The key a browser subscribes with. Null while the server has no VAPID keys. */
  @Get('web-push')
  webPushKey() {
    return { publicKey: this.push.webPushKey };
  }

  @Post('web-push')
  @HttpCode(204)
  async registerWebPush(@GuestKeyHash() guestKeyHash: string, @Body({ schema: webPushDeviceSchema }) body: WebPushDeviceDto) {
    await this.push.registerGuestWebDevice(guestKeyHash, body);
  }
}

/** A teacher or supervisor asking the administration for help, from the dashboard. */
@Dashboard()
@Roles('TEACHER', 'SUPERVISOR')
@Controller('staff/support')
export class StaffSupportController {
  constructor(
    private readonly support: SupportService,
    private readonly hub: SupportHub,
  ) {}

  @Get('tickets')
  list(@CurrentStaff() staff: StaffActor, @Query({ schema: myTicketsQuerySchema }) query: MyTicketsQueryDto) {
    return this.support.listMine({ userId: staff.id }, query);
  }

  @Get('unread')
  unread(@CurrentStaff() staff: StaffActor) {
    return this.support.unreadMine({ userId: staff.id });
  }

  @Post('tickets')
  @Throttle(CREATE_LIMIT)
  create(@CurrentStaff() staff: StaffActor, @Body({ schema: createTicketSchema }) body: CreateTicketDto) {
    return this.support.create(staff.id, body);
  }

  @Get('tickets/:id')
  get(@CurrentStaff() staff: StaffActor, @Param('id', { schema: idSchema }) id: string, @Query({ schema: messagesQuerySchema }) query: MessagesQueryDto) {
    return this.support.getMine({ userId: staff.id }, id, query);
  }

  @Post('tickets/:id/messages')
  @Throttle(MESSAGE_LIMIT)
  reply(@CurrentStaff() staff: StaffActor, @Param('id', { schema: idSchema }) id: string, @Body({ schema: sendMessageSchema }) body: SendMessageDto) {
    return this.support.replyAsRequester({ userId: staff.id }, id, body.body);
  }

  @Post('tickets/:id/read')
  @HttpCode(204)
  async read(@CurrentStaff() staff: StaffActor, @Param('id', { schema: idSchema }) id: string) {
    await this.support.readMine({ userId: staff.id }, id);
  }

  @Post('tickets/:id/close')
  close(@CurrentStaff() staff: StaffActor, @Param('id', { schema: idSchema }) id: string) {
    return this.support.closeMine({ userId: staff.id }, id);
  }

  @Post('socket-ticket')
  socketTicket(@CurrentStaff() staff: StaffActor) {
    return this.hub.issue(staff.id, 'REQUESTER');
  }
}

/** The support inbox: every conversation, for administrators and employees whose rank grants support. */
@Dashboard()
@Roles('ADMIN')
@Permissions('support.manage')
@Controller('admin/support')
export class AdminSupportController {
  constructor(
    private readonly support: SupportService,
    private readonly hub: SupportHub,
  ) {}

  @Get('tickets')
  list(@CurrentStaff() staff: StaffActor, @Query({ schema: supportTicketsQuerySchema }) query: SupportTicketsQueryDto) {
    return this.support.list(staff, query);
  }

  @Get('summary')
  summary(@CurrentStaff() staff: StaffActor) {
    return this.support.summary(staff);
  }

  @Get('assignees')
  assignees() {
    return this.support.assignees();
  }

  @Get('tickets/:id')
  get(@Param('id', { schema: idSchema }) id: string, @Query({ schema: messagesQuerySchema }) query: MessagesQueryDto) {
    return this.support.get(id, query);
  }

  @Post('tickets/:id/messages')
  @Throttle(MESSAGE_LIMIT)
  reply(@CurrentStaff() staff: StaffActor, @Param('id', { schema: idSchema }) id: string, @Body({ schema: sendMessageSchema }) body: SendMessageDto) {
    return this.support.reply(staff, id, body.body);
  }

  @Post('tickets/:id/read')
  @HttpCode(204)
  async read(@Param('id', { schema: idSchema }) id: string) {
    await this.support.read(id);
  }

  @Patch('tickets/:id')
  update(@CurrentStaff() staff: StaffActor, @Param('id', { schema: idSchema }) id: string, @Body({ schema: updateTicketSchema }) body: UpdateTicketDto) {
    return this.support.update(staff, id, body);
  }

  @Post('socket-ticket')
  socketTicket(@CurrentStaff() staff: StaffActor) {
    return this.hub.issue(staff.id, 'SUPPORT');
  }
}
