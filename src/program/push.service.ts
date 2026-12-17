import { Injectable, Logger, type OnModuleDestroy } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import webpush, { WebPushError } from 'web-push';
import type { NotificationType } from '../generated/prisma/enums.js';
import { PrismaService } from '../prisma/prisma.service.js';
import { APNS_TOKEN, ApnsClient } from './apns.js';

const EXPO_PUSH_URL = 'https://exp.host/--/api/v2/push/send';
/** The most messages Expo takes in one request. */
const BATCH = 100;
/** A notice nobody could deliver within a day is stale: the push service drops it. */
const WEB_TTL_SECONDS = 24 * 60 * 60;

export interface WebSubscription {
  endpoint: string;
  keys: { p256dh: string; auth: string };
}

export interface PushMessage {
  /** The stored notification it announces, so a tap can open it. */
  id: string;
  userId: string;
  type: NotificationType;
  title: string;
  body: string;
  /** Where a tap leads, for a notification about one thing in particular. */
  opens?: { opens: string; ticketId: string } | null;
  /** For a staff member: the dashboard page a click on the browser's notice opens. */
  url?: string;
}

const GUEST_DEVICE_SELECT = { pushToken: true, platform: true, webP256dh: true, webAuth: true } as const;
const DEVICE_SELECT = { userId: true, ...GUEST_DEVICE_SELECT } as const;

interface Device {
  pushToken: string;
  platform: 'IOS' | 'ANDROID' | 'WEB';
  webP256dh: string | null;
  webAuth: string | null;
}

interface Pair {
  message: Omit<PushMessage, 'userId'>;
  device: Device;
}

/** What a tap needs: which notice it was, and the conversation it opens, if any. */
const payloadData = (message: Omit<PushMessage, 'userId'>) => ({
  notificationId: message.id,
  type: message.type,
  ...message.opens,
  ...(message.url && { url: message.url }),
});

/** True when version «1.0.1» is older than «1.1». Missing parts count as zero. */
export function isOlderVersion(version: string, than: string): boolean {
  const a = version.split('.').map(Number);
  const b = than.split('.').map(Number);
  for (let i = 0; i < Math.max(a.length, b.length); i += 1) {
    const diff = (a[i] ?? 0) - (b[i] ?? 0);
    if (diff !== 0) return diff < 0;
  }
  return false;
}

interface ExpoTicket {
  status: 'ok' | 'error';
  message?: string;
  details?: { error?: string };
}

/**
 * Sends stored notifications on to the student's phones: an iPhone's own APNs token straight to Apple when the
 * APNs key is set, an Expo token through Expo's push service, and a browser's subscription through its own push
 * service (Web Push, with the VAPID keys).
 * The notification is already saved, so a failure here only costs the banner, never the message.
 */
@Injectable()
export class PushService implements OnModuleDestroy {
  private readonly logger = new Logger('Push');
  private readonly accessToken: string | undefined;
  private readonly enabled: boolean;
  private readonly apns: ApnsClient | null;
  private readonly vapid: { subject: string; publicKey: string; privateKey: string } | null;

  constructor(
    private readonly prisma: PrismaService,
    config: ConfigService,
  ) {
    this.accessToken = config.get<string>('EXPO_ACCESS_TOKEN');
    // The tests must never reach a real service.
    this.enabled = config.get<string>('NODE_ENV') !== 'test';
    const keyId = config.get<string>('APNS_KEY_ID');
    const teamId = config.get<string>('APNS_TEAM_ID');
    const key = config.get<string>('APNS_PRIVATE_KEY_BASE64');
    this.apns =
      keyId && teamId && key
        ? new ApnsClient({
            keyId,
            teamId,
            privateKey: Buffer.from(key, 'base64').toString('utf8'),
            topic: config.get<string>('APNS_TOPIC') ?? 'com.qimam.quran',
          })
        : null;
    const publicKey = config.get<string>('VAPID_PUBLIC_KEY');
    const privateKey = config.get<string>('VAPID_PRIVATE_KEY');
    const subject = config.get<string>('VAPID_SUBJECT');
    this.vapid = publicKey && privateKey && subject ? { subject, publicKey, privateKey } : null;
  }

  /** The key a browser subscribes with. Null while Web Push isn't set up, and the website then doesn't subscribe. */
  get webPushKey(): string | null {
    return this.vapid?.publicKey ?? null;
  }

  onModuleDestroy(): void {
    this.apns?.close();
  }

  async registerDevice(userId: string, pushToken: string, platform: 'IOS' | 'ANDROID'): Promise<void> {
    await this.leaveGuest(pushToken);
    // A phone passed to another student moves with its token, so the last one to sign in owns it.
    await this.prisma.pushDevice.upsert({
      where: { pushToken },
      create: { userId, pushToken, platform },
      update: { userId, platform, lastSeenAt: new Date() },
    });
  }

