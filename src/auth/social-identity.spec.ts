import { AppleIdentity } from './apple-identity.js';
import { GoogleIdentity } from './google-identity.js';
import type { SettingsService } from '../program/settings.service.js';

const settingsWith = (signIn: unknown) => ({ get: () => Promise.resolve(signIn) }) as unknown as SettingsService;

const OFF = {
  google: { enabled: false, webClientId: '1-a.apps.googleusercontent.com', iosClientId: null },
  apple: { enabled: false, bundleId: 'com.qimam.quran', servicesId: null, teamId: null, keyId: null, privateKey: null },
};

describe('sign-in providers', () => {
  it('refuse every token while the administration has them off', async () => {
    await expect(new GoogleIdentity(settingsWith(OFF)).verify('x')).rejects.toMatchObject({ response: { code: 'google_unavailable' } });
    await expect(new AppleIdentity(settingsWith(OFF)).verify('x')).rejects.toMatchObject({ response: { code: 'apple_unavailable' } });
  });

  it('refuse Google turned on with no client id', async () => {
    const signIn = { ...OFF, google: { enabled: true, webClientId: null, iosClientId: null } };
    await expect(new GoogleIdentity(settingsWith(signIn)).verify('x')).rejects.toMatchObject({ response: { code: 'google_unavailable' } });
  });

  it('refuse a malformed token as invalid, without calling anyone', async () => {
    const signIn = { google: { ...OFF.google, enabled: true }, apple: { ...OFF.apple, enabled: true } };
    await expect(new GoogleIdentity(settingsWith(signIn)).verify('not.a.jwt')).rejects.toMatchObject({ response: { code: 'invalid_google_token' } });
    await expect(new AppleIdentity(settingsWith(signIn)).verify('not.a.jwt')).rejects.toMatchObject({ response: { code: 'invalid_apple_token' } });
  });

  it('skip Apple calls while the team key is missing', async () => {
    const identity = new AppleIdentity(settingsWith({ ...OFF, apple: { ...OFF.apple, enabled: true } }));
    await expect(identity.exchangeCode('code', 'com.qimam.quran')).resolves.toBeNull();
    await expect(identity.revoke('token', 'com.qimam.quran')).resolves.toBeUndefined();
  });
});
