import { createHash, randomBytes } from 'node:crypto';
import { createParamDecorator, type ExecutionContext } from '@nestjs/common';
import type { Request } from 'express';
import { ApiError } from '../common/api-error.js';

/**
 * A guest writes to support without an account. Their device keeps a random key the server hands out with their
 * first conversation, and sends it as `Authorization: Guest <key>`. Only its hash is stored, so the database alone
 * can't be used to read or answer as a guest.
 */
const GUEST_HEADER = /^Guest ([A-Za-z0-9_-]{43})$/;

export const newGuestKey = (): string => randomBytes(32).toString('base64url');

export const hashGuestKey = (key: string): string => createHash('sha256').update(key).digest('hex');

const keyHashFrom = (context: ExecutionContext): string | null => {
  const request = context.switchToHttp().getRequest<Request>();
  const key = GUEST_HEADER.exec(request.headers.authorization ?? '')?.[1];
  return key ? hashGuestKey(key) : null;
};

/** The hash of the caller's guest key. Without one, the request is refused. */
export const GuestKeyHash = createParamDecorator((_: unknown, context: ExecutionContext): string => {
  const hash = keyHashFrom(context);
  if (!hash) throw new ApiError(401, 'invalid_guest_key');
  return hash;
});

/** The hash of the caller's guest key, or null on a first visit, before the server has given one out. */
export const OptionalGuestKeyHash = createParamDecorator((_: unknown, context: ExecutionContext): string | null => keyHashFrom(context));

/** Where a guest's connections are kept in the live hub, apart from every account id. */
export const guestHubId = (guestKeyHash: string): string => `guest:${guestKeyHash}`;
export const isGuestHubId = (id: string): boolean => id.startsWith('guest:');
export const guestKeyHashOf = (hubId: string): string => hubId.slice('guest:'.length);
