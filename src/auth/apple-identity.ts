import { createPrivateKey } from 'node:crypto';
import { Injectable, Logger } from '@nestjs/common';
import { createRemoteJWKSet, jwtVerify, SignJWT } from 'jose';
import { ApiError } from '../common/api-error.js';
import { SettingsService, type SettingValue } from '../program/settings.service.js';
import { providerFailure, text } from './social-identity.js';

/** What a verified Apple sign-in tells us. Apple gives no picture, and the name only to the device, the first time. */
export interface AppleProfile {
  sub: string;
  /** Only when Apple says it is verified. It may be a private relay address. */
  email: string | null;
  /** The client the token was issued to: the app's bundle id or the website's services id. */
  clientId: string;
}

const APPLE_ISSUER = 'https://appleid.apple.com';
const APPLE_KEYS_URL = new URL('https://appleid.apple.com/auth/keys');
const APPLE_TOKEN_URL = 'https://appleid.apple.com/auth/token';
const APPLE_REVOKE_URL = 'https://appleid.apple.com/auth/revoke';
const REQUEST_TIMEOUT_MS = 10_000;

type AppleSettings = SettingValue<'signIn'>['apple'];

/** Whether the administration entered what the server needs to talk to Apple, beyond checking tokens. */
const canCallApple = (apple: AppleSettings): apple is AppleSettings & { teamId: string; keyId: string; privateKey: string } =>
  Boolean(apple.teamId && apple.keyId && apple.privateKey);

/**
 * Sign in with Apple: checks the identity token from the iPhone app or the website, and keeps the account's link to
 * Apple so it can be revoked when the account is deleted. Apple's App Review asks for that revocation.
 */
@Injectable()
export class AppleIdentity {
  private readonly logger = new Logger(AppleIdentity.name);
  private readonly keys = createRemoteJWKSet(APPLE_KEYS_URL);

  constructor(private readonly settings: SettingsService) {}

  async verify(idToken: string): Promise<AppleProfile> {
    const { apple } = await this.settings.get('signIn');
    if (!apple.enabled) throw new ApiError(503, 'apple_unavailable');
    const audience = [apple.bundleId, apple.servicesId].filter((id): id is string => Boolean(id));
    try {
      const { payload } = await jwtVerify(idToken, this.keys, { issuer: APPLE_ISSUER, audience, algorithms: ['RS256'] });
      const sub = text(payload.sub, 255);
      const clientId = typeof payload.aud === 'string' ? payload.aud : payload.aud?.[0];
      if (!sub || !clientId) throw new ApiError(401, 'invalid_apple_token');
      // Apple writes this claim as a boolean or as the string "true".
      const verified = payload.email_verified === true || payload.email_verified === 'true';
      return { sub, clientId, email: verified ? (text(payload.email, 254)?.toLowerCase() ?? null) : null };
    } catch (error) {
      throw providerFailure(error, 'apple_unavailable', 'invalid_apple_token');
    }
  }

  /**
   * Trades the one-time authorization code for Apple's refresh token, which is what a revocation needs. Best effort:
   * without the team's key, or when Apple refuses, the student still signs in, and the next sign-in tries again.
   */
  async exchangeCode(code: string, clientId: string): Promise<string | null> {
    const { apple } = await this.settings.get('signIn');
    if (!canCallApple(apple)) return null;
    try {
      const response = await fetch(APPLE_TOKEN_URL, {
        method: 'POST',
        headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
        body: new URLSearchParams({
          client_id: clientId,
          client_secret: await this.clientSecret(apple, clientId),
          code,
          grant_type: 'authorization_code',
        }),
        signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
      });
      if (!response.ok) {
        this.logger.warn(`Apple refused the authorization code (${response.status})`);
        return null;
      }
      const body = (await response.json()) as { refresh_token?: unknown };
      return text(body.refresh_token, 1024);
    } catch (error) {
      this.logger.warn(`Apple code exchange failed: ${(error as Error).message}`);
      return null;
    }
  }

  /** Ends the account's link to Apple. Best effort: the account is already gone, whatever Apple answers. */
  async revoke(refreshToken: string, clientId: string): Promise<void> {
    const { apple } = await this.settings.get('signIn');
    if (!canCallApple(apple)) return;
    try {
      const response = await fetch(APPLE_REVOKE_URL, {
        method: 'POST',
        headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
        body: new URLSearchParams({
          client_id: clientId,
          client_secret: await this.clientSecret(apple, clientId),
          token: refreshToken,
          token_type_hint: 'refresh_token',
        }),
        signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
      });
      if (!response.ok) this.logger.warn(`Apple refused the revocation (${response.status})`);
    } catch (error) {
      this.logger.warn(`Apple revocation failed: ${(error as Error).message}`);
    }
  }

  /** Apple's client secret is a short-lived JWT signed with the team's .p8 key. */
  private clientSecret(apple: AppleSettings & { teamId: string; keyId: string; privateKey: string }, clientId: string) {
    return new SignJWT({})
      .setProtectedHeader({ alg: 'ES256', kid: apple.keyId })
      .setIssuer(apple.teamId)
      .setSubject(clientId)
      .setAudience(APPLE_ISSUER)
      .setIssuedAt()
      .setExpirationTime('5m')
      .sign(createPrivateKey(apple.privateKey));
  }
}
