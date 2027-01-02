import { Injectable, type OnModuleInit } from '@nestjs/common';
import { z } from 'zod';
import { PROGRAM_DAY_STARTS_AT_PATTERN, setProgramDayStart } from '../common/program-day.js';
import { SCORE_LIMIT, scoreSchema } from '../common/score.js';
import { phoneField } from '../common/staff-api.js';
import type { Prisma } from '../generated/prisma/client.js';
import { PrismaService } from '../prisma/prisma.service.js';

/** What an exam is out of: 50, 100 or any other number the administration chooses. */
const totalSchema = z.number().min(1).max(SCORE_LIMIT);

export const gateSettingsSchema = z.strictObject({
  tafsir: z.boolean(),
  wrap: z.boolean(),
  wrapCount: z.number().int().min(1).max(50),
  exam: z.boolean(),
  /** What the surah's exam is out of. A value saved before this existed reads as 10. */
  maxScore: totalSchema.default(10),
  passScore: scoreSchema,
  examDelayDays: z.number().int().min(0).max(60),
});

/** As the administration saves it. Only here, so a value already stored is never thrown away for its pass score. */
export const saveGateSettingsSchema = gateSettingsSchema.refine(({ passScore, maxScore }) => passScore <= maxScore, {
  path: ['passScore'],
  message: 'the pass score is above the total',
});

