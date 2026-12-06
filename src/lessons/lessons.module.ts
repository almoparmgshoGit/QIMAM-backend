import { Module } from '@nestjs/common';
import { LiveKitService } from './livekit.service.js';
import {
  AdminTadabburLessonsController,
  LessonInvitesController,
  StaffTadabburLessonsController,
  StudentTadabburLessonsController,
} from './tadabbur-lessons.controller.js';
import { TadabburLessonsService } from './tadabbur-lessons.service.js';

/** Tadabbur lessons for a whole track: in the app's group voice room on LiveKit, or on an outside link. */
@Module({
  controllers: [AdminTadabburLessonsController, StaffTadabburLessonsController, StudentTadabburLessonsController, LessonInvitesController],
  providers: [LiveKitService, TadabburLessonsService],
  exports: [TadabburLessonsService],
})
export class LessonsModule {}
