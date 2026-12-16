import { Body, Controller, Get, HttpCode, Param, Post, Put } from '@nestjs/common';
import { CurrentStaff, Dashboard, Roles, type StaffActor } from '../auth/staff.decorators.js';
import { idSchema } from '../common/staff-api.js';
import { CorrectionService } from './correction.service.js';
import {
  type AddCorrectionParticipantsDto,
  addCorrectionParticipantsSchema,
  type CorrectionOrderDto,
  correctionOrderSchema,
  type CreateCorrectionSessionDto,
  createCorrectionSessionSchema,
} from './teacher.schemas.js';
import { TeacherService } from './teacher.service.js';

/**
 * غرفة تصحيح التلاوة for correction teachers. Starting, ending and the room's microphones go through the common
 * session routes (`/teacher/sessions/:id/...`); scheduling and the queue are here.
 */
@Dashboard()
@Roles('TEACHER')
@Controller('teacher/correction')
export class CorrectionController {
  constructor(
    private readonly correction: CorrectionService,
    private readonly teacher: TeacherService,
  ) {}

  @Get('scope')
  scope(@CurrentStaff() staff: StaffActor) {
    return this.correction.scope(staff);
  }

  @Post('sessions')
  async create(@CurrentStaff() staff: StaffActor, @Body({ schema: createCorrectionSessionSchema }) body: CreateCorrectionSessionDto) {
    const { id } = await this.correction.createSession(staff, body);
    return this.teacher.getSession(staff, id);
  }

  @Post('sessions/:id/participants')
  addParticipants(
    @CurrentStaff() staff: StaffActor,
    @Param('id', { schema: idSchema }) id: string,
    @Body({ schema: addCorrectionParticipantsSchema }) body: AddCorrectionParticipantsDto,
  ) {
    return this.correction.addParticipants(staff, id, body);
  }

  @Get('sessions/:id/room')
  room(@CurrentStaff() staff: StaffActor, @Param('id', { schema: idSchema }) id: string) {
    return this.correction.room(staff, id);
  }

  @Put('sessions/:id/order')
  @HttpCode(204)
  async reorder(
    @CurrentStaff() staff: StaffActor,
    @Param('id', { schema: idSchema }) id: string,
    @Body({ schema: correctionOrderSchema }) body: CorrectionOrderDto,
  ) {
    await this.correction.reorder(staff, id, body.ids, 'turns');
  }

  @Put('sessions/:id/circle-order')
  @HttpCode(204)
  async reorderCircles(
    @CurrentStaff() staff: StaffActor,
    @Param('id', { schema: idSchema }) id: string,
    @Body({ schema: correctionOrderSchema }) body: CorrectionOrderDto,
  ) {
    await this.correction.reorder(staff, id, body.ids, 'circles');
  }

  @Post('sessions/:id/turns/:turnId/activate')
  @HttpCode(204)
  async activateTurn(
    @CurrentStaff() staff: StaffActor,
    @Param('id', { schema: idSchema }) id: string,
    @Param('turnId', { schema: idSchema }) turnId: string,
  ) {
    await this.correction.activateTurn(staff, id, turnId);
  }

  @Post('sessions/:id/turns/:turnId/finish')
  @HttpCode(204)
  async finishTurn(
    @CurrentStaff() staff: StaffActor,
    @Param('id', { schema: idSchema }) id: string,
    @Param('turnId', { schema: idSchema }) turnId: string,
  ) {
    await this.correction.finishTurn(staff, id, turnId);
  }

  @Post('sessions/:id/circles/:rowId/activate')
  @HttpCode(204)
  async activateCircle(
    @CurrentStaff() staff: StaffActor,
    @Param('id', { schema: idSchema }) id: string,
    @Param('rowId', { schema: idSchema }) rowId: string,
  ) {
    await this.correction.activateCircle(staff, id, rowId);
  }

  @Post('sessions/:id/circles/:rowId/finish')
  @HttpCode(204)
  async finishCircle(
    @CurrentStaff() staff: StaffActor,
    @Param('id', { schema: idSchema }) id: string,
    @Param('rowId', { schema: idSchema }) rowId: string,
  ) {
    await this.correction.finishCircle(staff, id, rowId);
  }
}
