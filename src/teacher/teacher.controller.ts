import { speakSchema } from '../lessons/tadabbur-lessons.schemas.js';
import { Body, Controller, Delete, Get, HttpCode, Param, Patch, Post, Query } from '@nestjs/common';
import { CurrentStaff, Dashboard, Roles, type StaffActor } from '../auth/staff.decorators.js';
import { idSchema } from '../common/staff-api.js';
import { type IntakeStudentDto, intakeStudentSchema, StudentIntakeService } from '../students/student-intake.service.js';
import { CircleVoiceService } from '../voice/circle-voice.service.js';
import { VoiceService } from '../voice/voice.service.js';
import {
  type AttendanceDto,
  attendanceSchema,
  type AttendanceSheetDto,
  attendanceSheetSchema,
  attendanceSheetQuerySchema,
  type AttendanceSheetQueryDto,
  type CreateRecitationDto,
  createRecitationSchema,
  type CreateSessionDto,
  createSessionSchema,
  type CreateTaskDto,
  createTaskSchema,
  type EvaluateSessionDto,
  evaluateSessionSchema,
  type ListRecitationsDto,
  listRecitationsSchema,
  type ListSessionsDto,
  listSessionsSchema,
  type ListStudentsDto,
  listStudentsSchema,
  type ListTasksDto,
  listTasksSchema,
  type ReportQueryDto,
  reportQuerySchema,
  type SessionNotesDto,
  type UpdateRecitationDto,
  updateRecitationSchema,
  sessionNotesSchema,
} from './teacher.schemas.js';
import { TeacherService } from './teacher.service.js';
import { type CircleSettingsDto, circleSettingsSchema, CircleSettingsService } from './circle-settings.service.js';
import { SessionExcuseService } from '../program/session-excuse.service.js';
import { z } from 'zod';

const excuseDecisionSchema = z.strictObject({ decision: z.enum(['RECORDING', 'EXCUSED']) });

@Dashboard()
@Roles('TEACHER')
@Controller('teacher')
export class TeacherController {
  constructor(
    private readonly teacher: TeacherService,
    private readonly voice: VoiceService,
    private readonly circleVoice: CircleVoiceService,
    private readonly intake: StudentIntakeService,
    private readonly circleSettings: CircleSettingsService,
    private readonly excuses: SessionExcuseService,
  ) {}

  /** إعدادات الحلقة: how she hears her students, and whether she approves each surah. */
  @Get('circle-settings')
  listCircleSettings(@CurrentStaff() staff: StaffActor) {
    return this.circleSettings.list(staff.id);
  }

  @Patch('circle-settings/:id')
  updateCircleSettings(
    @CurrentStaff() staff: StaffActor,
    @Param('id', { schema: idSchema }) id: string,
    @Body({ schema: circleSettingsSchema }) body: CircleSettingsDto,
  ) {
    return this.circleSettings.update(staff, id, body);
  }

  /** Students who missed the day's voice session and ask to be excused. */
  @Get('session-excuses')
  listSessionExcuses(@CurrentStaff() staff: StaffActor) {
    return this.excuses.pending(staff.id);
  }

  @Post('session-excuses/:id/decide')
  @HttpCode(204)
  async decideSessionExcuse(
    @CurrentStaff() staff: StaffActor,
    @Param('id', { schema: idSchema }) id: string,
    @Body({ schema: excuseDecisionSchema }) body: z.infer<typeof excuseDecisionSchema>,
  ) {
    await this.excuses.decide(staff, id, body.decision);
  }

  @Get('surahs')
  surahs() {
    return this.teacher.surahs();
  }

  @Get('home')
  home(@CurrentStaff() staff: StaffActor) {
    return this.teacher.home(staff);
  }

  @Get('students')
  listStudents(@CurrentStaff() staff: StaffActor, @Query({ schema: listStudentsSchema }) query: ListStudentsDto) {
    return this.teacher.listStudents(staff, query);
  }

