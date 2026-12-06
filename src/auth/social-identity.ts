import { errors } from 'jose';
import { ApiError } from '../common/api-error.js';

/** A string claim that is present and within its column's length, trimmed; otherwise null. */
export const text = (value: unknown, max: number): string | null =>
  typeof value === 'string' && value.trim() && value.length <= max ? value.trim() : null;

/**
 * Turns a failed token check into the answer the student gets. The provider's keys not being reachable is not her
 * fault and is worth trying again; anything wrong with the token itself is refused.
 */
export function providerFailure(error: unknown, unavailable: string, invalid: string): ApiError {
  if (error instanceof ApiError) return error;
  if (error instanceof errors.JWKSTimeout || !(error instanceof errors.JOSEError)) return new ApiError(503, unavailable);
  return new ApiError(401, invalid);
}
