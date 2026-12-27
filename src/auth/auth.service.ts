import { Injectable } from '@nestjs/common';
import { ApiError } from '../common/api-error.js';
import { assertTrackFitsSection } from '../common/sections.js';
import { Prisma } from '../generated/prisma/client.js';
import type { AccountStatus, ConsentType, NotificationType, Role } from '../generated/prisma/enums.js';
import { PrismaService } from '../prisma/prisma.service.js';
import { PlanService } from '../program/plan.service.js';
import { SettingsService, registrationStopped } from '../program/settings.service.js';
import { toSection, toStabilizationStart, toTrackId } from '../users/profile.mapper.js';
import { AppleIdentity } from './apple-identity.js';
import type {
  AppleSignInDto,
  CompleteRegistrationDto,
  GoogleSignInDto,
  RegistrationDto,
  RequestOtpDto,
  SocialRegistrationDto,
  VerifyOtpDto,
} from './auth.schemas.js';
import { GoogleIdentity } from './google-identity.js';
import { OtpService } from './otp.service.js';
import { type SocialIdentity, TokensService } from './tokens.service.js';

/** How a new student proves who she is: a verified number, or a Google or Apple account. */
type Identity = { phone: string } | { social: SocialIdentity; contactPhone: string | null };

const accountOf = (identity: SocialIdentity) =>
  identity.provider === 'google' ? { googleSub: identity.sub } : { appleSub: identity.sub };

const SIGN_IN_SELECT = { id: true, role: true, status: true } as const;

const CONSENTS: ConsentType[] = ['TERMS_AND_PRIVACY', 'PLAN_PLEDGE', 'SERIOUSNESS_PLEDGE'];

const DEFAULT_NOTIFICATIONS: { type: NotificationType; enabled: boolean }[] = [
  { type: 'DAILY_WIRD', enabled: true },
  { type: 'WEEKLY_REVIEW', enabled: true },
  { type: 'NEW_TASK', enabled: true },
  { type: 'EVALUATION', enabled: true },
  { type: 'BADGES', enabled: true },
  { type: 'GENERAL', enabled: true },
  { type: 'ENCOURAGEMENT', enabled: true },
];