  /** A new student, straight into the teacher's circle. She signs in with this number by code. */
  @Post('students')
  addStudent(@CurrentStaff() staff: StaffActor, @Body({ schema: intakeStudentSchema }) body: IntakeStudentDto) {
    return this.intake.addByTeacher(staff, body);
  }

  @Get('students/:id')
  studentProfile(@CurrentStaff() staff: StaffActor, @Param('id', { schema: idSchema }) id: string) {
    return this.teacher.studentProfile(staff, id);
  }

  @Get('recitations')
  listRecitations(@CurrentStaff() staff: StaffActor, @Query({ schema: listRecitationsSchema }) query: ListRecitationsDto) {
    return this.teacher.listRecitations(staff, query);
  }

  @Post('recitations')
  createRecitation(@CurrentStaff() staff: StaffActor, @Body({ schema: createRecitationSchema }) body: CreateRecitationDto) {
    return this.teacher.createRecitation(staff, body);
  }

  @Patch('recitations/:id')
  updateRecitation(
    @CurrentStaff() staff: StaffActor,
    @Param('id', { schema: idSchema }) id: string,
    @Body({ schema: updateRecitationSchema }) body: UpdateRecitationDto,
  ) {
    return this.teacher.updateRecitation(staff, id, body);
  }

  @Delete('recitations/:id')
  @HttpCode(204)
  async deleteRecitation(@CurrentStaff() staff: StaffActor, @Param('id', { schema: idSchema }) id: string) {
    await this.teacher.deleteRecitation(staff, id);
  }

  @Get('attendance')
  attendanceSheet(@CurrentStaff() staff: StaffActor, @Query({ schema: attendanceSheetQuerySchema }) query: AttendanceSheetQueryDto) {
    return this.teacher.attendanceSheet(staff, query.date);
  }

  @Post('attendance/sheet')
  @HttpCode(200)
  saveAttendanceSheet(@CurrentStaff() staff: StaffActor, @Body({ schema: attendanceSheetSchema }) body: AttendanceSheetDto) {
    return this.teacher.saveAttendanceSheet(staff, body);
  }

  @Post('attendance')
  recordAttendance(@CurrentStaff() staff: StaffActor, @Body({ schema: attendanceSchema }) body: AttendanceDto) {
    return this.teacher.recordAttendance(staff, body);
  }

  @Get('tasks')
  listTasks(@CurrentStaff() staff: StaffActor, @Query({ schema: listTasksSchema }) query: ListTasksDto) {
    return this.teacher.listTasks(staff, query);
  }

  @Post('tasks')
  createTask(@CurrentStaff() staff: StaffActor, @Body({ schema: createTaskSchema }) body: CreateTaskDto) {
    return this.teacher.createTask(staff, body);
  }

  @Delete('tasks/:id')
  @HttpCode(204)
  async archiveTask(@CurrentStaff() staff: StaffActor, @Param('id', { schema: idSchema }) id: string) {
    await this.teacher.archiveTask(staff, id);
  }

  @Get('sessions')
  listSessions(@CurrentStaff() staff: StaffActor, @Query({ schema: listSessionsSchema }) query: ListSessionsDto) {
    return this.teacher.listSessions(staff, query);
  }

  @Post('sessions')
  createSession(@CurrentStaff() staff: StaffActor, @Body({ schema: createSessionSchema }) body: CreateSessionDto) {
    return this.teacher.createSession(staff, body);
  }

  @Get('sessions/:id')
  getSession(@CurrentStaff() staff: StaffActor, @Param('id', { schema: idSchema }) id: string) {
    return this.teacher.getSession(staff, id);
  }

  @Post('sessions/:id/start')
  @HttpCode(200)
  startSession(@CurrentStaff() staff: StaffActor, @Param('id', { schema: idSchema }) id: string) {
    return this.teacher.startSession(staff, id);
  }

  /** A one-time ticket into this session's voice room, once it has started. */
  @Post('sessions/:id/voice-ticket')
  @HttpCode(200)
  voiceTicket(@CurrentStaff() staff: StaffActor, @Param('id', { schema: idSchema }) id: string) {
    return this.voice.ticketForTeacher(staff.id, id);
  }

