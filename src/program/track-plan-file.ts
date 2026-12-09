import { ApiError } from '../common/api-error.js';

/** A track's plan as a PDF. A whole-Quran plan with its tables stays well under this. */
export const MAX_TRACK_PLAN_BYTES = 20 * 1024 * 1024;

/**
 * Where the app, the website and the dashboard open a track's plan, or null while there is none. The address changes
 * with each upload, so a replaced plan is never served from a cache.
 */
export const trackPlanUrl = (track: { id: string; planFileAt: Date | null }): string | null =>
  track.planFileAt ? `/track-plans/${track.id}?v=${track.planFileAt.getTime()}` : null;

/** Every PDF begins with this, whatever made it. A file named .pdf that doesn't is refused. */
const PDF_SIGNATURE = Buffer.from('%PDF-');

export function assertPdf(file: { buffer: Buffer } | undefined): Buffer {
  if (!file?.buffer.length) throw new ApiError(400, 'file_required');
  if (!file.buffer.subarray(0, PDF_SIGNATURE.length).equals(PDF_SIGNATURE)) throw new ApiError(400, 'invalid_pdf');
  return file.buffer;
}

/** The most PDFs a track may have beside its plan. */
export const MAX_TRACK_FILES = 10;

/** A track's other PDFs, such as a tafsir file, each where the app, the website and the dashboard open it. */
export const trackFilesOut = (files: { id: string; title: string }[]) =>
  files.map(({ id, title }) => ({ id, title, url: `/track-files/${id}` }));

/** The track's other PDFs in the order they were added, as `trackFilesOut` takes them. */
export const TRACK_FILES_SELECT = { orderBy: { createdAt: 'asc' }, select: { id: true, title: true } } as const;