export const featureSettingsSchema = z.strictObject({
  englishEnabled: z.boolean(),
  smartRecitation: z.boolean(),
  offlineRecitation: z.boolean(),
  encouragementEnabled: z.boolean(),
  /** Whether students and their circle's teacher may write to each other in the app. Left out means on. */
  teacherChat: z.boolean().optional(),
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

const callText = z.string().trim().min(1).max(700);

/**
 * The WhatsApp message a tester sends a student whose admission test has begun without her, in the words for each
 * section, and the app's link added under it. Null adds no link.
 */
export const admissionCallSettingsSchema = z.strictObject({
  women: callText,
  men: callText,
  link: z.url({ protocol: /^https$/ }).max(300).nullable(),
});

/** The message as it is sent: the link goes on its own line, unless the administration wrote it in the text already. */
export const admissionCallText = ({ women, men, link }: z.infer<typeof admissionCallSettingsSchema>, section: 'WOMEN' | 'MEN'): string => {
  const text = section === 'MEN' ? men : women;
  return !link || text.includes(link) ? text : `${text}\n\nرابط التطبيق:\n${link}`;
};

/**
 * Whether new students are taken in. Closed, sign-up still works, but the new account goes on the waitlist: no test
 * and no plan until the administration opens enrollment again, which tells each waiting student.
 */
export const enrollmentSettingsSchema = z.strictObject({
  open: z.boolean(),
  /** Shown on the sign-up screen and the waiting screen while closed. Null shows the standard wording. */
  message: z.string().trim().max(300).nullable(),
});

/**
 * Whether new accounts may be made at all. Stopped, sign-up (by number, Google or Apple) is refused, but only while
 * the admission test is required: with no test, sign-up stays open and the account starts as accepted. Existing
 * accounts sign in as always.
 */
export const registrationSettingsSchema = z.strictObject({
  open: z.boolean(),
  /** Shown where sign-up would be while it is stopped. Null shows the standard wording. */
  message: z.string().trim().max(300).nullable(),
});

/** Whether sign-up is refused now: stopped by the administration while the admission test is required. */
export const registrationStopped = (registration: { open: boolean }, admission: { required: boolean }): boolean =>
  !registration.open && admission.required;

/**
 * When teachers take the daily attendance. On, the sheet opens each day at `opensAt` (Riyadh time) and stays open
 * for `hours`, so a window may run past midnight: it records the day it opened on. Off, the sheet is open all day,
 * for the Riyadh calendar day. Attendance the program records itself, as on entering a session's room, is never held to it.
 */
export const attendanceSettingsSchema = z.strictObject({
  enabled: z.boolean(),
  opensAt: z.string().regex(/^([01]\d|2[0-3]):[0-5]\d$/, 'not a time such as 06:00'),
  hours: z.number().int().min(1).max(24),
});

/**
 * When the program's day begins, Riyadh time: the new wird opens and the day before closes, its wird, review,
 * consolidation, daily tasks and automatic attendance. Class, lesson and exam times stay on the calendar.
 */
export const programDaySettingsSchema = z.strictObject({
  startsAt: z.string().regex(PROGRAM_DAY_STARTS_AT_PATTERN, 'not a time from 00:00 to 11:59'),
});

/**
 * Which circles may hold voice sessions, isma or one student's recitation. `blockRecordingCircles` on closes every
 * circle that recites by recording, by its track or its own mode, men's circles included. Off, only a circle set to
 * recordings itself is closed, and those of a recorded track keep their isma. See circleTakesLiveRecitation.
 */
export const liveSessionsSettingsSchema = z.strictObject({
  blockRecordingCircles: z.boolean(),
});

export const appVersion = z.string().trim().regex(/^\d{1,3}(\.\d{1,3}){0,2}$/, 'not a version such as 1.2.0');
const storeUrl = z.url({ protocol: /^https$/ }).max(300).nullable();

/**
 * How the phone app updates. `ota`: whether it fetches the updates published over the air (screens and wording, no
 * store release), and how a downloaded one takes effect: at the next launch, after asking her, or at once. FORCED:
 * at launch a found update covers the app with «updating» until it is fetched and the app restarts on it; an app from
 * before FORCED existed takes it at the next launch.
 * `minVersion`: a store build below it shows only «update the app», with the store links. Null lets every build run.
 */
const OTA_NOTICE_DEFAULT = { enabled: true, title: 'تحديث جديد لتطبيق قمم', body: 'وصلت تحسينات جديدة، اضغط لتحديث التطبيق الآن.' };

export const appUpdatesSettingsSchema = z.strictObject({
  ota: z.strictObject({
    enabled: z.boolean(),
    apply: z.enum(['NEXT_LAUNCH', 'PROMPT', 'IMMEDIATE', 'FORCED']),
  }),
  minVersion: appVersion.nullable(),
  /** The newest store build. An older one is told, once each launch, that a new version is in the store, and may go on. */
  latestVersion: appVersion.nullable().default(null),
  message: z.string().trim().max(300).nullable(),
  storeUrls: z.strictObject({ android: storeUrl, ios: storeUrl }),
  /**
   * The notification sent by itself when an OTA update is published, to the phones that will get it. A tap fetches
   * the update and restarts the app.
   */
  otaNotice: z
    .strictObject({
      enabled: z.boolean(),
      title: z.string().trim().min(1).max(80),
      body: z.string().trim().min(1).max(300),
    })
    .default(OTA_NOTICE_DEFAULT),
});

/**
 * When the copy of the app built into a store release begins to be told to reopen (see stale-app). Null turns
 * it off. Set in the database only: it goes away once a store release holds the app's current screens.
 */
export const staleAppSettingsSchema = z.strictObject({ reopenFrom: z.iso.datetime({ offset: true }).nullable() });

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
  /**
   * What every stage exam is out of, however many surahs are tested: 100 or 50, say. Null counts 10 for each surah, so
   * five surahs are out of 50.
   */
  totalScore: totalSchema.nullable().default(null),
  /** The pass mark: out of the total, or out of a surah's 10 when there is none. */
  passScore: scoreSchema.default(7),
});

