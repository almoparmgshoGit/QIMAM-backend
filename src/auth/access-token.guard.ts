import { type CanActivate, type ExecutionContext, Injectable } from '@nestjs/common';
import { Reflector } from '@nestjs/core';
import { ApiError } from '../common/api-error.js';
import { PrismaService } from '../prisma/prisma.service.js';
import type { AuthenticatedRequest } from './current-user.decorator.js';
import { IS_PUBLIC_KEY } from './public.decorator.js';
import { STAFF_ACCESS_COOKIE } from './staff-cookies.js';
import { ANY_EMPLOYEE, type Permission, PERMISSION_KEYS, PERMISSIONS } from './permissions.js';
import {
  type ActingRole,
  actsAsAdmin,
  actsAsAdminIn,
  ADMIN_LEVEL_SELECT,
  BEFORE_ROLE_CHOICE_KEY,
  holdsTwoRoles,
  PERMISSIONS_KEY,
  roleInSession,
  ROLES_KEY,
  type StaffRole,
} from './staff.decorators.js';
import { TokensService } from './tokens.service.js';

const BEARER = /^Bearer ([A-Za-z0-9_.-]+)$/;

type RoutePermission = Permission | typeof ANY_EMPLOYEE;

/** Drops any key no longer in the catalog, so a stale rank grants nothing it no longer names. */
const grantedPermissions = (stored: string[]) => stored.filter((key): key is Permission => Object.hasOwn(PERMISSIONS, key));

/** An employee passes a route that names one of their permissions, or that any employee may read. */
const employeeMayPass = (granted: Permission[], route: RoutePermission[]) =>
  route.some((permission) => (permission === ANY_EMPLOYEE ? granted.length > 0 : granted.includes(permission)));

@Injectable()
export class AccessTokenGuard implements CanActivate {
  constructor(
    private readonly reflector: Reflector,
    private readonly tokens: TokensService,
    private readonly prisma: PrismaService,
  ) {}

  async canActivate(context: ExecutionContext): Promise<boolean> {
    const targets = [context.getHandler(), context.getClass()];
    if (this.reflector.getAllAndOverride<boolean>(IS_PUBLIC_KEY, targets)) return true;

    const request = context.switchToHttp().getRequest<AuthenticatedRequest>();
    const roles = this.reflector.getAllAndOverride<StaffRole[] | undefined>(ROLES_KEY, targets);
    if (roles) {
      const permissions = this.reflector.getAllAndOverride<RoutePermission[] | undefined>(PERMISSIONS_KEY, targets) ?? [];
      const beforeChoice = this.reflector.getAllAndOverride<boolean | undefined>(BEFORE_ROLE_CHOICE_KEY, targets) ?? false;
      await this.authorizeStaff(request, roles, permissions, beforeChoice);
    } else {
      await this.authorizeStudent(request);
    }
    return true;
  }

  private async authorizeStudent(request: AuthenticatedRequest): Promise<void> {
    const token = BEARER.exec(request.headers.authorization ?? '')?.[1];
    if (!token) throw new ApiError(401, 'invalid_token');

    const userId = await this.tokens.verifyAccessToken(token);
    // Read on every request, so suspending or deleting an account takes effect at once.
    const user = await this.prisma.user.findUnique({ where: { id: userId }, select: { role: true, status: true } });
    if (user?.status !== 'ACTIVE' || user.role !== 'STUDENT') throw new ApiError(401, 'invalid_token');

    request.userId = userId;
  }

  private async authorizeStaff(
    request: AuthenticatedRequest,
    roles: StaffRole[],
    routePermissions: RoutePermission[],
    beforeChoice: boolean,
  ): Promise<void> {
    // Only an admin's window opened on another account sends a bearer header to the dashboard routes.
    const bearer = BEARER.exec(request.headers.authorization ?? '')?.[1];
    if (bearer) {
      await this.authorizeImpersonation(request, roles, bearer);
      return;
    }

    const token = (request.cookies as Record<string, string | undefined>)[STAFF_ACCESS_COOKIE];
    if (!token) throw new ApiError(401, 'invalid_token');

    // Also checks the session is live, so a reset, a role change or signing out ends it at once.
    const session = await this.tokens.verifyDashboardAccessToken(token);
    // The role comes from the database, so a change takes effect at once and no token can claim more.
    const user = await this.prisma.user.findUnique({
      where: { id: session.userId },
      select: {
        id: true,
        role: true,
        status: true,
        rank: { select: { permissions: true, fullAccess: true } },
      },
    });
    if (user?.status !== 'ACTIVE' || user.role === 'STUDENT') throw new ApiError(401, 'invalid_token');

    // A teacher or supervisor with a rank works as the one role she chose for this session, with nothing of the other's.
    const role = roleInSession(user, session.actingRole) as StaffRole | null;
    const choice = holdsTwoRoles(user) ? { actingRole: role as ActingRole | null } : {};
    if (role === null) {
      if (!beforeChoice) throw new ApiError(403, 'role_choice_required');
      request.staff = { id: user.id, role: user.role, permissions: [], ...choice };
      return;
    }

    // A rank with full access makes its employee an administrator for this request, so every route and check
    // treats them as one. Read on every request, so taking it away takes effect at once.
    if (role === 'EMPLOYEE' && actsAsAdmin({ ...user, role })) {
      if (!roles.includes('ADMIN')) throw new ApiError(403, 'forbidden');
      request.staff = { id: user.id, role: 'ADMIN', permissions: [...PERMISSION_KEYS], ...choice };
      return;
    }

    // Read with the user on every request, so a change to a rank takes effect at once.
    const granted = role === 'EMPLOYEE' ? grantedPermissions(user.rank?.permissions ?? []) : [];
    if (!roles.includes(role) && !(role === 'EMPLOYEE' && employeeMayPass(granted, routePermissions))) {
      throw new ApiError(403, 'forbidden');
    }

    request.staff = { id: user.id, role, permissions: granted, ...choice };
  }

  /**
   * The admin signed in themselves, so the account's own password is not asked for. Everything is read again on each
   * request: suspending either account, or the admin signing out, ends the window at once.
   */
  private async authorizeImpersonation(request: AuthenticatedRequest, roles: StaffRole[], token: string): Promise<void> {
    const claims = await this.tokens.verifyImpersonationToken(token);
    const [user, actor, session] = await Promise.all([
      this.prisma.user.findUnique({ where: { id: claims.userId }, select: { id: true, role: true, status: true } }),
      this.prisma.user.findUnique({ where: { id: claims.actorId }, select: ADMIN_LEVEL_SELECT }),
      this.tokens.liveSession(claims.familyId, claims.actorId),
    ]);
    if (actor?.status !== 'ACTIVE' || !session || !actsAsAdminIn(actor, session)) {
      throw new ApiError(401, 'invalid_token');
    }
    if (user?.status !== 'ACTIVE' || (user.role !== 'TEACHER' && user.role !== 'SUPERVISOR')) {
      throw new ApiError(401, 'invalid_token');
    }
    if (!roles.includes(user.role)) throw new ApiError(403, 'forbidden');

    request.staff = { id: user.id, role: user.role, permissions: [], impersonatorId: claims.actorId };
  }
}
