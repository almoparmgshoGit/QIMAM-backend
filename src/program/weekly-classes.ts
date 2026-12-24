import { z } from 'zod';
import type { StudentSection } from '../generated/prisma/enums.js';
import { riyadhDate, riyadhDayStart } from '../common/staff-api.js';

// A correction track's weekly classes, such as «الأحد 8:00 م for an hour». The administration sets them, everyone
// with the app sees the next ones, and the correction teacher opens each at its time. Times are Riyadh's.

const MINUTE_MS = 60_000;
const DAY_MS = 24 * 60 * MINUTE_MS;

/** A teacher may open her class this long before its time, to settle in before the students. */
export const CLASS_OPENS_EARLY_MS = 10 * MINUTE_MS;
/** Every class comes round within a week, so this shows each one's next time. */
export const CLASS_AHEAD_DAYS = 7;

export const weeklyClassIdSchema = z.string().regex(/^[A-Za-z0-9_-]{1,40}$/);

const weeklyClassSchema = z.strictObject({
  id: weeklyClassIdSchema,
  /** Its name to the students. Empty takes the track's name. */
  title: z.string().trim().max(120).default(''),
  /** The week day, Sunday = 0. */
  day: z.number().int().min(0).max(6),
  /** HH:MM */
  from: z.string().regex(/^([01]\d|2[0-3]):[0-5]\d$/),
  minutes: z.number().int().min(10).max(360).default(60),
  /** Who it is for. Null is for everyone. */
  section: z.enum(['WOMEN', 'MEN']).nullable().default(null),
  /** Who gives it. Null lets any correction teacher of the track open it. */
  teacherId: z.string().max(32).nullable().default(null),
});
export type WeeklyClass = z.infer<typeof weeklyClassSchema>;

export const weeklyClassesSchema = z
  .array(weeklyClassSchema)
  .max(40)
  .refine((classes) => new Set(classes.map(({ id }) => id)).size === classes.length, 'class ids must not repeat');

/** Minutes from the start of the week to the class. */
const weekMinute = ({ day, from }: Pick<WeeklyClass, 'day' | 'from'>) => day * 24 * 60 + minutesOf(from);
const minutesOf = (clock: string) => Number(clock.slice(0, 2)) * 60 + Number(clock.slice(3));

/** A track's saved classes in the week's order. Anything malformed is left out. */
export function weeklyClassesOf(value: unknown): WeeklyClass[] {
  if (!Array.isArray(value)) return [];
  return value
    .flatMap((item) => {
      const parsed = weeklyClassSchema.safeParse(item);
      return parsed.success ? [parsed.data] : [];
    })
    .sort((a, b) => weekMinute(a) - weekMinute(b));
}

export interface ClassTime {
  weeklyClass: WeeklyClass;
  startsAt: Date;
  endsAt: Date;
}

/** Each class's times not over yet, soonest first. One running now is included, even one that began before midnight. */
export function classTimes(classes: WeeklyClass[], now = new Date(), days = CLASS_AHEAD_DAYS): ClassTime[] {
  const today = riyadhDayStart(now).getTime();
  const weekday = riyadhDate(now).getUTCDay();
  const until = now.getTime() + days * DAY_MS;
  const times: ClassTime[] = [];
  for (let offset = -1; offset <= days; offset++) {
    const day = (((weekday + offset) % 7) + 7) % 7;
    for (const weeklyClass of classes) {
      if (weeklyClass.day !== day) continue;
      const startsAt = new Date(today + offset * DAY_MS + minutesOf(weeklyClass.from) * MINUTE_MS);
      const endsAt = new Date(startsAt.getTime() + weeklyClass.minutes * MINUTE_MS);
      if (endsAt > now && startsAt.getTime() < until) times.push({ weeklyClass, startsAt, endsAt });
    }
  }
  return times.sort((a, b) => a.startsAt.getTime() - b.startsAt.getTime());
}

/** The class's time a teacher may open now, from a little before it starts until it ends. */
export const openableTime = (weeklyClass: WeeklyClass, now = new Date()): ClassTime | null =>
  classTimes([weeklyClass], now).find(({ startsAt }) => startsAt.getTime() - CLASS_OPENS_EARLY_MS <= now.getTime()) ?? null;

const CLASS_COUNT = (count: number) => (count === 1 ? 'حصة أسبوعية' : count === 2 ? 'حصتان أسبوعيًا' : count <= 10 ? `${count} حصص أسبوعيًا` : `${count} حصة أسبوعيًا`);
/** «3 حصص أسبوعيًا». Null with none. */
export const classCountLabel = (count: number): string | null => (count === 0 ? null : CLASS_COUNT(count));

/** The class's teacher, once she still corrects the track; otherwise it is open to any of them. */
export interface ClassTeacher {
  id: string;
  fullName: string;
  section: StudentSection;
}
export const teacherOfClass = (weeklyClass: WeeklyClass, teachers: ClassTeacher[]): ClassTeacher | null =>
  teachers.find(({ id }) => id === weeklyClass.teacherId) ?? null;

/** Whether this teacher may open the class: it is hers, or nobody's and for her section. */
export function teacherTakesClass(weeklyClass: WeeklyClass, teacher: ClassTeacher, teachers: ClassTeacher[]): boolean {
  const own = teacherOfClass(weeklyClass, teachers);
  return own ? own.id === teacher.id : weeklyClass.section === null || weeklyClass.section === teacher.section;
}

/** The id a class not opened yet has among the public lessons. Its session has its own once opened. */
export const classLessonId = (weeklyClass: WeeklyClass, startsAt: Date) => `class-${weeklyClass.id}-${startsAt.getTime()}`;
