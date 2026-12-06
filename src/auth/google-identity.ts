import { Injectable } from '@nestjs/common';
import { createRemoteJWKSet, jwtVerify } from 'jose';
import { ApiError } from '../common/api-error.js';
import { SettingsService } from '../program/settings.service.js';
import { providerFailure, text } from './social-identity.js';

/** What a verified Google sign-in tells us about the person. Google gives no phone number here. */
export interface GoogleProfile {
  /** The account's stable id. Unlike the address it never changes, so the account is found by this. */
  sub: string;
  /** Only when Google says the address is verified. */
  email: string | null;
  name: string | null;
  picture: string | null;
}

const GOOGLE_ISSUERS = ['https://accounts.google.com', 'accounts.google.com'];
const GOOGLE_KEYS_URL = new URL('https://www.googleapis.com/oauth2/v3/certs');

/**
 * Checks an ID token from Google Sign-In, on the app or the website: Google's signature, that it was issued to one of
 * the clients the administration entered in the settings, and that it has not expired.
 */
@Injectable()
export class GoogleIdentity {
  // Fetched on first use, then cached and refreshed by jose when Google rotates its keys.
  private readonly keys = createRemoteJWKSet(GOOGLE_KEYS_URL);

  constructor(private readonly settings: SettingsService) {}

  async verify(idToken: string): Promise<GoogleProfile> {
    const { google } = await this.settings.get('signIn');
    const audience = [google.webClientId, google.iosClientId].filter((id): id is string => Boolean(id));
    if (!google.enabled || audience.length === 0) throw new ApiError(503, 'google_unavailable');
    try {
      const { payload } = await jwtVerify(idToken, this.keys, { issuer: GOOGLE_ISSUERS, audience, algorithms: ['RS256'] });
      const sub = text(payload.sub, 255);
      if (!sub) throw new ApiError(401, 'invalid_google_token');
      const picture = text(payload.picture, 500);
      return {
        sub,
        email: payload.email_verified === true ? (text(payload.email, 254)?.toLowerCase() ?? null) : null,
        name: text(payload.name, 120),
        picture: picture?.startsWith('https://') ? picture : null,
      };
    } catch (error) {
      throw providerFailure(error, 'google_unavailable', 'invalid_google_token');
    }
  }
}