@Injectable()
export class AuthService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly otp: OtpService,
    private readonly tokens: TokensService,
    private readonly settings: SettingsService,
    private readonly plans: PlanService,
    private readonly google: GoogleIdentity,
    private readonly apple: AppleIdentity,
  ) {}

  requestOtp({ phone, purpose }: RequestOtpDto): Promise<void> {
    return this.otp.request(phone, purpose === 'register' ? 'REGISTER' : 'LOGIN');
  }

  /** Only someone holding a correct code can learn here whether the number has an account. */
  async verifyOtp({ phone, code, registration }: VerifyOtpDto) {
    await this.otp.verify(phone, code);

    let user = await this.prisma.user.findUnique({ where: { phone }, select: { id: true, role: true, status: true } });

    // The code proves the number is theirs. An existing account signs in, and registration data never overwrites it.
    // While sign-up is stopped a number with no account goes no further, whichever screen it came from.
    if (!user) await this.assertRegistrationOpen();
    if (!user && registration) user = await this.createStudent({ phone }, registration);
    if (!user) return { registrationToken: await this.tokens.issueRegistrationToken(phone) };

    return this.signIn(user);
  }

  /** Creates the account for a number verified earlier, with no second code. */
  async completeRegistration({ registrationToken, ...registration }: CompleteRegistrationDto) {
    const phone = await this.tokens.verifyRegistrationToken(registrationToken);

    const existing = await this.prisma.user.count({ where: { phone } });
    if (existing > 0) throw new ApiError(409, 'already_registered');

    const user = await this.createStudent({ phone }, registration);
    if (!user) throw new ApiError(409, 'already_registered');
    return this.signIn(user);
  }

  /** Google has verified the account, so no code is sent. */
  async googleSignIn({ idToken }: GoogleSignInDto) {
    const google = await this.google.verify(idToken);
    const identity: SocialIdentity = { provider: 'google', sub: google.sub, email: google.email, picture: google.picture, clientId: null };
    return this.socialSignIn(identity, google.name);
  }

  /** Apple has verified the account, so no code is sent. */
  async appleSignIn({ idToken, authorizationCode, fullName }: AppleSignInDto) {
    const apple = await this.apple.verify(idToken);
    const identity: SocialIdentity = { provider: 'apple', sub: apple.sub, email: apple.email, picture: null, clientId: apple.clientId };
    return this.socialSignIn(identity, fullName || null, authorizationCode);
  }

  /** Creates the account of a Google or Apple account that had none. An existing one is never overwritten. */
  async completeSocialRegistration({ signupToken, authorizationCode, phone, ...registration }: SocialRegistrationDto) {
    const identity = await this.tokens.verifySignupToken(signupToken);
    const existing = await this.prisma.user.count({ where: accountOf(identity) });
    if (existing > 0) throw new ApiError(409, 'already_registered');

    const user = await this.createStudent({ social: identity, contactPhone: phone ?? null }, registration);
    if (!user) throw new ApiError(409, 'already_registered');
    if (authorizationCode) await this.keepAppleLink(user.id, identity, authorizationCode);
    return this.signIn(user);
  }

  /**
   * An account found by its Google or Apple id signs in. A new one gets back what the provider gave, to fill the form,
   * and a sign-up token to finish with.
   */
  private async socialSignIn(identity: SocialIdentity, name: string | null, authorizationCode?: string) {
    const user =
      (await this.prisma.user.findUnique({
        where: accountOf(identity),
        select: { ...SIGN_IN_SELECT, appleRefreshToken: true },
      })) ?? (await this.claimByEmail(identity));
    if (!user) {
      await this.assertRegistrationOpen();
      return {
        needsRegistration: true,
        profile: { name, email: identity.email, picture: identity.picture },
        signupToken: await this.tokens.issueSignupToken(identity),
      };
    }

    if (user.role === 'STUDENT' && user.status === 'ACTIVE') {
      // The picture follows the Google account. The name does not: the student or the administration may have corrected it.
      if (identity.picture) await this.prisma.user.update({ where: { id: user.id }, data: { avatarUrl: identity.picture } });
      // A link to Apple not kept at sign-up, such as when the key was entered later, is kept now.
      if (authorizationCode && !user.appleRefreshToken) await this.keepAppleLink(user.id, identity, authorizationCode);
    }
    return this.signIn(user);
  }

  /**
   * A student the administration added by email, signing in with Google or Apple for the first time: the verified
   * email finds her account, which keeps this Google or Apple account from then on. Only an account not yet linked to
   * one of that provider, so no one takes an account that already signs in another way.
   */
  private async claimByEmail(identity: SocialIdentity) {
    if (!identity.email) return null;
    const candidates = await this.prisma.user.findMany({
      where: {
        role: 'STUDENT',
        contactEmail: { equals: identity.email, mode: 'insensitive' },
        ...(identity.provider === 'google' ? { googleSub: null } : { appleSub: null }),
      },
      select: { id: true },
      take: 2,
    });
    // Two accounts on one email: neither is taken, and the administration sorts it out.
    if (candidates.length !== 1) return null;
    const claimed = await this.prisma.user.updateMany({
      where: { id: candidates[0].id, ...(identity.provider === 'google' ? { googleSub: null } : { appleSub: null }) },
      data: { ...accountOf(identity), ...(identity.picture && { avatarUrl: identity.picture }) },
    });
    if (claimed.count === 0) return null;
    await this.prisma.auditLog.create({
      data: { actorId: candidates[0].id, actorRole: 'STUDENT', action: 'auth.claim_by_email', targetType: 'user', targetId: candidates[0].id, metadata: { provider: identity.provider } },
    });
    return this.prisma.user.findUnique({ where: { id: candidates[0].id }, select: { ...SIGN_IN_SELECT, appleRefreshToken: true } });
  }

  /** Keeps what revoking the account's link to Apple needs. Best effort: sign-in never waits on it to succeed. */
  private async keepAppleLink(userId: string, identity: SocialIdentity, authorizationCode: string): Promise<void> {
    if (identity.provider !== 'apple' || !identity.clientId) return;
    const refreshToken = await this.apple.exchangeCode(authorizationCode, identity.clientId);
    if (refreshToken) {
      await this.prisma.user.update({
        where: { id: userId },
        data: { appleRefreshToken: refreshToken, appleClientId: identity.clientId },
      });
    }
  }

  private async signIn(user: { id: string; role: Role; status: AccountStatus }) {
    if (user.status !== 'ACTIVE' || user.role !== 'STUDENT') throw new ApiError(403, 'account_unavailable');

    const pair = await this.tokens.issuePair(user.id);
    await this.prisma.auditLog.create({
      data: { actorId: user.id, actorRole: 'STUDENT', action: 'auth.sign_in', targetType: 'user', targetId: user.id },
    });
    return pair;
  }

  /**
   * Refuses a new account while the administration has stopped sign-up and the admission test is required. The code
   * is one every copy of the app already words («this account is unavailable, contact the administration»), so the
   * builds in students' hands say something sensible; `reason` lets newer ones say exactly why.
   */
  private async assertRegistrationOpen(): Promise<void> {
    const [registration, admission] = await Promise.all([this.settings.get('registration'), this.settings.get('admission')]);
    if (registrationStopped(registration, admission)) {
      throw new ApiError(403, 'account_unavailable', { reason: 'registration_closed' });
    }
  }

  private async createStudent(identity: Identity, registration: RegistrationDto) {
    await this.assertRegistrationOpen();
    const { circleTime } = registration;
    const openTimes = await this.settings.openCircleTimes();
    // Every new student chooses one, unless the administration offers none. A copy of the app from before the question
    // leaves it out, and the first launch after installing is always such a copy: she signs up, and the waiting screen asks her.
    if (circleTime === null && openTimes.length > 0) throw new ApiError(409, 'circle_time_required');
    if (circleTime && !openTimes.some(({ id }) => id === circleTime)) throw new ApiError(409, 'circle_time_closed');
    const select = SIGN_IN_SELECT;
    const who =
      'phone' in identity
        ? { phone: identity.phone }
        : { ...accountOf(identity.social), contactEmail: identity.social.email, contactPhone: identity.contactPhone, avatarUrl: identity.social.picture };
    const section = toSection(registration.section);
    // A new student has no track until the admission test. An old copy of the app still sends one.
    let template: { id: string; startChoice: boolean } | null = null;
    if (registration.trackId) {
      // A stopped track takes no new students, whatever an old copy of the app sends.
      const found = await this.prisma.trackTemplate.findUnique({
        where: { code: registration.trackId },
        select: { id: true, active: true, enrollmentOpen: true, kind: true, recitationMode: true, startChoice: true },
      });
      if (!found?.active || !found.enrollmentOpen || found.kind !== 'MEMORIZATION') throw new ApiError(409, 'track_closed');
      assertTrackFitsSection(found.recitationMode, section);
      template = found;
    }
    // Acceptance is recorded against the wording in force now. The version rises when the wording changes.
    const [{ version }, admission, enrollment] = await Promise.all([
      this.settings.get('pledges'),
      this.settings.get('admission'),
      this.settings.get('enrollment'),
    ]);
    // Closed enrollment still makes the account, on the waitlist, so she hears the moment it opens.
    const admissionStatus = !enrollment.open ? 'WAITLISTED' : admission.required ? 'PENDING' : 'ACCEPTED';
    try {
      const user = await this.prisma.$transaction(async (tx) => {
        const created = await tx.user.create({
          data: {
            ...who,
            fullName: registration.fullName,
            country: registration.country,
            region: registration.region ?? null,
            city: registration.city ?? null,
            ageBand: registration.ageBand,
            circleTime: registration.circleTime ?? null,
            section,
            trackId: registration.trackId ? toTrackId(registration.trackId) : null,
            trackTemplateId: template?.id ?? null,
            trackStart: template?.startChoice ? toStabilizationStart(registration.trackStart ?? 'kahf') : null,
            admissionStatus,
            consents: { create: CONSENTS.map((type) => ({ type, version: String(version) })) },
            notificationPrefs: { create: DEFAULT_NOTIFICATIONS },
          },
          select,
        });
        await tx.auditLog.create({
          data: { actorId: created.id, actorRole: 'STUDENT', action: 'auth.register', targetType: 'user', targetId: created.id },
        });
        return created;
      });
      // With no test required the plan begins at sign-up. Otherwise it begins on acceptance.
      await this.plans.startPlan(user.id);
      return user;
    } catch (error) {
      // Two registrations for one number or one Google or Apple account at the same moment: the unique rule lets one through.
      if (error instanceof Prisma.PrismaClientKnownRequestError && error.code === 'P2002') {
        const where = 'phone' in identity ? { phone: identity.phone } : accountOf(identity.social);
        return this.prisma.user.findUnique({ where, select });
      }
      throw error;
    }
  }
}
