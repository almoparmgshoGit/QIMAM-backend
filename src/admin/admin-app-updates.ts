import { Body, Controller, HttpCode, Post } from '@nestjs/common';
import { Throttle } from '@nestjs/throttler';
import { z } from 'zod';
import { CurrentStaff, Dashboard, Permissions, Roles, type StaffActor } from '../auth/staff.decorators.js';
import { AuditService } from '../prisma/audit.service.js';
import { PushService } from '../program/push.service.js';
import { appVersion } from '../program/settings.service.js';

export const notifyUpdateSchema = z.strictObject({
  title: z.string().trim().min(1).max(80),
  body: z.string().trim().min(1).max(300),
  /** Only phones on a store build older than this. Null: every phone. */
  olderThan: appVersion.nullable().default(null),
});

/** «A new version is out» to every phone the app is on, signed in or not. A tap opens the update. */
@Dashboard()
@Roles('ADMIN')
@Controller('admin/app-updates')
export class AdminAppUpdatesController {
  constructor(
    private readonly push: PushService,
    private readonly audit: AuditService,
  ) {}

  @Post('notify')
  @Permissions('settings.manage')
  @Throttle({ default: { limit: 5, ttl: 60 * 60_000 } })
  @HttpCode(200)
  async notify(@CurrentStaff() staff: StaffActor, @Body({ schema: notifyUpdateSchema }) body: z.infer<typeof notifyUpdateSchema>) {
    const sent = await this.push.broadcast({ title: body.title, body: body.body, opens: 'app-update' }, body.olderThan);
    await this.audit.record(staff, 'app_update.notify', { type: 'app_update', id: 'notify' }, { title: body.title, olderThan: body.olderThan, sent });
    return { sent };
  }
}
