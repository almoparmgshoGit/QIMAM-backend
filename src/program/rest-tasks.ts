import { z } from 'zod';

// The tasks of the days off the wird, such as Friday and Saturday. The administration sets them per track, each on
// the week days it is for, and the student ticks them on the review day with the surahs she reviewed.

export const restDayTaskSchema = z.strictObject({
  /** Kept when a task is edited, so what students ticked stays with it. A new task has none yet. */
  id: z.number().int().min(1).max(2_147_483_647).optional(),
  title: z.string().trim().min(1).max(120),
  subtitle: z.string().trim().max(200).default(''),
  /** Week days, Sunday = 0. */
  days: z
    .array(z.number().int().min(0).max(6))
    .min(1)
    .max(7)
    .refine((days) => new Set(days).size === days.length, 'days must not repeat'),
});

export const restDayTasksSchema = z
  .array(restDayTaskSchema)
  .max(20)
  .refine((tasks) => {
    const ids = tasks.flatMap(({ id }) => (id === undefined ? [] : [id]));
    return new Set(ids).size === ids.length;
  }, 'task ids must not repeat');

export interface RestDayTask {
  id: number;
  title: string;
  subtitle: string;
  days: number[];
}

/** A track's saved tasks. Anything malformed is left out rather than breaking the student's day. */
export function restDayTasksOf(value: unknown): RestDayTask[] {
  if (!Array.isArray(value)) return [];
  return value.flatMap((item) => {
    const parsed = restDayTaskSchema.safeParse(item);
    return parsed.success && parsed.data.id !== undefined ? [{ ...parsed.data, id: parsed.data.id }] : [];
  });
}

/** The tasks set for the day's week day. */
export const restTasksOn = (value: unknown, weekday: number): RestDayTask[] => restDayTasksOf(value).filter(({ days }) => days.includes(weekday));
