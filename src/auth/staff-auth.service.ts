import { createHash, randomBytes } from 'node:crypto';
import { Injectable, Logger } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { parsePhoneNumberFromString } from 'libphonenumber-js';
import { ApiError } from '../common/api-error.js';
import { forSection } from '../common/sections.js';
import { DEFAULT_PHONE_COUNTRY } from '../common/staff-api.js';
import { AuditService } from '../prisma/audit.service.js';
import { PrismaService } from '../prisma/prisma.service.js';
import { PasswordService } from './password.service.js';
import { PERMISSION_KEYS, PERMISSIONS } from './permissions.js';
import { StaffMailer } from './staff-mailer.js';
import type { ChangePasswordDto, SetPasswordDto, StaffLoginDto } from './staff-auth.schemas.js';
import { type ActingRole, actsAsAdminIn, ADMIN_LEVEL_SELECT, type StaffActor } from './staff.decorators.js';
import { IMPERSONATION_TICKET_SECONDS, IMPERSONATION_TOKEN_SECONDS, type TokenPair, TokensService } from './tokens.service.js';

const MAX_FAILURES = 5;
const BASE_LOCK_MS = 15 * 60 * 1000;
const MAX_LOCK_MS = 24 * 60 * 60 * 1000;
const SETUP_TOKEN_MS = 72 * 60 * 60 * 1000;
const RECOVERY_TOKEN_MS = 60 * 60 * 1000;
const SETUP_PURPOSE = 'SET_PASSWORD';

const hashToken = (token: string): string => createHash('sha256').update(token).digest('hex');

@Injectable()
export class StaffAuthService {
  private readonly logger = new Logger(StaffAuthService.name);

  constructor(
    private readonly config: ConfigService,
    private readonly mailer: StaffMailer,
    private readonly prisma: PrismaService,
    private readonly passwords: PasswordService,
    private readonly tokens: TokensService,
    private readonly auditLog: AuditService,
  ) {}

  /** A wrong email, wrong password, suspended account and locked account all answer the same. */
  async login({ identifier, password }: StaffLoginDto): Promise<TokenPair> {
    const invalid = new ApiError(401, 'invalid_credentials');
    const user = await this.prisma.user.findFirst({
      where: { ...this.identifierFilter(identifier), role: { not: 'STUDENT' } },
      include: { staffCredential: true },
    });
    const credential = user?.staffCredential;

    const passwordOk = await this.passwords.verify(credential?.passwordHash, password);
    if (!user || !credential?.passwordHash) throw invalid;
    if (credential.lockedUntil && credential.lockedUntil > new Date()) throw invalid;
    if (!passwordOk) {
      await this.recordFailure(user.id);
      throw invalid;
    }
    if (user.status !== 'ACTIVE') throw invalid;

    return this.completeSignIn(user.id);
  }

  /** Creates a single-use link token. Any earlier link for this person stops working. */
  async issueSetupToken(userId: string, lifetimeMs = SETUP_TOKEN_MS): Promise<{ setupToken: string; expiresAt: Date }> {
    const setupToken = randomBytes(32).toString('base64url');
    const expiresAt = new Date(Date.now() + lifetimeMs);
    await this.prisma.$transaction([
      this.prisma.staffSecurityToken.updateMany({
        where: { userId, purpose: SETUP_PURPOSE, consumedAt: null },
        data: { consumedAt: new Date() },
      }),
      this.prisma.staffSecurityToken.create({
        data: { userId, purpose: SETUP_PURPOSE, tokenHash: hashToken(setupToken), expiresAt },
      }),
    ]);
    return { setupToken, expiresAt };
  }

  /** For a password the administration sets for someone: the same policy as one they set themselves, returned hashed. */
  async hashNewPassword(password: string, personal: { email?: string | null; fullName: string }): Promise<string> {
    await this.passwords.assertAcceptable(password, personal);
    return this.passwords.hash(password);
  }

  /**
   * Answers the same whether or not the account exists, and doesn't wait for the mail, so neither the reply
   * nor its timing reveals who has an account.
   */
  requestPasswordRecovery(email: string): void {
    void this.sendRecoveryLink(email.toLowerCase()).catch((error: unknown) => {
      this.logger.error(`recovery mail failed: ${error instanceof Error ? error.message : 'unknown'}`);
    });
  }

  private async sendRecoveryLink(email: string): Promise<void> {
    const user = await this.prisma.user.findFirst({
      where: { email, role: { not: 'STUDENT' }, status: 'ACTIVE' },
      select: { id: true, fullName: true, email: true, section: true },
    });
    if (!user?.email) return;
    const say = (text: string) => forSection(text, user.section);

    const { setupToken } = await this.issueSetupToken(user.id, RECOVERY_TOKEN_MS);
    const origin = this.config.getOrThrow<string[]>('ADMIN_ORIGINS')[0];
    await this.audit(user.id, 'staff.password_recovery_requested');
    await this.mailer.send({
      to: user.email,
      subject: 'استعادة كلمة المرور - برنامج قمم',
      text: [
        `مرحبًا ${user.fullName}،`,
        say('لتعيين كلمة مرور جديدة {{افتح|افتحي}} الرابط التالي خلال ساعة:'),
        `${origin}/set-password?token=${encodeURIComponent(setupToken)}`,
        say('إن لم {{تطلب|تطلبي}} ذلك {{فتجاهل|فتجاهلي}} هذه الرسالة، وستبقى كلمة مرورك كما هي.'),
      ].join('\n\n'),
    });
  }