/** As the administration saves it: see saveGateSettingsSchema. */
export const saveStageExamSettingsSchema = stageExamSettingsSchema.refine(({ passScore, totalScore }) => passScore <= (totalScore ?? 10), {
  path: ['passScore'],
  message: 'the pass score is above the total',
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

/** The platform's contact details before they became a list. Only its WhatsApp is still read, until a list is saved. */
const contactSettingsSchema = z.strictObject({
  phone: phoneField.nullable(),
  whatsapp: phoneField.nullable(),
  email: z.email().max(120).nullable(),
});

const clockTime = z.string().regex(/^([01]\d|2[0-3]):[0-5]\d$/);

/**
 * The times circles recite at. A student chooses one at sign-up, and her account keeps its id, so a new name or new
 * hours reach everyone who chose it. One that isn't open stays on those accounts and leaves the sign-up form.
 */
export const circleTimesSettingsSchema = z.strictObject({
  items: z
    .array(
      z
        .strictObject({
          id: z.string().trim().min(1).max(40),
          name: z.string().trim().min(1).max(60),
          /** HH:mm. Null, both of them, for a time with no set hours. */
          from: clockTime.nullable(),
          to: clockTime.nullable(),
          open: z.boolean(),
        })
        .refine(({ from, to }) => (from === null) === (to === null), { message: 'both hours or neither', path: ['to'] }),
    )
    .max(20)
    .refine((items) => new Set(items.map(({ id }) => id)).size === items.length, 'repeated id'),
});

const GROUP_HOSTS: Record<'WHATSAPP' | 'TELEGRAM', readonly string[]> = {
  WHATSAPP: ['chat.whatsapp.com', 'whatsapp.com', 'wa.me'],
  TELEGRAM: ['t.me', 'telegram.me'],
};

/** An address on the web, without a sign-in part, which is what an email address typed here turns into. */
const isWebLink = (value: string): boolean => {
  if (!URL.canParse(value)) return false;
  const { protocol, hostname, username } = new URL(value);
  return protocol === 'https:' && hostname.includes('.') && !username;
};

/**
 * Where a contact button leads: any link, kept as it is; a Telegram username (@name), stored as its link; or a
 * WhatsApp number, stored in international form (+9665…).
 */
const contactTarget = z.union([
  z.string().trim().max(300).refine(isWebLink, 'not a link'),
  z.string().trim().regex(/^@[a-z]\w{3,31}$/i).transform((value) => `https://t.me/${value.slice(1)}`),
  phoneField,
]);

const contactMethodsList = z
  .array(z.strictObject({ id: z.string().trim().min(1).max(40), title: z.string().trim().min(1).max(60), value: contactTarget }))
  .max(20);

/**
 * The technical support and contact chats shown beside «contact support» to everyone, signed in or not. All of them
 * open WhatsApp, Telegram or any other link, each under the name the administration gave it, in this order.
 */
export const contactMethodsSettingsSchema = z.strictObject({ items: contactMethodsList });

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

/** A picture uploaded for the welcome page: its file name under uploads/landing/, which is also its public id. */
export const landingImageId = z.string().regex(/^[A-Za-z0-9_-]{16,40}\.(png|jpg|webp)$/, 'not a landing image id');

/** Places inside the apps a welcome-page button may open, beside web, phone and email links. */
export const LANDING_APP_TARGETS = ['app:register', 'app:login', 'app:tracks', 'app:contact', 'app:location'] as const;

const landingTarget = z
  .string()
  .trim()
  .max(300)
  .refine(
    (value) =>
      (LANDING_APP_TARGETS as readonly string[]).includes(value) ||
      /^https:\/\/\S+$/.test(value) ||
      /^tel:\+?[0-9]{5,15}$/.test(value) ||
      /^mailto:[^\s@]+@[^\s@]+$/.test(value),
    'not a link the apps can open',
  );

export const landingButtonSchema = z.strictObject({
  id: z.string().trim().min(1).max(40),
  label: z.string().trim().min(1).max(40),
  target: landingTarget,
  /** One of the program's own button looks, so every page stays in its colours. */
  style: z.enum(['PRIMARY', 'SECONDARY', 'OUTLINE', 'WHATSAPP']),
});

const sectionTitle = z.string().trim().min(1).max(80);

/**
 * The welcome page before signing in, in the app and on the website. Its sections and their order are fixed, so it
 * keeps one look. The administration writes what is in them, chooses the pictures and the buttons, and hides any
 * section. The tracks come from the tracks themselves; the ways to reach the program from the contact methods.
 */
export const landingSettingsSchema = z.strictObject({
  hero: z.strictObject({
    title: z.string().trim().min(1).max(80),
    subtitle: z.string().trim().max(300).nullable(),
    imageId: landingImageId.nullable(),
  }),
  buttons: z.array(landingButtonSchema).max(6),
  about: z.strictObject({ show: z.boolean(), title: sectionTitle, body: z.string().trim().max(1500) }),
  tracks: z.strictObject({
    show: z.boolean(),
    title: sectionTitle,
    subtitle: z.string().trim().max(300).nullable(),
    /** A picture for each track, by its code. A track with none shows the program's own pattern. */
    images: z.record(z.string().trim().min(1).max(40), landingImageId),
  }),
  contact: z.strictObject({ show: z.boolean(), title: sectionTitle }),
  location: z.strictObject({
    show: z.boolean(),
    title: sectionTitle,
    address: z.string().trim().max(300).nullable(),
    /** A map link (Google Maps or another), opened as it is. */
    mapUrl: z.url({ protocol: /^https$/ }).max(500).nullable(),
    imageId: landingImageId.nullable(),
  }),
});

const SCHEMAS = {
  contact: contactSettingsSchema,
  // Null until the administration first saves the list.
  contactMethods: z.strictObject({ items: contactMethodsList.nullable() }),
  circleTimes: circleTimesSettingsSchema,
  supportGroups: supportGroupsSettingsSchema,
  gate: gateSettingsSchema,
  features: featureSettingsSchema,
  permissions: permissionSettingsSchema,
  pledges: pledgeSettingsSchema,
  admission: admissionSettingsSchema,
  admissionCall: admissionCallSettingsSchema,
  enrollment: enrollmentSettingsSchema,
  registration: registrationSettingsSchema,
  appUpdates: appUpdatesSettingsSchema,
  staleApp: staleAppSettingsSchema,
  attendance: attendanceSettingsSchema,
  programDay: programDaySettingsSchema,
  liveSessions: liveSessionsSettingsSchema,
  stageExam: stageExamSettingsSchema,
  signIn: signInSettingsSchema,
  landing: landingSettingsSchema,
} as const;

type Schemas = typeof SCHEMAS;
export type SettingKey = keyof Schemas;
export type SettingValue<K extends SettingKey> = z.infer<Schemas[K]>;

const DEFAULTS: { [K in SettingKey]: SettingValue<K> } = {
  contact: { phone: null, whatsapp: null, email: null },
  contactMethods: { items: null },
  circleTimes: {
    items: [
      { id: 'fajr', name: 'حلقات الفجر', from: null, to: null, open: true },
      { id: 'dhuhr', name: 'حلقات الظهر', from: '11:00', to: '15:00', open: true },
      { id: 'asr', name: 'حلقات العصر', from: '16:00', to: '18:00', open: true },
      { id: 'isha', name: 'حلقات العشاء', from: '19:00', to: '21:00', open: true },
    ],
  },
  supportGroups: { women: [], men: [] },
  gate: { tafsir: true, wrap: true, wrapCount: 5, exam: true, maxScore: 10, passScore: 7, examDelayDays: 14 },
  features: { englishEnabled: true, smartRecitation: true, offlineRecitation: true, encouragementEnabled: true, teacherChat: true },
  permissions: { openRecord: true, editTemplates: true },
  admission: { required: true, scheduling: 'SUPERVISOR' },
  admissionCall: {
    women: 'السلام عليكم، بدأ اختبار القبول وأنا بانتظارك في غرفة الاختبار، ادخلي من تطبيق قمم.',
    men: 'السلام عليكم، بدأ اختبار القبول وأنا بانتظارك في غرفة الاختبار، ادخل من تطبيق قمم.',
    // The website's page that leads each phone to its own store.
    link: 'https://q1mam.com/app',
  },
  enrollment: { open: true, message: null },
  registration: { open: true, message: null },
  appUpdates: {
    ota: { enabled: true, apply: 'PROMPT' },
    minVersion: null,
    latestVersion: null,
    message: null,
    storeUrls: { android: 'https://play.google.com/store/apps/details?id=com.qimam.quran', ios: null },
    otaNotice: OTA_NOTICE_DEFAULT,
  },
  staleApp: { reopenFrom: null },
  attendance: { enabled: false, opensAt: '06:00', hours: 20 },
  programDay: { startsAt: '04:00' },
  liveSessions: { blockRecordingCircles: false },
  stageExam: {
    division: 'SURAHS',
    scheduling: 'TEACHER',
    deductions: { HIFZ: 1, PROMPT: 0.5, HESITATION: 0.25, TAJWEED: 0.25 },
    minSurahs: 3,
    totalScore: null,
    passScore: 7,
  },
  signIn: {
    google: { enabled: false, webClientId: null, iosClientId: null },
    apple: { enabled: false, bundleId: 'com.qimam.quran', servicesId: null, teamId: null, keyId: null, privateKey: null },
  },
  landing: {
    hero: {
      title: 'قمم لحفظ القرآن الكريم',
      subtitle: 'برنامج لحفظ القرآن الكريم وتثبيته ومراجعته، بخطة واضحة لكل مسار ومتابعة يومية.',
      imageId: null,
    },
    buttons: [
      { id: 'register', label: 'التسجيل في البرنامج', target: 'app:register', style: 'PRIMARY' },
      { id: 'login', label: 'تسجيل الدخول', target: 'app:login', style: 'OUTLINE' },
    ],
    about: { show: false, title: 'عن البرنامج', body: '' },
    tracks: { show: true, title: 'المسارات', subtitle: 'اختر المسار الذي يناسبك، واطّلع على خطته قبل التسجيل.', images: {} },
    contact: { show: true, title: 'تواصل معنا' },
    location: { show: false, title: 'موقع المركز', address: null, mapUrl: null, imageId: null },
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
export class SettingsService implements OnModuleInit {
  constructor(private readonly prisma: PrismaService) {}

  /** Before any request is served, so no wird is ever dated by the wrong day. */
  async onModuleInit(): Promise<void> {
    setProgramDayStart((await this.get('programDay')).startsAt);
  }

  /** A stored value that no longer fits its shape falls back to the default, rather than breaking every request. */
  async get<K extends SettingKey>(key: K): Promise<SettingValue<K>> {
    const row = await this.prisma.appSetting.findUnique({ where: { key } });
    const parsed = SCHEMAS[key].safeParse(row?.value);
    return parsed.success ? (parsed.data as SettingValue<K>) : DEFAULTS[key];
  }

  /** The circle times by id, as staff pages show them beside a student. */
  async circleTimesById() {
    const { items } = await this.get('circleTimes');
    const byId = new Map(items.map(({ id, name, from, to }) => [id, { id, name, from, to }]));
    return (id: string | null | undefined) => (id ? (byId.get(id) ?? null) : null);
  }

  /** The times a new student may choose from. */
  async openCircleTimes() {
    const { items } = await this.get('circleTimes');
    return items.filter(({ open }) => open).map(({ id, name, from, to }) => ({ id, name, from, to }));
  }

  /** The WhatsApp and Telegram chats of support and contact. Until a list is saved, the one number set before it existed. */
  async contactMethods() {
    const { items } = await this.get('contactMethods');
    if (items) return items;
    const { whatsapp } = await this.get('contact');
    return whatsapp ? [{ id: 'whatsapp', title: 'واتساب', value: whatsapp }] : [];
  }

  /**
   * The same as the apps read them, each with the link it opens. Copies of the apps from before the list show one
   * WhatsApp number, so they get the first. They hide the phone and email, which are always null now.
   */
  async publicContact() {
    const methods = (await this.contactMethods()).map((method) => ({
      ...method,
      url: method.value.startsWith('https:') ? method.value : `https://wa.me/${method.value.replace(/\D/g, '')}`,
    }));
    return { phone: null, whatsapp: methods.find(({ value }) => value.startsWith('+'))?.value ?? null, email: null, methods };
  }

  async set<K extends SettingKey>(key: K, value: SettingValue<K>): Promise<void> {
    const json = value as Prisma.InputJsonValue;
    await this.prisma.appSetting.upsert({ where: { key }, create: { key, value: json }, update: { value: json } });
    if (key === 'programDay') setProgramDayStart((value as SettingValue<'programDay'>).startsAt);
  }
}
