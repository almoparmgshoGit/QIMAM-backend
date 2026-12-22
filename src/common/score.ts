import { z } from 'zod';

/**
 * A score the staff enter, and a pass mark. The administration asked for no upper limit, so a score is any number
 * from zero up; the only bound is what the database columns hold (Decimal(7, 2)).
 */
export const SCORE_LIMIT = 99_999;

export const scoreSchema = z.number().min(0).max(SCORE_LIMIT);
