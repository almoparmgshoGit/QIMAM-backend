import { Module } from '@nestjs/common';
import { StudentTeacherChatController, TeacherChatController } from './teacher-chat.controller.js';
import { TeacherChatService } from './teacher-chat.service.js';

@Module({
  controllers: [StudentTeacherChatController, TeacherChatController],
  providers: [TeacherChatService],
})
export class TeacherChatModule {}
