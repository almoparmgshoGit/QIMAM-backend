import { Module } from '@nestjs/common';
import { LiveKitModule } from './livekit.module.js';
import {
  AdminTadabburLessonsController,
  LessonGuestsController,
  LessonInvitesController,
  StaffTadabburLessonsController,
  StudentTadabburLessonsController,
} from './tadabbur-lessons.controller.js';
import { TadabburLessonsService } from './tadabbur-lessons.service.js';

/** Tadabbur lessons for a whole track: in the app's group voice room on LiveKit, or on an outside link. */
@Module({
  imports: [LiveKitModule],
  controllers: [
    AdminTadabburLessonsController,
    StaffTadabburLessonsController,
    StudentTadabburLessonsController,
    LessonInvitesController,
    LessonGuestsController,
  ],
  providers: [TadabburLessonsService],
  exports: [TadabburLessonsService],
})
export class LessonsModule {}
