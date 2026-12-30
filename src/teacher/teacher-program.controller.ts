import { Body, Controller, Delete, Get, HttpCode, Param, Patch, Post, Query } from '@nestjs/common';
import { z } from 'zod';
import { scoreSchema } from '../common/score.js';
import { CurrentStaff, Dashboard, Roles, type StaffActor } from '../auth/staff.decorators.js';
import { idSchema } from '../common/staff-api.js';
import { positionPreviewQuery, positionSchema, type WirdPosition, wirdPositionSchema } from '../program/plan-position.schemas.js';
import type { PositionRange } from '../program/plan.service.js';
import { type StudentLeaveDto, studentLeaveSchema } from '../program/student-leave.service.js';
import { TrackChangeService } from '../program/track-change.service.js';
import { TeacherProgramService } from './teacher-program.service.js';

const approveGateSchema = z.strictObject({ score: scoreSchema.nullable() });
const returnGateSchema = z.strictObject({ note: z.string().trim().max(500).nullable() });
const rewindSchema = z.strictObject({ surah: z.number().int().min(1).max(114) });
const stageExamSchema = z.strictObject({
  studentId: idSchema,
  stage: z.number().int().min(1).max(20),
  /** How many surahs were tested, 10 marks each. Left out when the administration set what every exam is out of. */
  surahs: z.number().int().min(1).max(114).optional(),
  score: scoreSchema,
});
/** Without the number of surahs, the exam stays out of what it was. */
const editStageExamSchema = stageExamSchema.pick({ surahs: true, score: true });

@Dashboard()
@Roles('TEACHER')
@Controller('teacher')
export class TeacherProgramController {
  constructor(
    private readonly program: TeacherProgramService,
    private readonly trackChanges: TrackChangeService,
  ) {}

  @Get('gates')
  listGates(@CurrentStaff() staff: StaffActor) {
    return this.program.listGates(staff);
  }

  @Post('gates/:id/approve')
  @HttpCode(204)
  async approveGate(
    @CurrentStaff() staff: StaffActor,
    @Param('id', { schema: idSchema }) id: string,
    @Body({ schema: approveGateSchema }) body: { score: number | null },
  ) {
    await this.program.approveGate(staff, id, body.score);
  }

  @Post('gates/:id/return')
  @HttpCode(204)
  async returnGate(
    @CurrentStaff() staff: StaffActor,
    @Param('id', { schema: idSchema }) id: string,
    @Body({ schema: returnGateSchema }) body: { note: string | null },
  ) {
    await this.program.returnGate(staff, id, body.note);
  }

  /** The student declared attending the live lesson, and the teacher knows who was there. */
  @Post('gates/:id/lesson/confirm')
  @HttpCode(204)
  async confirmLesson(@CurrentStaff() staff: StaffActor, @Param('id', { schema: idSchema }) id: string) {
    await this.program.confirmLesson(staff, id);
  }

  @Post('gates/:id/lesson/reject')
  @HttpCode(204)
  async rejectLesson(@CurrentStaff() staff: StaffActor, @Param('id', { schema: idSchema }) id: string) {
    await this.program.rejectLesson(staff, id);
  }

  @Get('skip-requests')
  listSkipRequests(@CurrentStaff() staff: StaffActor) {
    return this.program.listSkipRequests(staff);
  }

  @Post('skip-requests/:id/approve')
  @HttpCode(204)
  async approveSkip(@CurrentStaff() staff: StaffActor, @Param('id', { schema: idSchema }) id: string) {
    await this.program.decideSkipRequest(staff, id, true);
  }

  @Post('skip-requests/:id/reject')
  @HttpCode(204)
  async rejectSkip(@CurrentStaff() staff: StaffActor, @Param('id', { schema: idSchema }) id: string) {
    await this.program.decideSkipRequest(staff, id, false);
  }

  @Get('students/:id/plan-actions')
  planActions(@CurrentStaff() staff: StaffActor, @Param('id', { schema: idSchema }) id: string) {
    return this.program.planActions(staff, id);
  }

  @Post('students/:id/skip-surah')
  @HttpCode(204)
  async skipSurah(@CurrentStaff() staff: StaffActor, @Param('id', { schema: idSchema }) id: string) {
    await this.program.skipSurah(staff, id);
  }

