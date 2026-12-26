import type { NestExpressApplication } from '@nestjs/platform-express';
import { Test } from '@nestjs/testing';
import { ThrottlerGuard } from '@nestjs/throttler';
import request from 'supertest';
import { AppModule } from '../src/app.module.js';
import { configureApp } from '../src/configure-app.js';
import { PrismaService } from '../src/prisma/prisma.service.js';
import { OtpDelivery } from '../src/auth/otp-delivery.js';
import { GoogleIdentity, type GoogleProfile } from '../src/auth/google-identity.js';
import { AppleIdentity, type AppleProfile } from '../src/auth/apple-identity.js';
import { ApiError } from '../src/common/api-error.js';
import { LeakedPasswordChecker } from '../src/auth/password.service.js';
import { StaffMailer, type StaffMail } from '../src/auth/staff-mailer.js';

export const LEAKED_PASSWORD = 'correct-horse-battery-staple';

export interface TestApp {
  app: NestExpressApplication;
  prisma: PrismaService;
  sent: { phone: string; code: string }[];
  mails: StaffMail[];
  http: () => ReturnType<typeof request>;
  codeFor: (phone: string) => string;
  /** What the server asked of Apple, which the tests stand in for. */
  apple: { exchanged: { code: string; clientId: string }[]; revoked: { token: string; clientId: string }[] };
}

/** The real application with its real protections. Only code delivery is captured instead of printed. */
export async function createTestApp({ rateLimits = false } = {}): Promise<TestApp> {
  const sent: TestApp['sent'] = [];
  const mails: StaffMail[] = [];
  const apple: TestApp['apple'] = { exchanged: [], revoked: [] };
  let builder = Test.createTestingModule({ imports: [AppModule] })
    .overrideProvider(OtpDelivery)
    .useValue({
      providerIssuesCodes: false,
      deliver: (phone: string, code: string) => Promise.resolve(void sent.push({ phone, code })),
    })
    .overrideProvider(StaffMailer)
    .useValue({ send: (mail: StaffMail) => Promise.resolve(void mails.push(mail)) })
    // No call to the outside service during tests. One known password stands in for a breached one.
    .overrideProvider(LeakedPasswordChecker)
    .useValue({ isLeaked: (password: string) => Promise.resolve(password === LEAKED_PASSWORD) })
    // No call to Google either. A test token is "google-test:" and the profile it stands for, in JSON.
    .overrideProvider(GoogleIdentity)
    .useValue({
      verify: (idToken: string) => {
        if (!idToken.startsWith(GOOGLE_TOKEN_PREFIX)) return Promise.reject(new ApiError(401, 'invalid_google_token'));
        return Promise.resolve(JSON.parse(idToken.slice(GOOGLE_TOKEN_PREFIX.length)) as GoogleProfile);
      },
    })
    // Nor to Apple. A code is traded for "rt-" and the code.
    .overrideProvider(AppleIdentity)
    .useValue({
      verify: (idToken: string) => {
        if (!idToken.startsWith(APPLE_TOKEN_PREFIX)) return Promise.reject(new ApiError(401, 'invalid_apple_token'));
        return Promise.resolve(JSON.parse(idToken.slice(APPLE_TOKEN_PREFIX.length)) as AppleProfile);
      },
      exchangeCode: (code: string, clientId: string) => {
        apple.exchanged.push({ code, clientId });
        return Promise.resolve(`rt-${code}`);
      },
      revoke: (token: string, clientId: string) => Promise.resolve(void apple.revoked.push({ token, clientId })),
    });
  if (!rateLimits) {
    builder = builder.overrideProvider(ThrottlerGuard).useValue({ canActivate: () => true });
  }
  const moduleRef = await builder.compile();
  const app = moduleRef.createNestApplication<NestExpressApplication>({ bodyParser: false });
  configureApp(app);
  await app.init();
  // Most tests begin after acceptance. The admission tests turn this back on.
  await app.get(PrismaService).appSetting.upsert({ where: { key: 'admission' }, create: { key: 'admission', value: { required: false } }, update: { value: { required: false } } });

  return {
    app,
    prisma: app.get(PrismaService),
    sent,
    mails,
    apple,
    http: () => request(app.getHttpServer()),
    codeFor: (phone) => {
      const code = sent.filter((item) => item.phone === phone).at(-1)?.code;
      if (!code) throw new Error(`no code was sent to ${phone}`);
      return code;
    },
  };
}

const GOOGLE_TOKEN_PREFIX = 'google-test:';
let googleCounter = Math.floor(Math.random() * 9_000_000);

/** A token the test app accepts as a verified Google sign-in, for a new Google account unless a sub is given. */
export const googleToken = (profile: Partial<GoogleProfile> = {}): string =>
  GOOGLE_TOKEN_PREFIX +
  JSON.stringify({
    sub: `g-${googleCounter++}`,
    email: 'student@gmail.com',
    name: 'Noura Alotaibi',
    picture: 'https://lh3.googleusercontent.com/a/photo',
    ...profile,
  } satisfies GoogleProfile);

