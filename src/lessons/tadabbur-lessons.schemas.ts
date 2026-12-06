import { z } from 'zod';
import { idSchema, textField } from '../common/staff-api.js';

const httpsLink = z
  .url()
  .max(500)
  .refine((value) => new URL(value).protocol === 'https:', 'the link must use https');

export const lessonSchema = z
  .strictObject({
    surah: z.number().int().min(1).max(114),
    trackTemplateId: idSchema,
    section: z.enum(['WOMEN', 'MEN']),
    title: textField(160),
    mode: z.enum(['LIVE', 'LINK']),
    link: httpsLink.nullable(),
    sheikhId: idSchema,
    /** Staff who run the room beside the sheikh. */
    hostIds: z.array(idSchema).max(10),
    scheduledAt: z.iso.datetime({ offset: true }),
    durationMinutes: z.number().int().min(15).max(240),
  })
  .refine((lesson) => lesson.mode === 'LIVE' || lesson.link !== null, { path: ['link'], message: 'a link lesson needs its link' });
export type LessonDto = z.infer<typeof lessonSchema>;

export const lessonsQuery = z.strictObject({ surah: z.coerce.number().int().min(1).max(114) });

export const speakSchema = z.strictObject({ speaking: z.boolean() });

/** One student, or everyone of the lesson who isn't in the room yet. */
export const remindSchema = z.strictObject({ studentId: idSchema.optional() });
