import { Injectable } from '@nestjs/common';
import { z } from 'zod';
import { phoneField } from '../common/staff-api.js';
import type { Prisma } from '../generated/prisma/client.js';
import { PrismaService } from '../prisma/prisma.service.js';

export const gateSettingsSchema = z.strictObject({
  tafsir: z.boolean(),
  wrap: z.boolean(),
  wrapCount: z.number().int().min(1).max(50),
  exam: z.boolean(),
  passScore: z.number().min(0).max(10),
  examDelayDays: z.number().int().min(0).max(60),
});

export const featureSettingsSchema = z.strictObject({
  englishEnabled: z.boolean(),
  smartRecitation: z.boolean(),
  offlineRecitation: z.boolean(),
  encouragementEnabled: z.boolean(),
});

export const permissionSettingsSchema = z.strictObject({
  /** Whether a new teacher sees evaluations from before a transfer. */
  openRecord: z.boolean(),
  /** Whether supervisors may choose which track a circle presents. */
  editTemplates: z.boolean(),
});

export const pledgeSettingsSchema = z.strictObject({
  version: z.number().int().min(1),
  items: z.array(z.string().trim().min(1).max(300)).length(3),
});

export const admissionSettingsSchema = z.strictObject({
  /** Whether a new student waits for the recitation test before starting. */
  required: z.boolean(),
  /**
   * Who sets the test's time. SUPERVISOR: when assigning the teacher. STUDENT: she books one of the
   * teacher's times. BOTH: the supervisor may set it, and if she leaves it open, the student books.
   * A value saved before this existed reads as SUPERVISOR.
   */
  scheduling: z.enum(['SUPERVISOR', 'STUDENT', 'BOTH']).default('SUPERVISOR'),
});

/**
 * Whether new students are taken in. Closed, sign-up still works, but the new account goes on the waitlist: no test
 * and no plan until the administration opens enrollment again, which tells each waiting student.
 */
export const enrollmentSettingsSchema = z.strictObject({
  open: z.boolean(),
  /** Shown on the sign-up screen and the waiting screen while closed. Null shows the standard wording. */
  message: z.string().trim().max(300).nullable(),
});

const appVersion = z.string().trim().regex(/^\d{1,3}(\.\d{1,3}){0,2}$/, 'not a version such as 1.2.0');
const storeUrl = z.url({ protocol: /^https$/ }).max(300).nullable();

/**
 * How the phone app updates. `ota`: whether it fetches the updates published over the air (screens and wording, no
 * store release), and how a downloaded one takes effect: at the next launch, after asking her, or at once.
 * `minVersion`: a store build below it shows only «update the app», with the store links. Null lets every build run.
 */
export const appUpdatesSettingsSchema = z.strictObject({
  ota: z.strictObject({
    enabled: z.boolean(),
    apply: z.enum(['NEXT_LAUNCH', 'PROMPT', 'IMMEDIATE']),
  }),
  minVersion: appVersion.nullable(),
  message: z.string().trim().max(300).nullable(),
  storeUrls: z.strictObject({ android: storeUrl, ios: storeUrl }),
});

const deduction = z.number().min(0).max(10);

export const stageExamSettingsSchema = z.strictObject({
  /** Where the sevenths begin: at the surahs of «فمي بشوق», or every 86 pages or so. */
  division: z.enum(['SURAHS', 'PAGES']),
  /**
   * Who sets the exam's time. TEACHER: the examiner. SUPERVISOR: the supervisor of the circle's teacher. STUDENT: she books one of
   * the examiner's offered times. The supervisor may set or move it in every case.
   */
  scheduling: z.enum(['TEACHER', 'SUPERVISOR', 'STUDENT']),
  /** What each mistake takes off a recited surah's 10. A value saved before these existed reads the defaults. */
  deductions: z
    .strictObject({
      HIFZ: deduction,
      PROMPT: deduction,
      HESITATION: deduction,
      TAJWEED: deduction,
    })
    .default({ HIFZ: 1, PROMPT: 0.5, HESITATION: 0.25, TAJWEED: 0.25 }),
  /** The fewest surahs the examiner hears before the result can be recorded. */
  minSurahs: z.number().int().min(1).max(20).default(3),
  /** Out of 10. */
  passScore: z.number().min(0).max(10).default(7),
});

const googleClientId = z.string().trim().regex(/^[0-9]+-[a-z0-9]+.apps.googleusercontent.com$/, 'not a Google OAuth client id');
const appleId = z.string().trim().regex(/^[A-Za-z0-9][A-Za-z0-9.-]{1,154}$/, 'not an Apple identifier');
const appleTenChars = z.string().trim().regex(/^[A-Z0-9]{10}$/, 'must be 10 capital letters or digits');

/**
 * How students may sign in besides a phone number, with the keys each one needs. The administration fills these in,
 * so no server restart is needed. apple.privateKey is a secret: it is never sent back to the dashboard.
 */