  async setPassword({ token, password }: SetPasswordDto): Promise<void> {
    const invalid = new ApiError(400, 'invalid_setup_token');
    const record = await this.prisma.staffSecurityToken.findUnique({
      where: { tokenHash: hashToken(token) },
      include: { user: { select: { id: true, email: true, fullName: true } } },
    });
    if (!record || record.consumedAt || record.expiresAt <= new Date() || record.purpose !== SETUP_PURPOSE) throw invalid;

    // Checked before the token is spent, so a rejected password doesn't burn the link.
    await this.passwords.assertAcceptable(password, record.user);
    const passwordHash = await this.passwords.hash(password);

    const consumed = await this.prisma.staffSecurityToken.updateMany({
      where: { id: record.id, consumedAt: null },
      data: { consumedAt: new Date() },
    });
    if (consumed.count !== 1) throw invalid;

    await this.prisma.staffCredential.update({
      where: { userId: record.userId },
      data: { passwordHash, passwordChangedAt: new Date(), failedAttempts: 0, lockedUntil: null },
    });
    await this.tokens.revokeAllForUser(record.userId);
    await this.audit(record.userId, 'staff.password_set');
  }

  /**
   * An admin opens a teacher's or supervisor's dashboard in a private window: this gives the one-time link to paste
   * there. The account's password is not needed, since the admin signed in with their own. It is tied to the
   * admin's session and recorded.
   */
  async impersonate(admin: StaffActor, targetId: string, refreshToken: string | undefined) {
    const session = refreshToken ? await this.tokens.liveFamilyOf(refreshToken) : null;
    if (session?.userId !== admin.id) throw new ApiError(401, 'invalid_token');

    const target = await this.prisma.user.findUnique({ where: { id: targetId }, select: { role: true, status: true } });
    if (target?.role !== 'TEACHER' && target?.role !== 'SUPERVISOR') throw new ApiError(404, 'not_found');
    if (target.status !== 'ACTIVE') throw new ApiError(409, 'account_suspended');

    const ticket = await this.tokens.issueImpersonationTicket({ userId: targetId, actorId: admin.id, familyId: session.familyId });
    await this.auditLog.record(admin, 'staff.impersonate', { type: 'user', id: targetId }, { role: target.role });
    return { ticket, expiresAt: new Date(Date.now() + IMPERSONATION_TICKET_SECONDS * 1000).toISOString() };
  }

  /** Run in the private window: spends the link and starts the session, checking both accounts again. */
  async redeemImpersonation(ticket: string) {
    const claims = await this.tokens.redeemImpersonationTicket(ticket);
    const [target, admin, session] = await Promise.all([
      this.prisma.user.findUnique({ where: { id: claims.userId }, select: { role: true, status: true } }),
      this.prisma.user.findUnique({ where: { id: claims.actorId }, select: ADMIN_LEVEL_SELECT }),
      this.tokens.liveSession(claims.familyId, claims.actorId),
    ]);
    const targetFits = target?.status === 'ACTIVE' && (target.role === 'TEACHER' || target.role === 'SUPERVISOR');
    if (!targetFits || admin?.status !== 'ACTIVE' || !session || !actsAsAdminIn(admin, session)) throw new ApiError(401, 'invalid_ticket');

    const token = await this.tokens.issueImpersonationToken(claims);
    return { token, expiresAt: new Date(Date.now() + IMPERSONATION_TOKEN_SECONDS * 1000).toISOString() };
  }

  /** The admin behind an impersonated session, shown in that window so it is never mistaken for the account's own. */
  async impersonator(adminId: string) {
    const admin = await this.prisma.user.findUnique({ where: { id: adminId }, select: { id: true, fullName: true } });
    return admin ? { id: admin.id, name: admin.fullName } : null;
  }

  /** Only a teacher or supervisor with a rank has a choice, between her own role and the administration. Her session then works as that role alone. */
  async chooseRole(staff: StaffActor, role: ActingRole, refreshToken: string | undefined): Promise<void> {
    // Undefined for an account with one role, and in a window an admin opened on hers, which is always her own role's.
    if (staff.actingRole === undefined) throw new ApiError(403, 'forbidden');
    if (role !== 'EMPLOYEE') {
      const account = await this.prisma.user.findUniqueOrThrow({ where: { id: staff.id }, select: { role: true } });
      if (account.role !== role) throw new ApiError(403, 'forbidden');
    }
    const session = refreshToken ? await this.tokens.liveFamilyOf(refreshToken) : null;
    if (session?.userId !== staff.id) throw new ApiError(401, 'invalid_token');
    await this.tokens.setActingRole(session.familyId, staff.id, role);
    await this.auditLog.record({ ...staff, role }, 'staff.role_chosen', { type: 'user', id: staff.id });
  }