  @Post('students/:id/rewind')
  @HttpCode(204)
  async rewind(
    @CurrentStaff() staff: StaffActor,
    @Param('id', { schema: idSchema }) id: string,
    @Body({ schema: rewindSchema }) body: { surah: number },
  ) {
    await this.program.rewind(staff, id, body.surah);
  }

  /** The student's leave: her plan stops from one day to another. Up to two weeks, and longer from the administration. */
  @Post('students/:id/leave')
  giveLeave(@CurrentStaff() staff: StaffActor, @Param('id', { schema: idSchema }) id: string, @Body({ schema: studentLeaveSchema }) body: StudentLeaveDto) {
    return this.program.giveLeave(staff, id, body);
  }

  @Delete('students/:id/leave')
  @HttpCode(204)
  async endLeave(@CurrentStaff() staff: StaffActor, @Param('id', { schema: idSchema }) id: string) {
    await this.program.endLeave(staff, id);
  }

  /** Changing the student's wird for her: the surah and ayahs she has memorized, and whether what follows is today's or tomorrow's. */
  @Get('students/:id/plan-position')
  async planPosition(@CurrentStaff() staff: StaffActor, @Param('id', { schema: idSchema }) id: string) {
    return { plan: await this.program.planPosition(staff, id) };
  }

  @Get('students/:id/plan-position/preview')
  previewPlanPosition(
    @CurrentStaff() staff: StaffActor,
    @Param('id', { schema: idSchema }) id: string,
    @Query({ schema: positionPreviewQuery }) query: { surah: number; toAyah: number },
  ) {
    return this.program.previewPlanPosition(staff, id, query.surah, query.toAyah);
  }

  @Post('students/:id/plan-position')
  setPlanPosition(
    @CurrentStaff() staff: StaffActor,
    @Param('id', { schema: idSchema }) id: string,
    @Body({ schema: positionSchema }) body: PositionRange,
  ) {
    return this.program.setPlanPosition(staff, id, body);
  }

  @Post('students/:id/plan-position/wird')
  setWird(@CurrentStaff() staff: StaffActor, @Param('id', { schema: idSchema }) id: string, @Body({ schema: wirdPositionSchema }) body: WirdPosition) {
    return this.program.setWird(staff, id, body);
  }

  @Get('track-changes')
  listTrackChanges(@CurrentStaff() staff: StaffActor) {
    return this.trackChanges.pendingForTeacher(staff.id);
  }

  @Post('track-changes/:id/approve')
  @HttpCode(204)
  async approveTrackChange(@CurrentStaff() staff: StaffActor, @Param('id', { schema: idSchema }) id: string) {
    await this.trackChanges.decide(staff, id, true);
  }

  @Post('track-changes/:id/reject')
  @HttpCode(204)
  async rejectTrackChange(@CurrentStaff() staff: StaffActor, @Param('id', { schema: idSchema }) id: string) {
    await this.trackChanges.decide(staff, id, false);
  }

  @Get('stage-exams')
  listStageExams(@CurrentStaff() staff: StaffActor) {
    return this.program.listStageExams(staff);
  }

  @Get('announcements')
  announcements(@CurrentStaff() staff: StaffActor) {
    return this.program.announcements(staff);
  }

  @Get('students/:id/record')
  studentRecord(@CurrentStaff() staff: StaffActor, @Param('id', { schema: idSchema }) id: string) {
    return this.program.studentRecord(staff, id);
  }

  @Post('stage-exams')
  recordStageExam(
    @CurrentStaff() staff: StaffActor,
    @Body({ schema: stageExamSchema }) body: z.infer<typeof stageExamSchema>,
  ) {
    return this.program.recordStageExam(staff, body);
  }

  @Patch('stage-exams/:id')
  editStageExam(
    @CurrentStaff() staff: StaffActor,
    @Param('id', { schema: idSchema }) id: string,
    @Body({ schema: editStageExamSchema }) body: z.infer<typeof editStageExamSchema>,
  ) {
    return this.program.editStageExam(staff, id, body);
  }

  @Delete('stage-exams/:id')
  @HttpCode(204)
  async deleteStageExam(@CurrentStaff() staff: StaffActor, @Param('id', { schema: idSchema }) id: string) {
    await this.program.deleteStageExam(staff, id);
  }

  @Get('reports/weekly-pages')
  weeklyPages(@CurrentStaff() staff: StaffActor) {
    return this.program.weeklyPages(staff);
  }
}
