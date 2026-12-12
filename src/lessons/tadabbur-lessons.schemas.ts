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
    /** A sheikh of the platform's staff... */
    sheikhId: idSchema.nullable(),
    /** ...or one from outside it, by name only, who enters by an invite link. Exactly one of the two. */
    guestSheikhName: textField(120).nullable(),
    /** Staff who run the room beside the sheikh. */
    hostIds: z.array(idSchema).max(10),
    scheduledAt: z.iso.datetime({ offset: true }),
    durationMinutes: z.number().int().min(15).max(240),
  })
  .refine((lesson) => lesson.mode === 'LIVE' || lesson.link !== null, { path: ['link'], message: 'a link lesson needs its link' })
  .refine((lesson) => (lesson.sheikhId === null) !== (lesson.guestSheikhName === null), {
    path: ['sheikhId'],
    message: 'a lesson has one sheikh: of the staff, or a guest by name',
  });
export type LessonDto = z.infer<typeof lessonSchema>;

export const lessonsQuery = z.strictObject({ surah: z.coerce.number().int().min(1).max(114) });

export const speakSchema = z.strictObject({ speaking: z.boolean() });

/** One student, or everyone of the lesson who isn't in the room yet. */
export const remindSchema = z.strictObject({ studentId: idSchema.optional() });

/** The secret of a guest sheikh's invite link. */
export const inviteTokenSchema = z.string().regex(/^[A-Za-z0-9_-]{32,64}$/);

/** The secret of a lesson's guests' link: the same shape as the sheikh's. */
export const guestTokenSchema = inviteTokenSchema;

/**
 * A guest's name, as the room shows it to everyone in it. Control characters and direction marks are taken out
 * first, so a name can't turn the text around it.
 */
export const guestJoinSchema = z.strictObject({
  name: z
    .string()
    .max(200)
    .transform((value) => value.replace(/[\p{Cc}‎‏‪-‮⁦-⁩]/gu, ' ').replace(/\s+/g, ' ').trim())
    .pipe(z.string().min(2).max(60)),
});