  async changePassword({ id: userId, actingRole }: StaffActor, { currentPassword, newPassword }: ChangePasswordDto): Promise<TokenPair> {
    const user = await this.prisma.user.findUniqueOrThrow({ where: { id: userId }, include: { staffCredential: true } });
    const credential = user.staffCredential;
    if (!(await this.passwords.verify(credential?.passwordHash, currentPassword)) || !credential?.passwordHash) {
      await this.recordFailure(userId);
      throw new ApiError(400, 'invalid_current_password');
    }
    await this.passwords.assertAcceptable(newPassword, user);

    await this.prisma.staffCredential.update({
      where: { userId },
      data: { passwordHash: await this.passwords.hash(newPassword), passwordChangedAt: new Date() },
    });
    // Every other device signs out. This one gets a new session.
    await this.tokens.revokeAllForUser(userId);
    await this.audit(userId, 'staff.password_changed');
    return this.tokens.issuePair(userId, 'DASHBOARD', actingRole ?? null);
  }

  async profile({ id: userId, actingRole }: StaffActor) {
    const user = await this.prisma.user.findUniqueOrThrow({
      where: { id: userId },
      select: {
        id: true,
        fullName: true,
        email: true,
        role: true,
        section: true,
        supervisor: { select: { id: true, fullName: true } },
        taughtCircles: { where: { archivedAt: null }, select: { id: true, name: true } },
        correctionTracks: { select: { trackTemplate: { select: { id: true, name: true } } } },
        rank: { select: { id: true, name: true, permissions: true, fullAccess: true } },
      },
    });
    // The rank opens nothing while she works in her own role.
    const rank = user.role === 'EMPLOYEE' || actingRole === 'EMPLOYEE' ? user.rank : null;
    return {
      id: user.id,
      name: user.fullName,
      email: user.email,
      // For a teacher or supervisor with a rank, the role she chose for this session.
      role: actingRole ?? user.role,
      /** Only for a teacher or supervisor with a rank. `chosen` is null until she picks a role, and nothing else opens before. */
      roleChoice: actingRole !== undefined && user.rank ? { own: user.role, chosen: actingRole, rankName: user.rank.name } : null,
      section: user.section,
      // A teacher's supervisor. Null for everyone else.
      supervisor: user.supervisor && { id: user.supervisor.id, name: user.supervisor.fullName },
      circles: user.taughtCircles,
      // A correction teacher's tracks, which open غرفة تصحيح التلاوة to her. Empty for everyone else.
      correctionTracks: user.correctionTracks.map(({ trackTemplate }) => trackTemplate),
      // The dashboard shows an employee only the sections their rank opens. The API checks each request itself.
      rank: rank
        ? {
            id: rank.id,
            name: rank.name,
            fullAccess: rank.fullAccess,
            permissions: rank.fullAccess ? [...PERMISSION_KEYS] : rank.permissions.filter((key) => Object.hasOwn(PERMISSIONS, key)),
          }
        : null,
    };
  }

  private identifierFilter(identifier: string) {
    if (identifier.includes('@')) return { email: identifier.toLowerCase() };
    // Signs in with 05XXXXXXXX as well as +9665XXXXXXXX, as the account was created with either.
    const phone = parsePhoneNumberFromString(identifier, DEFAULT_PHONE_COUNTRY);
    return { phone: phone?.isValid() ? phone.number : identifier };
  }

  private async completeSignIn(userId: string): Promise<TokenPair> {
    await this.prisma.staffCredential.update({ where: { userId }, data: { failedAttempts: 0, lockedUntil: null } });
    await this.audit(userId, 'staff.sign_in');
    return this.tokens.issuePair(userId, 'DASHBOARD');
  }

  /** Each lock lasts twice as long as the last, up to a day, until a successful sign-in. */
  private async recordFailure(userId: string): Promise<void> {
    const { failedAttempts } = await this.prisma.staffCredential.update({
      where: { userId },
      data: { failedAttempts: { increment: 1 } },
      select: { failedAttempts: true },
    });
    if (failedAttempts < MAX_FAILURES) return;

    const lockMs = Math.min(BASE_LOCK_MS * 2 ** (failedAttempts - MAX_FAILURES), MAX_LOCK_MS);
    await this.prisma.staffCredential.update({ where: { userId }, data: { lockedUntil: new Date(Date.now() + lockMs) } });
    await this.audit(userId, 'staff.locked');
  }

  private async audit(userId: string, action: string): Promise<void> {
    await this.prisma.auditLog.create({ data: { actorId: userId, action, targetType: 'user', targetId: userId } });
  }
}