const APPLE_TOKEN_PREFIX = 'apple-test:';

/** A token the test app accepts as a verified Apple sign-in from the iPhone app, for a new Apple account unless a sub is given. */
export const appleToken = (profile: Partial<AppleProfile> = {}): string =>
  APPLE_TOKEN_PREFIX +
  JSON.stringify({
    sub: `a-${googleCounter++}`,
    email: 'x7k2@privaterelay.appleid.com',
    clientId: 'com.qimam.quran',
    ...profile,
  } satisfies AppleProfile);

let phoneCounter = Math.floor(Math.random() * 9_000_000);

/** A new valid Saudi number for each test, so no test meets another's limits. */
export const newPhone = (): string => `+96650${String(1_000_000 + (phoneCounter++ % 8_000_000))}`;

export const REGISTRATION = {
  fullName: 'نورة محمد العتيبي',
  country: 'السعودية',
  ageBand: '19',
  circleTime: 'isha',
  section: 'women',
  trackId: 'steady',
  trackStart: null,
  pledgesAccepted: true,
} as const;

/** A track's id by its code. A circle needs a track, and `register` puts a student on the REGISTRATION one. */
export async function trackIdOf(t: TestApp, code: string = REGISTRATION.trackId): Promise<string> {
  return (await t.prisma.trackTemplate.findUniqueOrThrow({ where: { code }, select: { id: true } })).id;
}

/**
 * A staff session lasts 15 minutes, and a long file against a remote database outlasts it.
 * Renews the agents a file keeps from its start, between tests, before that happens.
 */
export function keepStaffSignedIn(agents: () => ReturnType<typeof request.agent>[]): void {
  let renewedAt = Date.now();
  beforeEach(async () => {
    if (Date.now() - renewedAt < 10 * 60 * 1000) return;
    renewedAt = Date.now();
    for (const agent of agents()) await agent.post('/v1/staff/auth/refresh').expect(204);
  });
}

/**
 * Signs a student up. A woman is put on the REGISTRATION track, as an older copy of the app does. A man signs up
 * with no track: the REGISTRATION one recites online, which is for the women's section only.
 */
export async function register(t: TestApp, phone = newPhone(), section: 'women' | 'men' = 'women') {
  await t.http().post('/v1/auth/otp/request').send({ phone, purpose: 'register' }).expect(202);
  const { trackId: _trackId, trackStart: _trackStart, ...withoutTrack } = REGISTRATION;
  const registration = section === 'men' ? { ...withoutTrack, section } : { ...REGISTRATION, section };
  const { body } = await t
    .http()
    .post('/v1/auth/otp/verify')
    .send({ phone, code: t.codeFor(phone), registration })
    .expect(200);
  return { phone, ...(body as { accessToken: string; refreshToken: string; expiresIn: number }) };
}

/** Moves a number's challenges into the past, in place of waiting out the resend cooldown. */
export async function passCooldown(t: TestApp, phone: string): Promise<void> {
  await t.prisma.otpChallenge.updateMany({ where: { phone }, data: { createdAt: new Date(Date.now() - 2 * 60 * 1000) } });
}

/** Moves the student's finished wirds back a day, in place of waiting for tomorrow's wird to open. */
export async function nextWirdDay(t: TestApp, token: string): Promise<void> {
  const { body } = await t.http().get('/v1/me').set({ Authorization: `Bearer ${token}` });
  const plan = await t.prisma.studentPlan.findUniqueOrThrow({ where: { studentId: (body as { id: string }).id }, select: { id: true } });
  const logs = await t.prisma.wirdLog.findMany({ where: { planId: plan.id }, select: { unitIndex: true, doneOn: true } });
  for (const { unitIndex, doneOn } of logs) {
    await t.prisma.wirdLog.update({
      where: { planId_unitIndex: { planId: plan.id, unitIndex } },
      data: { doneOn: new Date(doneOn.getTime() - 86_400_000) },
    });
  }
}

/** Marks every step of the student's current unit done, as a student would before finishing their wird. */
export async function finishWirdSteps(t: TestApp, token: string): Promise<void> {
  const { body } = await t.http().get('/v1/me').set({ Authorization: `Bearer ${token}` });
  const plan = await t.prisma.studentPlan.findUnique({ where: { studentId: (body as { id: string }).id } });
  if (!plan) return;
  const key = { planId: plan.id, unitIndex: plan.completedUnits };
  // Listening counts its plays like repeating does, so its target is met by count, not by its step id.
  const done = { doneSteps: [1, 2, 3, 5, 6], repeatCount: 35, reviewCount: 5, listenCount: 100 };
  await t.prisma.wirdProgress.upsert({ where: { planId_unitIndex: key }, create: { ...key, ...done }, update: done });
}
