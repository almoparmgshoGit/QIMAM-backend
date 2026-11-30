import type { Prisma } from '../generated/prisma/client.js';
import { ApiError } from './api-error.js';

/** The order the administrator gave the tracks by dragging them. Tracks never placed come last, oldest first. */
export const TRACK_ORDER: Prisma.TrackTemplateOrderByWithRelationInput[] = [{ position: { sort: 'asc', nulls: 'last' } }, { createdAt: 'asc' }];

/** The rows whose place changes. A list that isn't exactly the current rows came from an out-of-date page. */
export function placeChanges(rows: { id: string; position: number | null }[], orderedIds: string[]) {
  const current = new Map(rows.map(({ id, position }) => [id, position]));
  if (orderedIds.length !== current.size || orderedIds.some((id) => !current.has(id))) throw new ApiError(409, 'order_out_of_date');
  return orderedIds.flatMap((id, position) => (current.get(id) === position ? [] : [{ id, position }]));
}
