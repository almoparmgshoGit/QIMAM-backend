import { createHash, timingSafeEqual } from 'node:crypto';
import { Body, Controller, Headers, HttpCode, Post } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { Throttle } from '@nestjs/throttler';
import { z } from 'zod';
import { Public } from '../auth/public.decorator.js';
import { CurrentStaff, Dashboard, Permissions, Roles, type StaffActor } from '../auth/staff.decorators.js';
import { ApiError } from '../common/api-error.js';
import { AuditService } from '../prisma/audit.service.js';
import { PushService } from '../program/push.service.js';
import { appVersion, SettingsService } from '../program/settings.service.js';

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

export const otaPublishedSchema = z.strictObject({
  /** The runtime version the update was published for: the app's version, such as 1.0.1. */
  runtimeVersion: appVersion,
  platform: z.enum(['all', 'ios', 'android']).default('all'),
});

/** Compares without telling, by the time it takes, how much of the secret was right. */
const sameSecret = (given: string, expected: string): boolean => {
  const digest = (value: string) => createHash('sha256').update(value).digest();
  return timingSafeEqual(digest(given), digest(expected));
};

/**
 * Called by the app's OTA publish script once an update is out: the phones on that version, which will get it,
 * are told, with the administration's words for it. Off in the settings, nothing is sent.
 */
@Public()
@Controller('app-updates')
export class OtaPublishedController {
  private readonly secret: string | undefined;

  constructor(
    private readonly push: PushService,
    private readonly settings: SettingsService,
    config: ConfigService,
  ) {
    this.secret = config.get<string>('OTA_NOTIFY_SECRET');
  }

  @Post('published')
  @Throttle({ default: { limit: 10, ttl: 60 * 60_000 } })
  @HttpCode(200)
  async published(@Headers('x-ota-secret') given: string | undefined, @Body({ schema: otaPublishedSchema }) body: z.infer<typeof otaPublishedSchema>) {
    if (!this.secret || !given || !sameSecret(given, this.secret)) throw new ApiError(401, 'unauthorized');
    const { otaNotice } = await this.settings.get('appUpdates');
    if (!otaNotice.enabled) return { sent: 0, enabled: false };
    const platform = body.platform === 'ios' ? 'IOS' : body.platform === 'android' ? 'ANDROID' : null;
    const sent = await this.push.broadcast({ title: otaNotice.title, body: otaNotice.body, opens: 'app-update' }, null, { version: body.runtimeVersion, platform });
    return { sent, enabled: true };
  }
}
