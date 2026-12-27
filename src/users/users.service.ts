import { Injectable } from '@nestjs/common';
import { ApiError } from '../common/api-error.js';
import { assertTrackFitsSection } from '../common/sections.js';
import { PrismaService } from '../prisma/prisma.service.js';
import { AppleIdentity } from '../auth/apple-identity.js';
import { PlanService } from '../program/plan.service.js';
import { SettingsService } from '../program/settings.service.js';
import {
  toLanguage,
  toProfile,
  toStabilizationStart,
  toTrackId,
} from './profile.mapper.js';
import type { UpdateProfileDto } from './users.schemas.js';

const PROFILE_SELECT = {
  id: true,
  fullName: true,
  phone: true,
  contactPhone: true,
  googleSub: true,
  appleSub: true,
  contactEmail: true,
  avatarUrl: true,
  country: true,
  region: true,
  city: true,
  ageBand: true,
  circleTime: true,
  section: true,
  trackTemplate: { select: { code: true } },
  trackStart: true,
  language: true,
  notificationPrefs: { select: { type: true, enabled: true } },
  memberships: { where: { leftAt: null }, select: { id: true } },
  admissionStatus: true,
  admissionNote: true,
  guideReadAt: true,
  timeZone: true,
  reminderMinutes: true,
} as const;

@Injectable()
export class UsersService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly plans: PlanService,
    private readonly apple: AppleIdentity,
    private readonly settings: SettingsService,
  ) {}

  async getProfile(userId: string) {
    const user = await this.prisma.user.findUnique({ where: { id: userId }, select: PROFILE_SELECT });
    if (!user) throw new ApiError(401, 'invalid_token');
    return toProfile(user);
  }

  async updateProfile(userId: string, changes: UpdateProfileDto) {
    let trackTemplateId: string | undefined;
    let choosesStart = false;
    if (changes.circleTime) {
      if (!(await this.settings.openCircleTimes()).some(({ id }) => id === changes.circleTime)) throw new ApiError(409, 'circle_time_closed');
      // Only where there is none yet: circles are assigned by it, so a later change is the administration's.
      const { count } = await this.prisma.user.updateMany({
        where: { id: userId, OR: [{ circleTime: null }, { circleTime: changes.circleTime }] },
        data: { circleTime: changes.circleTime },
      });
      if (count === 0) throw new ApiError(409, 'circle_time_set');
    }
    if (changes.track) {
      // An applicant chooses her track before the admission test, and the tester may change it on accepting her.
      // Until then she has no plan and no circle, so the checks below on them pass.
      const student = await this.prisma.user.findUnique({ where: { id: userId }, select: { admissionStatus: true, section: true, trackTemplateId: true } });
      if (!student) throw new ApiError(404, 'not_found');
      // Once work has begun the plan is built on its track, so moving is an administrator's decision.
      const plan = await this.prisma.studentPlan.findUnique({ where: { studentId: userId }, select: { completedUnits: true } });
      if (plan && plan.completedUnits > 0) throw new ApiError(409, 'plan_in_progress');
      const template = await this.prisma.trackTemplate.findUnique({
        where: { code: changes.track.trackId },
        select: { id: true, active: true, enrollmentOpen: true, kind: true, recitationMode: true, startChoice: true },
      });
      if (!template?.active || template.kind !== 'MEMORIZATION') throw new ApiError(409, 'track_closed');
      // A closed track takes no new student. One already on it may choose it again.
      if (!template.enrollmentOpen && template.id !== student.trackTemplateId) throw new ApiError(409, 'track_enrollment_closed');
      assertTrackFitsSection(template.recitationMode, student.section);
      // A student stays on her circle's track. Moving means moving circle first.
      const membership = await this.prisma.circleMembership.findFirst({
        where: { studentId: userId, leftAt: null },
        select: { circle: { select: { trackTemplateId: true } } },
      });
      if (membership?.circle.trackTemplateId && membership.circle.trackTemplateId !== template.id) {
        throw new ApiError(409, 'track_set_by_circle');
      }
      trackTemplateId = template.id;
      choosesStart = template.startChoice;
      if (plan) await this.prisma.studentPlan.delete({ where: { studentId: userId } });
    }

    await this.prisma.user.update({
      where: { id: userId },
      data: {
        ...(changes.track && {
          trackId: toTrackId(changes.track.trackId),
          trackTemplateId,
          // Only a track set to offer it has a starting point.
          trackStart: choosesStart ? toStabilizationStart(changes.track.trackStart ?? 'kahf') : null,
        }),
        ...(changes.contactPhone && { contactPhone: changes.contactPhone }),
        ...(changes.preferences?.language && { language: toLanguage(changes.preferences.language) }),
        ...(changes.preferences?.timeZone && { timeZone: changes.preferences.timeZone }),
        ...(changes.preferences?.reminderMinutes !== undefined && { reminderMinutes: changes.preferences.reminderMinutes }),
      },
    });
    if (changes.track) await this.plans.startPlan(userId);
    return this.getProfile(userId);
  }

  /** The student read the method guide to its end. Accepted students only: it opens her program. */
  async markGuideRead(userId: string) {
    const student = await this.prisma.user.findUnique({ where: { id: userId }, select: { admissionStatus: true, guideReadAt: true } });
    if (student?.admissionStatus !== 'ACCEPTED') throw new ApiError(409, 'admission_pending');
    if (!student.guideReadAt) await this.prisma.user.update({ where: { id: userId }, data: { guideReadAt: new Date() } });
    return this.getProfile(userId);
  }

  async deleteAccount(userId: string): Promise<void> {
    const user = await this.prisma.user.findUnique({
      where: { id: userId },
      select: { phone: true, appleRefreshToken: true, appleClientId: true },
    });
    if (!user) return;

    await this.prisma.$transaction(async (tx) => {
      // The audit row keeps the id only, so nothing identifying survives.
      await tx.auditLog.create({
        data: { actorId: userId, actorRole: 'STUDENT', action: 'user.delete_account', targetType: 'user', targetId: userId },
      });
      if (user.phone) await tx.otpChallenge.deleteMany({ where: { phone: user.phone } });
      // Tokens, consents, memberships and the rest of their data go with the row, through the foreign keys.
      await tx.user.delete({ where: { id: userId } });
    });
    // Apple asks that an app deleting an account also ends its link to the Apple ID.
    if (user.appleRefreshToken && user.appleClientId) await this.apple.revoke(user.appleRefreshToken, user.appleClientId);
  }
}
