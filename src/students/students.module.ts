import { Module } from '@nestjs/common';
import { StudentIntakeService } from './student-intake.service.js';

/** Adding students to circles, shared by the teacher's, the supervisor's and the administration's dashboards. */
@Module({
  providers: [StudentIntakeService],
  exports: [StudentIntakeService],
})
export class StudentsModule {}
