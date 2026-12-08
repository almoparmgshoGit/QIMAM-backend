import { randomBytes } from 'node:crypto';
import { assertImage } from './week-plan-image.js';

/** A cover or a track's picture. The dashboard shrinks larger ones before sending. */
export const MAX_LANDING_IMAGE_BYTES = 5 * 1024 * 1024;

const EXTENSION: Record<string, string> = { 'image/png': 'png', 'image/jpeg': 'jpg', 'image/webp': 'webp' };

export const LANDING_IMAGE_TYPES: Record<string, string> = { png: 'image/png', jpg: 'image/jpeg', webp: 'image/webp' };

/** Where the apps load a welcome-page picture. Each upload has its own id, so it caches for good. */
export const landingImageUrl = (id: string | null): string | null => (id ? `/landing-images/${id}` : null);

/** Checks the file's own bytes and names it: a random id with the extension of what it really is. */
export function newLandingImage(file: { buffer: Buffer } | undefined): { id: string; data: Buffer } {
  const { data, mimeType } = assertImage(file);
  return { id: `${randomBytes(16).toString('base64url')}.${EXTENSION[mimeType]}`, data };
}
