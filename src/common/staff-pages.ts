import type { Role } from '../generated/prisma/enums.js';
import { isNewSupportKey, isSupportKey, supportTicketOf, teacherChatOf } from './support-keys.js';

/** A dashboard page a notice is about, under the role's own path. */
export type StaffPage = 'tasks' | 'attendance' | 'approvals' | 'certificates' | 'stage-exams' | 'support' | 'messages';

/** The dashboard page a staff notice opens, from its dedupe key. Null when it is about nothing in particular. */
export function staffPageOf(key: string | null | undefined): StaffPage | null {
  if (!key) return null;
  if (key.startsWith('task-done')) return 'tasks';
  if (key.startsWith('attendance')) return 'attendance';
  if (key.startsWith('gate-ready') || key.startsWith('request')) return 'approvals';
  if (key.startsWith('honor-certificate')) return 'certificates';
  if (key.startsWith('stage-exam')) return 'stage-exams';
  if (isSupportKey(key)) return 'support';
  if (teacherChatOf(key)) return 'messages';
  return null;
}

/** Each role's dashboard. Employees use the administration's. */
const BASE_PATH: Record<Exclude<Role, 'STUDENT'>, string> = {
  TEACHER: '/teacher',
  SUPERVISOR: '/supervisor',
  ADMIN: '/admin',
  EMPLOYEE: '/admin',
};

/** Where a click on a staff member's browser notice leads in the dashboard: the page it is about, or their home. */
export function staffUrlOf(role: Exclude<Role, 'STUDENT'>, key: string | null | undefined): string {
  const page = staffPageOf(key);
  if (!page) return BASE_PATH[role];
  const ticketId = page === 'support' ? supportTicketOf(key) : null;
  // A supervisor who answers support through her rank does it in the administration's dashboard.
  const basePath = isNewSupportKey(key) ? BASE_PATH.ADMIN : BASE_PATH[role];
  return `${basePath}/${page}${ticketId ? `?ticket=${encodeURIComponent(ticketId)}` : ''}`;
}
