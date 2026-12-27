import { z } from 'zod';
import { circleTimeSchema, phoneSchema, trackSchema, trackStartSchema } from '../auth/auth.schemas.js';

/** A name the server itself can use, so one bad value can't reach the reminder job. */
const timeZoneSchema = z
  .string()
  .max(60)
  .refine((zone) => {
    try {
      new Intl.DateTimeFormat('en-US', { timeZone: zone });
      return true;
    } catch {
      return false;
    }
  }, 'unknown time zone');

// Strict at every level: fields such as role, status or phone are rejected, not silently dropped.
export const updateProfileSchema = z
  .strictObject({
    track: z
      .strictObject({ trackId: trackSchema, trackStart: trackStartSchema.nullable() })
      .optional(),
    /** The circle time, for a student who signed up without one. Once set, the administration changes it. */
    circleTime: circleTimeSchema.optional(),
    /** The number staff reach a Google or Apple student on. No code proves it, so it never signs anyone in. */
    contactPhone: phoneSchema.optional(),
    preferences: z
      .strictObject({
        language: z.enum(['ar', 'en']).optional(),
        timeZone: timeZoneSchema.optional(),
        reminderMinutes: z.number().int().min(0).max(1439).optional(),
        // Sent by app versions that had switches for each kind. Accepted and ignored: notifications are always on.
        notifications: z
          .strictObject({
            dailyWird: z.boolean().optional(),
            weeklyReview: z.boolean().optional(),
            newTask: z.boolean().optional(),
            evaluation: z.boolean().optional(),
            badges: z.boolean().optional(),
            general: z.boolean().optional(),
            encouragement: z.boolean().optional(),
          })
          .optional(),
      })
      .optional(),
  })
  .refine(
    ({ track, circleTime, contactPhone, preferences }) => [track, circleTime, contactPhone, preferences].some((change) => change !== undefined),
    'nothing to update',
  );

export type UpdateProfileDto = z.infer<typeof updateProfileSchema>;

/** An Expo push token, such as ExponentPushToken[xxxxxxxx]. */
/** An Expo push token, or an iPhone's own APNs device token (hex) that the server sends to Apple directly. */
const pushTokenSchema = z
  .string()
  .regex(/^(Expo(nent)?PushToken\[[A-Za-z0-9_-]{10,}\]|[0-9a-fA-F]{64,200})$/, 'not a push token');

export const pushDeviceSchema = z.strictObject({ pushToken: pushTokenSchema, platform: z.enum(['ios', 'android']) });
export type PushDeviceDto = z.infer<typeof pushDeviceSchema>;

export const removePushDeviceSchema = z.strictObject({ pushToken: pushTokenSchema });
export type RemovePushDeviceDto = z.infer<typeof removePushDeviceSchema>;

/**
 * The browsers' own push services. The server sends to whatever endpoint it was given, so anything else, such as
 * an address inside its own network, is refused.
 */
const WEB_PUSH_HOSTS = [
  /^fcm\.googleapis\.com$/, // Chrome, Edge on Android, Opera, Samsung Internet
  /^updates\.push\.services\.mozilla\.com$/, // Firefox
  /^web\.push\.apple\.com$/, // Safari
  /^[a-z0-9-]+\.notify\.windows\.com$/, // Edge on Windows
];

const webPushEndpointSchema = z
  .string()
  .max(1024)
  .refine((value) => {
    try {
      const url = new URL(value);
      return url.protocol === 'https:' && url.port === '' && WEB_PUSH_HOSTS.some((host) => host.test(url.hostname));
    } catch {
      return false;
    }
  }, 'not a push service endpoint');

const base64Url = (max: number) => z.string().regex(/^[A-Za-z0-9_-]+=*$/).max(max);

/** A browser's PushSubscription, as its toJSON() gives it. */
export const webPushDeviceSchema = z.object({
  endpoint: webPushEndpointSchema,
  keys: z.object({ p256dh: base64Url(200), auth: base64Url(100) }),
});
export type WebPushDeviceDto = z.infer<typeof webPushDeviceSchema>;

export const removeWebPushDeviceSchema = z.strictObject({ endpoint: webPushEndpointSchema });
export type RemoveWebPushDeviceDto = z.infer<typeof removeWebPushDeviceSchema>;
