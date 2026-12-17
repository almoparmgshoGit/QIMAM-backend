import { Body, Controller, Get, Param, Post } from '@nestjs/common';
import { Throttle } from '@nestjs/throttler';
import type { z } from 'zod';
import { Public } from '../auth/public.decorator.js';
import { idSchema } from '../common/staff-api.js';
import { guestJoinSchema } from '../lessons/tadabbur-lessons.schemas.js';
import { CorrectionService } from './correction.service.js';

/** درس التلاوة العام: its days for anyone with the app, and entry with no account. */
@Public()
@Throttle({ default: { limit: 60, ttl: 60_000 } })
@Controller('public/correction-lessons')
export class PublicCorrectionController {
  constructor(private readonly correction: CorrectionService) {}

  @Get()
  list() {
    return this.correction.publicLessons();
  }

  @Post(':id/enter')
  @Throttle({ default: { limit: 10, ttl: 60_000 } })
  enter(@Param('id', { schema: idSchema }) id: string, @Body({ schema: guestJoinSchema }) body: z.infer<typeof guestJoinSchema>) {
    return this.correction.publicTicket(id, body.name);
  }
}