  /** A browser on the website, with the keys that encrypt each message to it. */
  async registerWebDevice(userId: string, { endpoint, keys }: WebSubscription): Promise<void> {
    const fields = { platform: 'WEB' as const, webP256dh: keys.p256dh, webAuth: keys.auth };
    await this.leaveGuest(endpoint);
    await this.prisma.pushDevice.upsert({
      where: { pushToken: endpoint },
      create: { userId, pushToken: endpoint, ...fields },
      update: { userId, ...fields, lastSeenAt: new Date() },
    });
  }

  /** On sign-out: this phone stops receiving the student's notifications. */
  async removeDevice(userId: string, pushToken: string): Promise<void> {
    await this.prisma.pushDevice.deleteMany({ where: { userId, pushToken } });
  }

  /**
   * Someone signed in on a device a guest wrote from: while signed in it belongs to the account only, so a guest's
   * notice never opens there as if it were the account's. Signed out again, the app registers it as the guest's once more.
   */
  private async leaveGuest(pushToken: string): Promise<void> {
    await this.prisma.supportGuestDevice.deleteMany({ where: { pushToken } });
  }

  /** A guest who wrote to support: support's replies reach their phone or browser with no account. */
  async registerGuestDevice(guestKeyHash: string, pushToken: string, platform: 'IOS' | 'ANDROID'): Promise<void> {
    await this.prisma.supportGuestDevice.upsert({
      where: { pushToken },
      create: { guestKeyHash, pushToken, platform },
      update: { guestKeyHash, platform, lastSeenAt: new Date() },
    });
  }

  async registerGuestWebDevice(guestKeyHash: string, { endpoint, keys }: WebSubscription): Promise<void> {
    const fields = { platform: 'WEB' as const, webP256dh: keys.p256dh, webAuth: keys.auth };
    await this.prisma.supportGuestDevice.upsert({
      where: { pushToken: endpoint },
      create: { guestKeyHash, pushToken: endpoint, ...fields },
      update: { guestKeyHash, ...fields, lastSeenAt: new Date() },
    });
  }

  /** Any phone the app runs on, signed in or not, at each launch: so a notice about a new version reaches every phone. */
  async registerAppDevice(pushToken: string, platform: 'IOS' | 'ANDROID', appVersion: string | null): Promise<void> {
    await this.prisma.appDevice.upsert({
      where: { pushToken },
      create: { pushToken, platform, appVersion },
      update: { platform, appVersion, lastSeenAt: new Date() },
    });
  }

  /**
   * One notice to every phone the app is on: those that reported themselves, signed in or not, and the students'
   * phones signed in from older copies of the app. With `olderThan`, only phones on an older store build; a phone
   * whose build is unknown gets it too. Gives how many phones it went to.
   */
  async broadcast(
    notice: { title: string; body: string; opens: string },
    olderThan: string | null,
    only?: { version: string; platform: 'IOS' | 'ANDROID' | null },
  ): Promise<number> {
    const [reported, signedIn] = await Promise.all([
      this.prisma.appDevice.findMany({ select: { pushToken: true, platform: true, appVersion: true } }),
      this.prisma.pushDevice.findMany({ where: { platform: { not: 'WEB' } }, select: { pushToken: true, platform: true } }),
    ]);
    const phones = new Map<string, Device & { appVersion: string | null }>();
    for (const { pushToken, platform } of signedIn) phones.set(pushToken, { pushToken, platform, webP256dh: null, webAuth: null, appVersion: null });
    for (const { pushToken, platform, appVersion } of reported) phones.set(pushToken, { pushToken, platform, webP256dh: null, webAuth: null, appVersion });
    // An OTA update reaches only the builds of its runtime version, so a phone of unknown build is left out of it.
    const targets = only
      ? [...phones.values()].filter(({ appVersion, platform }) => appVersion === only.version && (!only.platform || platform === only.platform))
      : [...phones.values()].filter(({ appVersion }) => !olderThan || !appVersion || isOlderVersion(appVersion, olderThan));
    if (!this.enabled) return targets.length;
    const message = { id: notice.opens, type: 'GENERAL' as const, title: notice.title, body: notice.body, opens: { opens: notice.opens, ticketId: '' } };
    await this.send(targets.map((device) => ({ message, device })));
    return targets.length;
  }

  async deliver(messages: PushMessage[]): Promise<void> {
    if (!this.enabled || messages.length === 0) return;
    const devices = await this.prisma.pushDevice.findMany({
      where: { userId: { in: [...new Set(messages.map(({ userId }) => userId))] } },
      select: DEVICE_SELECT,
    });
    await this.send(messages.flatMap((message) => devices.filter(({ userId }) => userId === message.userId).map((device) => ({ message, device }))));
  }

  /** To a guest's devices. Nothing is stored for a guest to read later: the conversation itself is the record. */
  async deliverToGuest(guestKeyHash: string, message: Omit<PushMessage, 'userId'>): Promise<void> {
    if (!this.enabled) return;
    const devices = await this.prisma.supportGuestDevice.findMany({ where: { guestKeyHash }, select: GUEST_DEVICE_SELECT });
    await this.send(devices.map((device) => ({ message, device })));
  }

