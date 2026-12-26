import { ApiError } from '../common/api-error.js';
import { programDate } from '../common/program-day.js';

/** A photo of a written plan. Phones take larger ones, so the dashboard asks for less and the API allows this. */
export const MAX_WEEK_PLAN_BYTES = 10 * 1024 * 1024;

const DAY_MS = 24 * 60 * 60 * 1000;

/** The Sunday the week holding this day begins on, Riyadh time, as the weekly plan counts its weeks. */
export const weekStartOf = (now = new Date()): Date => {
  const today = programDate(now);
  return new Date(today.getTime() - today.getUTCDay() * DAY_MS);
};

export const nextWeekStart = (now = new Date()): Date => new Date(weekStartOf(now).getTime() + 7 * DAY_MS);

/** Where the app, the website and the dashboard show the picture. Each upload has its own id, so it caches for good. */
export const weekPlanUrl = (image: { id: string }): string => `/week-plans/${image.id}`;

/** Checks the file's own bytes, since its name and declared type are whatever the browser sent. */
export function assertImage(file: { buffer: Buffer } | undefined): { data: Buffer; mimeType: string } {
  if (!file?.buffer.length) throw new ApiError(400, 'file_required');
  const data = file.buffer;
  if (data.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))) return { data, mimeType: 'image/png' };
  if (data[0] === 0xff && data[1] === 0xd8 && data[2] === 0xff) return { data, mimeType: 'image/jpeg' };
  if (data.subarray(0, 4).toString('ascii') === 'RIFF' && data.subarray(8, 12).toString('ascii') === 'WEBP') return { data, mimeType: 'image/webp' };
  throw new ApiError(400, 'invalid_image');
}
