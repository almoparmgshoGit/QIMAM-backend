import { Body, Controller, Get, Param, Post } from '@nestjs/common';
import { z } from 'zod';
import { CurrentUserId } from '../auth/current-user.decorator.js';
import { CurrentStaff, Dashboard, Roles, type StaffActor } from '../auth/staff.decorators.js';
import { idSchema } from '../common/staff-api.js';
import { TeacherChatService } from './teacher-chat.service.js';

const messageSchema = z.strictObject({ body: z.string().trim().min(1).max(2000) });
type MessageDto = z.infer<typeof messageSchema>;

/** The student's conversation with her circle's teacher. There is no student id here: she reaches only her own. */
@Controller('me/teacher-chat')
export class StudentTeacherChatController {
  constructor(private readonly chats: TeacherChatService) {}

  @Get()
  thread(@CurrentUserId() id: string) {
    return this.chats.forStudent(id);
  }

  @Get('unread')
  unread(@CurrentUserId() id: string) {
    return this.chats.studentUnread(id);
  }

  @Post('messages')
  send(@CurrentUserId() id: string, @Body({ schema: messageSchema }) body: MessageDto) {
    return this.chats.sendFromStudent(id, body.body);
  }
}

/** The teacher's conversations with the students of her circles. */
@Dashboard()
@Roles('TEACHER')
@Controller('teacher/chats')
export class TeacherChatController {
  constructor(private readonly chats: TeacherChatService) {}

  @Get()
  list(@CurrentStaff() staff: StaffActor) {
    return this.chats.listForTeacher(staff.id);
  }

  @Get(':studentId')
  thread(@CurrentStaff() staff: StaffActor, @Param('studentId', { schema: idSchema }) studentId: string) {
    return this.chats.threadForTeacher(staff.id, studentId);
  }

  @Post(':studentId/messages')
  send(
    @CurrentStaff() staff: StaffActor,
    @Param('studentId', { schema: idSchema }) studentId: string,
    @Body({ schema: messageSchema }) body: MessageDto,
  ) {
    return this.chats.sendFromTeacher(staff.id, studentId, body.body);
  }
}
