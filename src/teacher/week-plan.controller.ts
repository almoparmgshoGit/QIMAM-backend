import { Controller, Delete, Get, HttpCode, Param, Put, Query, UploadedFile, UseInterceptors } from '@nestjs/common';
import { FileInterceptor } from '@nestjs/platform-express';
import { memoryStorage } from 'multer';
import { z } from 'zod';
import { CurrentStaff, Dashboard, Roles, type StaffActor } from '../auth/staff.decorators.js';
import { idSchema } from '../common/staff-api.js';
import { MAX_WEEK_PLAN_BYTES } from '../program/week-plan-image.js';
import { type PlanWeek, WeekPlanService } from './week-plan.service.js';

// Read in memory and checked completely before anything is saved.
const weekPlanUpload = FileInterceptor('file', { storage: memoryStorage(), limits: { fileSize: MAX_WEEK_PLAN_BYTES, files: 1 } });
const weekQuerySchema = z.strictObject({ week: z.enum(['current', 'next']).default('current') });

@Dashboard()
@Roles('TEACHER')
@Controller('teacher/week-plans')
export class WeekPlanController {
  constructor(private readonly weekPlans: WeekPlanService) {}

  @Get()
  list(@CurrentStaff() staff: StaffActor) {
    return this.weekPlans.list(staff);
  }

  @Put(':circleId')
  @UseInterceptors(weekPlanUpload)
  upload(
    @CurrentStaff() staff: StaffActor,
    @Param('circleId', { schema: idSchema }) circleId: string,
    @Query({ schema: weekQuerySchema }) query: { week: PlanWeek },
    @UploadedFile() file: { buffer: Buffer } | undefined,
  ) {
    return this.weekPlans.upload(staff, circleId, query.week, file);
  }

  @Delete(':circleId')
  @HttpCode(204)
  async remove(
    @CurrentStaff() staff: StaffActor,
    @Param('circleId', { schema: idSchema }) circleId: string,
    @Query({ schema: weekQuerySchema }) query: { week: PlanWeek },
  ) {
    await this.weekPlans.remove(staff, circleId, query.week);
  }
}