export const signInSettingsSchema = z.strictObject({
  google: z.strictObject({
    enabled: z.boolean(),
    /** The Web client: the website signs in with it, and the app asks Google for tokens addressed to it. */
    webClientId: googleClientId.nullable(),
    /** The iOS client, which the iPhone app signs in with. */
    iosClientId: googleClientId.nullable(),
  }),
  apple: z.strictObject({
    enabled: z.boolean(),
    /** The iPhone app's bundle id: Apple addresses the app's tokens to it. */
    bundleId: appleId,
    /** The Services ID the website signs in with. Without it, Apple sign-in is offered in the app only. */
    servicesId: appleId.nullable(),
    /** With the key below, lets the server revoke a deleted account's link to Apple. */
    teamId: appleTenChars.nullable(),
    keyId: appleTenChars.nullable(),
    /** The .p8 key's PEM text. Secret. */
    privateKey: z.string().max(4000).nullable(),
  }),
});

/**
 * The platform's own contact details, shown beside «contact support» to everyone, signed in or not. Null hides
 * that button. Numbers are stored in international form (+9665…), so the apps can dial and open WhatsApp as-is.
 */
export const contactSettingsSchema = z.strictObject({
  phone: phoneField.nullable(),
  whatsapp: phoneField.nullable(),
  email: z.email().max(120).nullable(),
});

const GROUP_HOSTS: Record<'WHATSAPP' | 'TELEGRAM', readonly string[]> = {
  WHATSAPP: ['chat.whatsapp.com', 'whatsapp.com', 'wa.me'],
  TELEGRAM: ['t.me', 'telegram.me'],
};

/** One support group: the invite link of a WhatsApp group or channel, or of a Telegram group or channel. */
export const supportGroupSchema = z
  .strictObject({
    id: z.string().trim().min(1).max(40),
    platform: z.enum(['WHATSAPP', 'TELEGRAM']),
    title: z.string().trim().min(1).max(80),
    description: z.string().trim().max(200).nullable(),
    url: z.url({ protocol: /^https$/ }).max(300),
  })
  .refine((group) => GROUP_HOSTS[group.platform].includes(new URL(group.url).hostname.toLowerCase().replace(/^www\./, '')), {
    message: 'link does not match the platform',
    path: ['url'],
  });

/**
 * The support groups a signed-in student sees: the women's to a female student, the men's to a male one, each list
 * in its order. An empty list hides the section.
 */
export const supportGroupsSettingsSchema = z.strictObject({
  women: z.array(supportGroupSchema).max(20),
  men: z.array(supportGroupSchema).max(20),
});

const SCHEMAS = {
  contact: contactSettingsSchema,
  supportGroups: supportGroupsSettingsSchema,
  gate: gateSettingsSchema,
  features: featureSettingsSchema,
  permissions: permissionSettingsSchema,
  pledges: pledgeSettingsSchema,
  admission: admissionSettingsSchema,
  enrollment: enrollmentSettingsSchema,
  appUpdates: appUpdatesSettingsSchema,
  stageExam: stageExamSettingsSchema,
  signIn: signInSettingsSchema,
} as const;

type Schemas = typeof SCHEMAS;
export type SettingKey = keyof Schemas;
export type SettingValue<K extends SettingKey> = z.infer<Schemas[K]>;

const DEFAULTS: { [K in SettingKey]: SettingValue<K> } = {
  contact: { phone: null, whatsapp: null, email: null },
  supportGroups: { women: [], men: [] },
  gate: { tafsir: true, wrap: true, wrapCount: 5, exam: true, passScore: 7, examDelayDays: 14 },
  features: { englishEnabled: true, smartRecitation: true, offlineRecitation: true, encouragementEnabled: true },
  permissions: { openRecord: true, editTemplates: true },
  admission: { required: true, scheduling: 'SUPERVISOR' },
  enrollment: { open: true, message: null },
  appUpdates: {
    ota: { enabled: true, apply: 'PROMPT' },
    minVersion: null,
    message: null,
    storeUrls: { android: 'https://play.google.com/store/apps/details?id=com.qimam.quran', ios: null },
  },
  stageExam: {
    division: 'SURAHS',
    scheduling: 'TEACHER',
    deductions: { HIFZ: 1, PROMPT: 0.5, HESITATION: 0.25, TAJWEED: 0.25 },
    minSurahs: 3,
    passScore: 7,
  },
  signIn: {
    google: { enabled: false, webClientId: null, iosClientId: null },
    apple: { enabled: false, bundleId: 'com.qimam.quran', servicesId: null, teamId: null, keyId: null, privateKey: null },
  },
  pledges: {
    version: 1,
    // In the order of the consent types: terms, plan pledge, seriousness pledge.
    items: [
      'أوافق على سياسة الخصوصية وشروط الاستخدام',
      'أتعهد لله أن أطبق الخطة كما هي بجميع تفاصيلها',
      'أتعهد بالجدية التامة في الدورة',
    ],
  },
};

@Injectable()
export class SettingsService {
  constructor(private readonly prisma: PrismaService) {}

  /** A stored value that no longer fits its shape falls back to the default, rather than breaking every request. */
  async get<K extends SettingKey>(key: K): Promise<SettingValue<K>> {
    const row = await this.prisma.appSetting.findUnique({ where: { key } });
    const parsed = SCHEMAS[key].safeParse(row?.value);
    return parsed.success ? (parsed.data as SettingValue<K>) : DEFAULTS[key];
  }

  async set<K extends SettingKey>(key: K, value: SettingValue<K>): Promise<void> {
    const json = value as Prisma.InputJsonValue;
    await this.prisma.appSetting.upsert({ where: { key }, create: { key, value: json }, update: { value: json } });
  }
}
