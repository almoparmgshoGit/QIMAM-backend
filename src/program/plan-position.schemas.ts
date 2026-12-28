import { z } from 'zod';

/** Changing where a wird begins, by the student or by her teacher. */
const surahParam = z.coerce.number().int().min(1).max(114);
const ayahNumber = z.coerce.number().int().min(1).max(286);

export const positionPreviewQuery = z.strictObject({ surah: surahParam, toAyah: ayahNumber });

/** The wird itself: one of the track's portions, by its first ayah, or the consolidation of a surah. */
export const wirdPositionSchema = z.discriminatedUnion('kind', [
  z.strictObject({ kind: z.literal('MEMORIZE'), surah: z.number().int().min(1).max(114), fromAyah: z.number().int().min(1).max(286), startsOn: z.enum(['today', 'tomorrow']) }),
  z.strictObject({ kind: z.literal('CONSOLIDATION'), surah: z.number().int().min(1).max(114), startsOn: z.enum(['today', 'tomorrow']) }),
]);
export type WirdPosition = z.infer<typeof wirdPositionSchema>;

/** What was memorized, with the wird after it. Copies of the app from before wirdPositionSchema send this. */
export const positionSchema = z.strictObject({
  surah: z.number().int().min(1).max(114),
  fromAyah: z.number().int().min(1).max(286),
  toAyah: z.number().int().min(1).max(286),
  /** Whether the portion after it is today's wird or tomorrow's. */
  startsOn: z.enum(['today', 'tomorrow']).default('today'),
});
