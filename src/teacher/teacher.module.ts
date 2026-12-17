import { PublicCorrectionController } from './public-correction.controller.js';
import { CircleSettingsService } from './circle-settings.service.js';
import { Module } from '@nestjs/common';
import { StudentsModule } from '../students/students.module.js';
import { VoiceModule } from '../voice/voice.module.js';
import { CorrectionController } from './correction.controller.js';
import { CorrectionService } from './correction.service.js';
import { IsmaController } from './isma.controller.js';
import { IsmaService } from './isma.service.js';
import { TeacherProgramController } from './teacher-program.controller.js';
import { TeacherProgramService } from './teacher-program.service.js';
import { TeacherController } from './teacher.controller.js';
import { TeacherService } from './teacher.service.js';
import { WeekPlanController } from './week-plan.controller.js';
import { WeekPlanService } from './week-plan.service.js';

@Module({
  imports: [VoiceModule, StudentsModule],
  controllers: [TeacherProgramController, TeacherController, IsmaController, WeekPlanController, CorrectionController, PublicCorrectionController],
  exports: [TeacherService, TeacherProgramService],
  providers: [TeacherService, TeacherProgramService, IsmaService, WeekPlanService, CorrectionService, CircleSettingsService],
})
export class TeacherModule {}
