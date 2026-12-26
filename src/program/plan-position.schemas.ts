import { z } from 'zod';

/** Changing where a wird begins, by the student or by her teacher. */
const surahParam = z.coerce.number().int().min(1).max(114);
const ayahNumber = z.coerce.number().int().min(1).max(286);

export const positionPreviewQuery = z.strictObject({ surah: surahParam, toAyah: ayahNumber });

export const positionSchema = z.strictObject({
  surah: z.number().int().min(1).max(114),
  fromAyah: z.number().int().min(1).max(286),
  toAyah: z.number().int().min(1).max(286),
  /** Whether the portion after it is today's wird or tomorrow's. */
  startsOn: z.enum(['today', 'tomorrow']).default('today'),
});
