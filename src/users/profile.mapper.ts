import type {
  AdmissionStatus,
  Language,
  NotificationType,
  StabilizationStart,
  StudentSection,
  TrackId,
} from '../generated/prisma/enums.js';

// The API speaks the same values as the app's types. The database uses its own enums.

const TRACK_TO_API = { ADVANCED: 'advanced', STEADY: 'steady', STABILIZATION: 'stabilization' } as const;
const START_TO_API = { KAHF: 'kahf', FATIHA: 'fatiha' } as const;
const LANGUAGE_TO_API = { AR: 'ar', EN: 'en' } as const;
const SECTION_TO_API = { WOMEN: 'women', MEN: 'men' } as const;
const NOTIFICATION_TO_API = {
  DAILY_WIRD: 'dailyWird',
  WEEKLY_REVIEW: 'weeklyReview',
  NEW_TASK: 'newTask',
  EVALUATION: 'evaluation',
  BADGES: 'badges',
  GENERAL: 'general',
  ENCOURAGEMENT: 'encouragement',
} as const;

const invert = <K extends string, V extends string>(map: Record<K, V>) =>
  Object.fromEntries(Object.entries(map).map(([key, value]) => [value, key])) as Record<V, K>;

const TRACK_FROM_API = invert(TRACK_TO_API);
const START_FROM_API = invert(START_TO_API);
const LANGUAGE_FROM_API = invert(LANGUAGE_TO_API);
const SECTION_FROM_API = invert(SECTION_TO_API);


/** Only the original tracks have an enum value. A track the administrator added is known by its template alone. */
export const toTrackId = (code: string): TrackId | null =>
  Object.hasOwn(TRACK_FROM_API, code) ? TRACK_FROM_API[code as keyof typeof TRACK_FROM_API] : null;
export const toStabilizationStart = (value: keyof typeof START_FROM_API): StabilizationStart => START_FROM_API[value];
export const toLanguage = (value: keyof typeof LANGUAGE_FROM_API): Language => LANGUAGE_FROM_API[value];
export const toSection = (value: keyof typeof SECTION_FROM_API): StudentSection => SECTION_FROM_API[value];

export interface ProfileRecord {
  id: string;
  fullName: string;
  phone: string | null;
  contactPhone: string | null;
  googleSub: string | null;
  appleSub: string | null;
  contactEmail: string | null;
  avatarUrl: string | null;
  country: string | null;
  region: string | null;
  city: string | null;
  ageBand: string | null;
  circleTime: string | null;
  section: StudentSection;
  trackTemplate: { code: string } | null;
  trackStart: StabilizationStart | null;
  language: Language;
  notificationPrefs: { type: NotificationType; enabled: boolean }[];
  memberships: { id: string }[];
  admissionStatus: AdmissionStatus;
  admissionNote: string | null;
  guideReadAt: Date | null;
  timeZone: string | null;
  reminderMinutes: number;
}

/** Google students must give a contact number. Apple forbids requiring one of those who sign in with Apple. */
function phoneAsk({ phone, contactPhone, googleSub, appleSub }: ProfileRecord): 'required' | 'optional' | null {
  if (phone || contactPhone) return null;
  if (googleSub) return 'required';
  return appleSub ? 'optional' : null;
}

/** The explicit list of what a student may see of their own record. New columns stay private by default. */
export function toProfile(record: ProfileRecord) {
  return {
    id: record.id,
    name: record.fullName,
    /** Null for a student who signed up with Google or Apple. */
    phone: record.phone,
    /** Whether the apps ask for a contact number, from a student who signed up before it was asked. */
    phoneAsk: phoneAsk(record),
    /** The Google or Apple account's address, and Google's picture, for a student who signed up that way. */
    email: record.contactEmail,
    avatarUrl: record.avatarUrl,
    country: record.country,
    region: record.region,
    city: record.city,
    ageBand: record.ageBand,
    circleTime: record.circleTime,
    section: SECTION_TO_API[record.section],
    trackId: record.trackTemplate?.code ?? null,
    trackStart: record.trackStart && START_TO_API[record.trackStart],
    hasCircle: record.memberships.length > 0,
    admission: { status: record.admissionStatus.toLowerCase(), note: record.admissionNote },
    /** False until the student reads the method guide. The apps keep her program closed until then. */
    guideRead: record.guideReadAt !== null,
    preferences: {
      language: LANGUAGE_TO_API[record.language],
      timeZone: record.timeZone,
      reminderMinutes: record.reminderMinutes,
      // Always on. Still sent, for app versions that show a switch per kind.
      notifications: Object.fromEntries(Object.values(NOTIFICATION_TO_API).map((key) => [key, true])),
    },
  };
}
