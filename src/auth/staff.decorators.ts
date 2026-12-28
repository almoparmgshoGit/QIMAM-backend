import { createParamDecorator, type ExecutionContext, SetMetadata } from '@nestjs/common';
import type { Role } from '../generated/prisma/enums.js';
import type { AuthenticatedRequest } from './current-user.decorator.js';
import type { ANY_EMPLOYEE, Permission } from './permissions.js';

export type StaffRole = Exclude<Role, 'STUDENT'>;

export interface StaffActor {
  id: string;
  role: StaffRole;
  /** An employee's permissions, from their rank. Empty for every other role. */
  permissions: Permission[];
  /** Set when an admin is using this account from the dashboard. */
  impersonatorId?: string;
  /** For a teacher or supervisor with a rank: the role she chose for this session, or null while she has yet to choose. */
  actingRole?: ActingRole | null;
}

/** What a teacher or supervisor with an administration rank chooses between: her own role, or the administration. */
export const ACTING_ROLES = ['TEACHER', 'SUPERVISOR', 'EMPLOYEE'] as const;
export type ActingRole = (typeof ACTING_ROLES)[number];

export const ROLES_KEY = 'staffRoles';
export const PERMISSIONS_KEY = 'staffPermissions';
export const DASHBOARD_KEY = 'dashboardRoute';
export const BEFORE_ROLE_CHOICE_KEY = 'beforeRoleChoice';

/** Limits a route to these staff roles, signed in through the dashboard's cookies. */
export const Roles = (...roles: StaffRole[]) => SetMetadata(ROLES_KEY, roles);

/**
 * Also opens a route to an employee whose rank grants any one of these. A route without it is closed to
 * employees. On a method it replaces the controller's.
 */
export const Permissions = (...permissions: (Permission | typeof ANY_EMPLOYEE)[]) => SetMetadata(PERMISSIONS_KEY, permissions);

/** Open to a teacher or supervisor with a rank before she chooses the session's role. Every other staff route waits for it. */
export const BeforeRoleChoice = () => SetMetadata(BEFORE_ROLE_CHOICE_KEY, true);

/** Marks a controller as called from the dashboard, so changes must come from an allowed origin. */
export const Dashboard = () => SetMetadata(DASHBOARD_KEY, true);

/** Comes from the verified session, so a route can never act on an identity the client supplied. */
export const CurrentStaff = createParamDecorator(
  (_data: unknown, context: ExecutionContext) => context.switchToHttp().getRequest<AuthenticatedRequest>().staff,
);

/**
 * An administrator, or an employee whose rank has full access: they act exactly as an administrator everywhere,
 * ranks, employees and opening other accounts included.
 */
export const actsAsAdmin = (user: { role: Role; rank?: { fullAccess: boolean } | null }) =>
  user.role === 'ADMIN' || (user.role === 'EMPLOYEE' && user.rank?.fullAccess === true);

/** A teacher or supervisor who also holds an administration rank. */
export const holdsTwoRoles = (user: { role: Role; rank?: object | null }) =>
  (user.role === 'TEACHER' || user.role === 'SUPERVISOR') && Boolean(user.rank);

/**
 * The role an account works as in a session: its own, or for a teacher or supervisor with a rank the one she chose. Null while
 * she has yet to choose. A choice left from a rank since taken away counts for nothing.
 */
export const roleInSession = (user: { role: Role; rank?: object | null }, chosen: Role | null): Role | null => {
  if (!holdsTwoRoles(user)) return user.role;
  return chosen === user.role || chosen === 'EMPLOYEE' ? chosen : null;
};

/** Whether an account acts as an administrator in the session given. */
export const actsAsAdminIn = (user: { role: Role; rank?: { fullAccess: boolean } | null }, session: { actingRole: Role | null }) => {
  const role = roleInSession(user, session.actingRole);
  return role !== null && actsAsAdmin({ ...user, role });
};

/** Read with the account to tell whether it acts as an administrator. */
export const ADMIN_LEVEL_SELECT = { role: true, status: true, rank: { select: { fullAccess: true } } } as const;

/** Administrators and employees: the administration, which works program-wide. */
export const isAdministrationRole = (role: Role) => role === 'ADMIN' || role === 'EMPLOYEE';

/** The administration acting program-wide: an administrator, or an employee a route let through. */
export const isAdministration = (staff: Pick<StaffActor, 'role'>) => isAdministrationRole(staff.role);