  private async send(pairs: Pair[]): Promise<void> {
    if (pairs.length === 0) return;
    const browsers = pairs.filter(({ device }) => device.platform === 'WEB');
    if (browsers.length > 0) await this.deliverToBrowsers(browsers);

    const phones = pairs.filter(({ device }) => device.platform !== 'WEB');
    const direct = phones.filter(({ device }) => APNS_TOKEN.test(device.pushToken));
    if (direct.length > 0) await this.deliverToApple(direct);

    const outgoing = phones
      .filter(({ device }) => !APNS_TOKEN.test(device.pushToken))
      .map(({ message, device }) => ({
        to: device.pushToken,
        title: message.title,
        body: message.body,
        sound: 'default',
        channelId: 'default',
        priority: 'high',
        data: payloadData(message),
      }));

    for (let start = 0; start < outgoing.length; start += BATCH) {
      const batch = outgoing.slice(start, start + BATCH);
      try {
        const tickets = await this.post(batch);
        // The app was removed or the token replaced: sending there again only fails again.
        await this.forget(batch.filter((_, index) => tickets[index]?.details?.error === 'DeviceNotRegistered').map(({ to }) => to));
        const failed = tickets.filter(({ status, details }) => status === 'error' && details?.error !== 'DeviceNotRegistered');
        if (failed.length > 0) this.logger.warn(`${failed.length} push messages refused: ${failed[0].details?.error ?? failed[0].message}`);
      } catch (error) {
        this.logger.warn(`Push batch failed: ${error instanceof Error ? error.message : String(error)}`);
      }
    }
  }

  /** Tokens that will never take a message again, whether a student's or a guest's. */
  private async forget(tokens: string[]): Promise<void> {
    if (tokens.length === 0) return;
    await Promise.all([
      this.prisma.pushDevice.deleteMany({ where: { pushToken: { in: tokens } } }),
      this.prisma.supportGuestDevice.deleteMany({ where: { pushToken: { in: tokens } } }),
      this.prisma.appDevice.deleteMany({ where: { pushToken: { in: tokens } } }),
    ]);
  }

  private async deliverToBrowsers(pairs: Pair[]): Promise<void> {
    const vapid = this.vapid;
    if (!vapid) {
      this.logger.warn(`${pairs.length} browsers skipped: VAPID_PUBLIC_KEY, VAPID_PRIVATE_KEY and VAPID_SUBJECT are not set`);
      return;
    }
    const ready = pairs.filter(({ device }) => device.webP256dh && device.webAuth);
    const results = await Promise.all(
      ready.map(({ message, device }) =>
        webpush
          .sendNotification(
            { endpoint: device.pushToken, keys: { p256dh: device.webP256dh!, auth: device.webAuth! } },
            JSON.stringify({ title: message.title, body: message.body, data: payloadData(message) }),
            { vapidDetails: vapid, TTL: WEB_TTL_SECONDS, urgency: 'high', timeout: 15_000 },
          )
          .then(
            () => ({ ok: true as const }),
            (error: unknown) => ({
              ok: false as const,
              // The browser unsubscribed, or the site's data was cleared: sending there again only fails again.
              gone: error instanceof WebPushError && (error.statusCode === 404 || error.statusCode === 410),
              reason: error instanceof WebPushError ? `${error.statusCode} ${error.body}` : error instanceof Error ? error.message : String(error),
            }),
          ),
      ),
    );
    await this.forget(ready.filter((_, index) => !results[index].ok && (results[index] as { gone: boolean }).gone).map(({ device }) => device.pushToken));
    const failed = results.filter((r): r is Extract<typeof r, { ok: false }> => !r.ok && !r.gone);
    if (failed.length > 0) this.logger.warn(`${failed.length} browser push messages refused: ${failed[0].reason}`);
  }

  private async deliverToApple(pairs: Pair[]): Promise<void> {
    if (!this.apns) {
      this.logger.warn(`${pairs.length} iPhone push messages skipped: APNS_KEY_ID, APNS_TEAM_ID and APNS_PRIVATE_KEY_BASE64 are not set`);
      return;
    }
    const apns = this.apns;
    const results = await Promise.all(
      pairs.map(({ message, device }) => apns.send(device.pushToken, { title: message.title, body: message.body, data: payloadData(message) })),
    );
    await this.forget(pairs.filter((_, index) => !results[index].ok && (results[index] as { gone: boolean }).gone).map(({ device }) => device.pushToken));
    const failed = results.filter((r): r is Extract<typeof r, { ok: false }> => !r.ok && !r.gone);
    if (failed.length > 0) this.logger.warn(`${failed.length} iPhone push messages refused: ${failed[0].reason}`);
  }

  private async post(batch: object[]): Promise<ExpoTicket[]> {
    const response = await fetch(EXPO_PUSH_URL, {
      method: 'POST',
      headers: {
        Accept: 'application/json',
        'Content-Type': 'application/json',
        ...(this.accessToken && { Authorization: `Bearer ${this.accessToken}` }),
      },
      body: JSON.stringify(batch),
      signal: AbortSignal.timeout(15_000),
    });
    if (!response.ok) throw new Error(`Expo push answered ${response.status}`);
    const { data } = (await response.json()) as { data?: ExpoTicket[] };
    return data ?? [];
  }
}