  /** A ticket into the group room of a correction session for the whole circle, once it has started. */
  @Post('sessions/:id/group-ticket')
  @HttpCode(200)
  groupTicket(@CurrentStaff() staff: StaffActor, @Param('id', { schema: idSchema }) id: string) {
    return this.circleVoice.ticketForTeacher(staff.id, id);
  }

  @Post('sessions/:id/group/mute-all')
  @HttpCode(204)
  async groupMuteAll(@CurrentStaff() staff: StaffActor, @Param('id', { schema: idSchema }) id: string) {
    await this.circleVoice.muteAll(staff.id, id);
  }

  @Post('sessions/:id/group/students/:studentId/mute')
  @HttpCode(204)
  async groupMute(
    @CurrentStaff() staff: StaffActor,
    @Param('id', { schema: idSchema }) id: string,
    @Param('studentId', { schema: idSchema }) studentId: string,
  ) {
    await this.circleVoice.mute(staff.id, id, studentId);
  }

  /** In a public lesson: lets someone who raised a hand speak, or takes the microphone back. */
  @Post('sessions/:id/group/students/:studentId/speak')
  @HttpCode(204)
  async groupSpeak(
    @CurrentStaff() staff: StaffActor,
    @Param('id', { schema: idSchema }) id: string,
    @Param('studentId', { schema: idSchema }) studentId: string,
    @Body({ schema: speakSchema }) body: z.infer<typeof speakSchema>,
  ) {
    await this.circleVoice.setSpeaking(staff.id, id, studentId, body.speaking);
  }

  @Post('sessions/:id/group/students/:studentId/remove')
  @HttpCode(204)
  async groupRemove(
    @CurrentStaff() staff: StaffActor,
    @Param('id', { schema: idSchema }) id: string,
    @Param('studentId', { schema: idSchema }) studentId: string,
  ) {
    await this.circleVoice.remove(staff.id, id, studentId);
  }

  @Post('sessions/:id/end')
  @HttpCode(200)
  endSession(@CurrentStaff() staff: StaffActor, @Param('id', { schema: idSchema }) id: string) {
    return this.teacher.endSession(staff, id);
  }

  @Post('sessions/:id/cancel')
  @HttpCode(200)
  cancelSession(@CurrentStaff() staff: StaffActor, @Param('id', { schema: idSchema }) id: string) {
    return this.teacher.cancelSession(staff, id);
  }

  @Post('sessions/:id/evaluation')
  evaluateSession(
    @CurrentStaff() staff: StaffActor,
    @Param('id', { schema: idSchema }) id: string,
    @Body({ schema: evaluateSessionSchema }) body: EvaluateSessionDto,
  ) {
    return this.teacher.evaluateSession(staff, id, body);
  }

  @Post('sessions/:id/notes')
  @HttpCode(200)
  saveSessionNotes(
    @CurrentStaff() staff: StaffActor,
    @Param('id', { schema: idSchema }) id: string,
    @Body({ schema: sessionNotesSchema }) body: SessionNotesDto,
  ) {
    return this.teacher.saveSessionNotes(staff, id, body.notes);
  }

  @Get('reports')
  report(@CurrentStaff() staff: StaffActor, @Query({ schema: reportQuerySchema }) query: ReportQueryDto) {
    return this.teacher.report(staff, query);
  }

  @Get('transfers')
  listIncomingTransfers(@CurrentStaff() staff: StaffActor) {
    return this.teacher.listIncomingTransfers(staff);
  }

  @Post('transfers/:id/accept')
  @HttpCode(204)
  async acceptTransfer(@CurrentStaff() staff: StaffActor, @Param('id', { schema: idSchema }) id: string) {
    await this.teacher.acceptTransfer(staff, id);
  }

  @Post('transfers/:id/reject')
  @HttpCode(204)
  async rejectTransfer(@CurrentStaff() staff: StaffActor, @Param('id', { schema: idSchema }) id: string) {
    await this.teacher.rejectTransfer(staff, id);
  }
}
