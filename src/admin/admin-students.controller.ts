import { Body, Controller, Delete, Get, HttpCode, Param, Patch, Post } from '@nestjs/common';
import { CurrentStaff, Dashboard, Permissions, Roles, type StaffActor } from '../auth/staff.decorators.js';
import { idSchema } from '../common/staff-api.js';
import { type StudentLeaveDto, studentLeaveSchema } from '../program/student-leave.service.js';
import { AdminStudentsService } from './admin-students.service.js';
import {
  type MoveStudentDto,
  moveStudentSchema,
  type SetAttendanceDto,
  setAttendanceSchema,
  type SetPlanPositionDto,
  type SetPlanStartDto,
  setPlanPositionSchema,
  setPlanStartSchema,
  type UpdateStudentDto,
  updateStudentSchema,
} from './admin.schemas.js';

@Dashboard()
@Roles('ADMIN')
@Permissions('students.manage')
@Controller('admin/students')
export class AdminStudentsController {
  constructor(private readonly students: AdminStudentsService) {}

  @Get(':id')
  detail(@Param('id', { schema: idSchema }) id: string) {
    return this.students.detail(id);
  }

  @Get(':id/record')
  record(@Param('id', { schema: idSchema }) id: string) {
    return this.students.record(id);
  }

  @Patch(':id')
  @HttpCode(204)
  async update(
    @CurrentStaff() admin: StaffActor,
    @Param('id', { schema: idSchema }) id: string,
    @Body({ schema: updateStudentSchema }) body: UpdateStudentDto,
  ) {
    await this.students.update(admin, id, body);
  }

  @Post(':id/move')
  @HttpCode(204)
  async move(
    @CurrentStaff() admin: StaffActor,
    @Param('id', { schema: idSchema }) id: string,
    @Body({ schema: moveStudentSchema }) body: MoveStudentDto,
  ) {
    await this.students.move(admin, id, body.circleId);
  }

  @Post(':id/reset-plan')
  @HttpCode(204)
  async resetPlan(@CurrentStaff() admin: StaffActor, @Param('id', { schema: idSchema }) id: string) {
    await this.students.resetPlan(admin, id);
  }

  /** A leave of any length up to a pause's, where a teacher's is shorter. */
  @Post(':id/leave')
  giveLeave(@CurrentStaff() admin: StaffActor, @Param('id', { schema: idSchema }) id: string, @Body({ schema: studentLeaveSchema }) body: StudentLeaveDto) {
    return this.students.giveLeave(admin, id, body);
  }

  @Delete(':id/leave')
  @HttpCode(204)
  async endLeave(@CurrentStaff() admin: StaffActor, @Param('id', { schema: idSchema }) id: string) {
    await this.students.endLeave(admin, id);
  }

  @Get(':id/plan-position')
  planPosition(@Param('id', { schema: idSchema }) id: string) {
    return this.students.planPosition(id);
  }

  @Post(':id/plan-position')
  setPlanPosition(
    @CurrentStaff() admin: StaffActor,
    @Param('id', { schema: idSchema }) id: string,
    @Body({ schema: setPlanPositionSchema }) body: SetPlanPositionDto,
  ) {
    return this.students.setPlanPosition(admin, id, body);
  }

  @Post(':id/plan-start')
  setPlanStart(
    @CurrentStaff() admin: StaffActor,
    @Param('id', { schema: idSchema }) id: string,
    @Body({ schema: setPlanStartSchema }) body: SetPlanStartDto,
  ) {
    return this.students.setPlanStart(admin, id, body);
  }

  /** Corrects or clears the student's attendance on a day. The administration is not held to the attendance window. */
  @Post(':id/attendance')
  @HttpCode(204)
  async setAttendance(
    @CurrentStaff() admin: StaffActor,
    @Param('id', { schema: idSchema }) id: string,
    @Body({ schema: setAttendanceSchema }) body: SetAttendanceDto,
  ) {
    await this.students.setAttendance(admin, id, body);
  }

  @Post(':id/sign-out')
  @HttpCode(204)
  async signOut(@CurrentStaff() admin: StaffActor, @Param('id', { schema: idSchema }) id: string) {
    await this.students.signOut(admin, id);
  }

  @Delete(':id')
  @HttpCode(204)
  async remove(@CurrentStaff() admin: StaffActor, @Param('id', { schema: idSchema }) id: string) {
    await this.students.remove(admin, id);
  }
}
