import argon2 from 'argon2';
import { generateKeyPairSync } from 'node:crypto';
import 'dotenv/config';
import request from 'supertest';
import { randomId } from '../src/common/ids.js';
import { appleToken, createTestApp, googleToken, keepStaffSignedIn, REGISTRATION, type TestApp } from './helpers.js';

const { trackId: _trackId, trackStart: _trackStart, ...NEW_STUDENT } = REGISTRATION;
const ORIGIN = 'http://localhost:3000';
const PASSWORD = 'Sturdy-Pass-9271-xyz';
type Agent = ReturnType<typeof request.agent>;

describe('signing in with Google or Apple', () => {
  let t: TestApp;

  beforeAll(async () => {
    t = await createTestApp();
  });
  afterAll(async () => {
    await t.app.close();
  });

  const google = (idToken: string) => t.http().post('/v1/auth/google').send({ idToken });
  const apple = (idToken: string, extra: object = {}) => t.http().post('/v1/auth/apple').send({ idToken, ...extra });
  const finish = (signupToken: string, extra: object = {}) =>
    t.http().post('/v1/auth/social/register').send({ signupToken, ...NEW_STUDENT, ...extra });
  const me = (token: string) => t.http().get('/v1/me').set('Authorization', `Bearer ${token}`);
  const patchMe = (token: string, changes: object) => t.http().patch('/v1/me').set('Authorization', `Bearer ${token}`).send(changes);

  /** Signs up a new Google account and returns its session. */
  async function signUpWithGoogle(sub: string, extra: object = {}) {
    const first = await google(googleToken({ sub, ...extra })).expect(200);
    return (await finish((first.body as { signupToken: string }).signupToken).expect(201)).body as { accessToken: string };
  }

  describe('Google', () => {
    it('gives a new account what Google knows and a sign-up token, and creates nothing', async () => {
      const res = await google(googleToken({ sub: 'g-new-1', name: 'Noura Mohammed Alotaibi' })).expect(200);

      expect(res.body).toMatchObject({
        needsRegistration: true,
        profile: { name: 'Noura Mohammed Alotaibi', email: 'student@gmail.com', picture: 'https://lh3.googleusercontent.com/a/photo' },
      });
      expect(res.body.signupToken).toEqual(expect.any(String));
      expect(res.body).not.toHaveProperty('accessToken');
      expect(await t.prisma.user.count({ where: { googleSub: 'g-new-1' } })).toBe(0);
    });

    it('creates the account with no phone and no code, keeping the picture and address', async () => {
      const session = await signUpWithGoogle('g-create-1');
      expect(t.sent).toHaveLength(0);

      const profile = (await me(session.accessToken).expect(200)).body as Record<string, unknown>;
      expect(profile).toMatchObject({
        name: NEW_STUDENT.fullName,
        phone: null,
        email: 'student@gmail.com',
        avatarUrl: 'https://lh3.googleusercontent.com/a/photo',
        section: 'women',
      });
    });

    it('keeps the number she types for staff only: it never signs in, whoever holds it', async () => {
      const number = '+966551230987';
      const { signupToken } = (await google(googleToken({ sub: 'g-contact-1' })).expect(200)).body as { signupToken: string };
      await finish(signupToken, { phone: '0551' }).expect(400);
      await finish(signupToken, { phone: '+966 55 123 0987' }).expect(201);
      expect(t.sent).toHaveLength(0);
      const user = await t.prisma.user.findUniqueOrThrow({ where: { googleSub: 'g-contact-1' } });
      expect(user).toMatchObject({ phone: null, contactPhone: number });

      // Two students may give one number, a family's for instance, and it stays free for its own account.
      const other = (await google(googleToken({ sub: 'g-contact-2' })).expect(200)).body as { signupToken: string };
      await finish(other.signupToken, { phone: number }).expect(201);
      expect(await t.prisma.user.findUnique({ where: { phone: number } })).toBeNull();
    });

    it('asks a student with no number for one, and stops once she gives it', async () => {
      const { accessToken } = await signUpWithGoogle('g-ask-1');
      expect((await me(accessToken).expect(200)).body).toMatchObject({ phone: null, phoneAsk: 'required' });

      await patchMe(accessToken, { contactPhone: '0551' }).expect(400);
      const saved = await patchMe(accessToken, { contactPhone: '+966 55 123 0986' }).expect(200);
      expect(saved.body).toMatchObject({ phone: null, phoneAsk: null });
      expect((await me(accessToken).expect(200)).body.phoneAsk).toBeNull();
      expect(t.sent).toHaveLength(0);
      expect(await t.prisma.user.findUniqueOrThrow({ where: { googleSub: 'g-ask-1' } })).toMatchObject({ phone: null, contactPhone: '+966551230986' });
    });

    it('does not ask a student who gave her number at sign-up', async () => {
      const { signupToken } = (await google(googleToken({ sub: 'g-ask-2' })).expect(200)).body as { signupToken: string };
      const { accessToken } = (await finish(signupToken, { phone: '+966551230985' }).expect(201)).body as { accessToken: string };
      expect((await me(accessToken).expect(200)).body.phoneAsk).toBeNull();
    });

    it('signs the same Google account in again to the same account, updating the picture but not the name', async () => {
      const first = await signUpWithGoogle('g-return-1');
      const again = await google(googleToken({ sub: 'g-return-1', name: 'Another Name', picture: 'https://lh3.googleusercontent.com/a/new' })).expect(200);

      const a = (await me(first.accessToken)).body as { id: string };
      const b = (await me(again.body.accessToken as string)).body as { id: string; avatarUrl: string; name: string };
      expect(b.id).toBe(a.id);
      expect(b.avatarUrl).toBe('https://lh3.googleusercontent.com/a/new');
      expect(b.name).toBe(NEW_STUDENT.fullName);
    });

    it('refuses a second account with an old sign-up token', async () => {
      const first = await google(googleToken({ sub: 'g-twice-1' })).expect(200);
      const token = (first.body as { signupToken: string }).signupToken;
      await finish(token).expect(201);
      const res = await finish(token, { fullName: 'اسم آخر مختلف تماما', section: 'men' }).expect(409);
      expect(res.body.code).toBe('already_registered');
      const user = await t.prisma.user.findUniqueOrThrow({ where: { googleSub: 'g-twice-1' } });
      expect(user.section).toBe('WOMEN');
    });

    it('creates one account when the same sign-up token is used twice at once', async () => {
      const first = await google(googleToken({ sub: 'g-race-1' })).expect(200);
      const token = (first.body as { signupToken: string }).signupToken;
      await Promise.all([finish(token), finish(token)]);
      expect(await t.prisma.user.count({ where: { googleSub: 'g-race-1' } })).toBe(1);
    });

    it('leaves out an address Google has not verified', async () => {
      await signUpWithGoogle('g-unverified-1', { email: null });
      expect((await t.prisma.user.findUniqueOrThrow({ where: { googleSub: 'g-unverified-1' } })).contactEmail).toBeNull();
    });

    it('refuses a token Google did not sign, and a forged sign-up token', async () => {
      expect((await google('not-a-google-token-at-all').expect(401)).body.code).toBe('invalid_google_token');
      expect((await finish('eyJhbGciOiJub25lIn0.eyJzdWIiOiJnb29nbGU6eCJ9.').expect(401)).body.code).toBe('invalid_signup_token');
    });

    it('does not take an access token as a sign-up token', async () => {
      const session = await signUpWithGoogle('g-access-1');
      await finish(session.accessToken).expect(401);
    });

    it('still checks the registration data', async () => {
      const { body } = await google(googleToken()).expect(200);
      const token = (body as { signupToken: string }).signupToken;
      await finish(token, { fullName: 'Noura' }).expect(400);
      await finish(token, { pledgesAccepted: false }).expect(400);
    });

    it('turns a suspended account away', async () => {
      await signUpWithGoogle('g-suspended-1');
      await t.prisma.user.update({ where: { googleSub: 'g-suspended-1' }, data: { status: 'SUSPENDED' } });
      expect((await google(googleToken({ sub: 'g-suspended-1' })).expect(403)).body.code).toBe('account_unavailable');
    });
  });

  describe('Apple', () => {
    it('fills the form with the name the device sent, and keeps the link to Apple at sign-up', async () => {
      const first = await apple(appleToken({ sub: 'a-new-1' }), { fullName: 'Noura Mohammed Alotaibi', authorizationCode: 'code-first-1' }).expect(200);
      expect(first.body).toMatchObject({
        needsRegistration: true,
        profile: { name: 'Noura Mohammed Alotaibi', email: 'x7k2@privaterelay.appleid.com', picture: null },
      });
      // Nothing is traded before there is an account to keep it on.
      expect(t.apple.exchanged).not.toContainEqual(expect.objectContaining({ code: 'code-first-1' }));

      const done = await finish((first.body as { signupToken: string }).signupToken, { authorizationCode: 'code-first-1' }).expect(201);
      const user = await t.prisma.user.findUniqueOrThrow({ where: { appleSub: 'a-new-1' } });
      expect(user).toMatchObject({
        phone: null,
        contactEmail: 'x7k2@privaterelay.appleid.com',
        avatarUrl: null,
        appleRefreshToken: 'rt-code-first-1',
        appleClientId: 'com.qimam.quran',
      });
      expect((await me(done.body.accessToken as string).expect(200)).body).toMatchObject({
        phone: null,
        email: 'x7k2@privaterelay.appleid.com',
        // Asked, never required.
        phoneAsk: 'optional',
      });
    });

    it('signs the same Apple account in again, keeping a link it did not have yet', async () => {
      const first = await apple(appleToken({ sub: 'a-return-1' })).expect(200);
      await finish((first.body as { signupToken: string }).signupToken).expect(201);
      expect((await t.prisma.user.findUniqueOrThrow({ where: { appleSub: 'a-return-1' } })).appleRefreshToken).toBeNull();

      const again = await apple(appleToken({ sub: 'a-return-1' }), { authorizationCode: 'code-later-1' }).expect(200);
      expect(again.body).toHaveProperty('accessToken');
      expect((await t.prisma.user.findUniqueOrThrow({ where: { appleSub: 'a-return-1' } })).appleRefreshToken).toBe('rt-code-later-1');
    });

    it('keeps Google and Apple accounts apart, even with the same id', async () => {
      await signUpWithGoogle('same-sub-1');
      const res = await apple(appleToken({ sub: 'same-sub-1' })).expect(200);
      expect(res.body.needsRegistration).toBe(true);
    });

    it('revokes the link to Apple when the student deletes her account', async () => {
      const first = await apple(appleToken({ sub: 'a-delete-1' })).expect(200);
      const done = await finish((first.body as { signupToken: string }).signupToken, { authorizationCode: 'code-delete-1' }).expect(201);
      await t.http().delete('/v1/me').set('Authorization', `Bearer ${done.body.accessToken as string}`).expect(204);
      expect(t.apple.revoked).toContainEqual({ token: 'rt-code-delete-1', clientId: 'com.qimam.quran' });
    });

    it('refuses a token Apple did not sign', async () => {
      expect((await apple('not-an-apple-token-at-all').expect(401)).body.code).toBe('invalid_apple_token');
    });
  });

  describe('the keys, set by the administration', () => {
    let admin: Agent;
    const agent = (): Agent => request.agent(t.app.getHttpServer()).set('Origin', ORIGIN);
    const appleKey = () => generateKeyPairSync('ec', { namedCurve: 'P-256' }).privateKey.export({ type: 'pkcs8', format: 'pem' }).toString();
    const KEYS = {
      google: { enabled: true, webClientId: '1234-abc.apps.googleusercontent.com', iosClientId: '1234-ios.apps.googleusercontent.com' },
      apple: { enabled: true, bundleId: 'com.qimam.quran', servicesId: 'com.qimam.web', teamId: 'ABCDE12345', keyId: 'KEY1234567' },
    };

    beforeAll(async () => {
      const email = `${randomId().replace(/[^A-Za-z0-9]/g, 'x').toLowerCase()}@qimam.test`;
      await t.prisma.user.create({
        data: {
          email,
          fullName: 'مديرة الاختبار',
          role: 'ADMIN',
          staffCredential: { create: { passwordHash: await argon2.hash(PASSWORD, { type: argon2.argon2id }) } },
        },
      });
      admin = agent();
      await admin.post('/v1/staff/auth/login').send({ identifier: email, password: PASSWORD }).expect(200);
    });
    keepStaffSignedIn(() => [admin]);

    it('never sends the Apple key back, and keeps it when it is left out', async () => {
      const key = appleKey();
      await admin.put('/v1/admin/settings/sign-in').send({ ...KEYS, apple: { ...KEYS.apple, privateKey: key } }).expect(204);

      const { body } = await admin.get('/v1/admin/settings/sign-in').expect(200);
      expect(body.apple.privateKeySet).toBe(true);
      expect(JSON.stringify(body)).not.toContain('PRIVATE KEY');

      await admin.put('/v1/admin/settings/sign-in').send(KEYS).expect(204);
      const stored = await t.prisma.appSetting.findUniqueOrThrow({ where: { key: 'signIn' } });
      expect((stored.value as { apple: { privateKey: string } }).apple.privateKey).toBe(key.trim());

      // Not in the audit log either.
      const logs = await t.prisma.auditLog.findMany({ where: { targetId: 'signIn' } });
      expect(JSON.stringify(logs)).not.toContain('PRIVATE KEY');
    });

    it('removes the key when sent null, and refuses text that is not an Apple key', async () => {
      await admin.put('/v1/admin/settings/sign-in').send({ ...KEYS, apple: { ...KEYS.apple, privateKey: null } }).expect(204);
      expect((await admin.get('/v1/admin/settings/sign-in')).body.apple.privateKeySet).toBe(false);

      const res = await admin.put('/v1/admin/settings/sign-in').send({ ...KEYS, apple: { ...KEYS.apple, privateKey: 'not a key' } }).expect(400);
      expect(res.body.code).toBe('invalid_apple_key');
    });

    it('refuses Google turned on without its web client, and ids in the wrong shape', async () => {
      const res = await admin.put('/v1/admin/settings/sign-in').send({ ...KEYS, google: { ...KEYS.google, webClientId: null } }).expect(400);
      expect(res.body.code).toBe('google_keys_missing');
      await admin.put('/v1/admin/settings/sign-in').send({ ...KEYS, google: { ...KEYS.google, webClientId: 'abc' } }).expect(400);
    });

    it('shows the apps the public ids only, and hides a button that is off', async () => {
      await admin.put('/v1/admin/settings/sign-in').send({ ...KEYS, apple: { ...KEYS.apple, privateKey: appleKey() } }).expect(204);
      const on = (await t.http().get('/v1/app-config').expect(200)).body as { signIn: unknown };
      expect(on.signIn).toEqual({
        google: { webClientId: KEYS.google.webClientId, iosClientId: KEYS.google.iosClientId },
        apple: { servicesId: 'com.qimam.web' },
      });
      expect(JSON.stringify(on)).not.toContain('PRIVATE KEY');

      await admin.put('/v1/admin/settings/sign-in').send({ ...KEYS, google: { ...KEYS.google, enabled: false }, apple: { ...KEYS.apple, enabled: false } }).expect(204);
      const off = (await t.http().get('/v1/app-config').expect(200)).body as { signIn: unknown };
      expect(off.signIn).toEqual({ google: null, apple: null });
    });

    it('is closed to students', async () => {
      const session = await signUpWithGoogle('g-not-admin-1');
      await t.http().get('/v1/admin/settings/sign-in').set('Authorization', `Bearer ${session.accessToken}`).expect(401);
    });
  });
});
