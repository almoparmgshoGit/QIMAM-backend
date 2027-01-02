import { placeChanges, TRACK_ORDER } from '../common/ordering.js';
import { Injectable } from '@nestjs/common';
import { parse as parseCsv } from 'csv-parse/sync';
import { createPrivateKey, randomBytes, randomInt } from 'node:crypto';
import { basename } from 'node:path';
import { z } from 'zod';
import type { StaffActor } from '../auth/staff.decorators.js';
import type { SignInUpdateDto, TrackEnrollmentDto } from './admin-curriculum.schemas.js';
import { ApiError } from '../common/api-error.js';
import { randomId } from '../common/ids.js';
import { ATTENDANCE_DAY, attendanceRate, pageArgs, riyadhDate, riyadhDayStart } from '../common/staff-api.js';
import { SURAHS, findSurah } from '../common/surahs.js';
import type { AttendanceStatus } from '../generated/prisma/enums.js';
import { AuditService } from '../prisma/audit.service.js';
import { PrismaService } from '../prisma/prisma.service.js';
import { type Audience, NotificationsService } from '../program/notifications.service.js';
import { formatDuration } from '../program/duration.js';
import { buildUnits, DAY_MS, DEFAULT_WIRD_STEPS } from '../program/plan-engine.js';
import { scopeLabel, surahOrderFor } from '../program/scope.js';
import { PlanService } from '../program/plan.service.js';
import { type SettingKey, SettingsService, type SettingValue } from '../program/settings.service.js';
import { assertPdf, MAX_TRACK_FILES, TRACK_FILES_SELECT, trackFilesOut, trackPlanUrl } from '../program/track-plan-file.js';
import { filePaths, StorageService } from '../storage/storage.service.js';
import { landingImageUrl, MAX_LANDING_IMAGE_BYTES, newLandingImage } from '../program/landing-image.js';
import { announcementStatus } from '../supervisor/supervisor-program.service.js';
import { restDayTasksOf } from '../program/rest-tasks.js';
import { trackPageOf } from '../program/track-page.js';
import { teacherOfClass, type WeeklyClass, weeklyClassesOf } from '../program/weekly-classes.js';
import { Prisma } from '../generated/prisma/client.js';
import {
  dailyAmountIsValid,
  reviewRulesAreValid,
  type CreateBroadcastDto,
  type CreateTeacherIncentiveDto,
  type ListTeacherIncentivesDto,
  CreateExceptionDto,
  CreateTrackDto,
  InfoPageDto,
  ListBroadcastsDto,
  TadabburDto,
  UpdateTrackDto,
  UploadTranslationDto,
} from './admin-curriculum.schemas.js';

const notFound = () => new ApiError(404, 'not_found');

const CLASS_TEACHER_SELECT = { teacher: { select: { id: true, fullName: true, section: true } } } as const;

/** A new step gets an id no earlier step used, so a student's finished steps never attach to it. */
const withStepIds = (steps: NonNullable<UpdateTrackDto['wirdSteps']>) =>
  steps.map((step) => ({ ...step, id: step.id ?? randomInt(1_000, 2_000_000_000) }));

/** A new rest-day task gets an id no earlier task used, so what students ticked never attaches to it. */
const withTaskIds = (tasks: NonNullable<UpdateTrackDto['restDayTasks']>) =>
  tasks.map((task) => ({ ...task, id: task.id ?? randomInt(1_000, 2_000_000_000) }));

/** The months the report's growth chart shows, ending with the current one. */
const GROWTH_MONTHS = 6;

const TOTAL_AYAHS = SURAHS.reduce((sum, surah) => sum + surah.ayahCount, 0);
const VERSE_BATCH = 1000;
const MAX_VERSE_LENGTH = 4000;
const MAX_LANGUAGE_KEYS = 5000;
// Translations are shown as plain text, so markup in one means the file is wrong or hostile.
const MARKUP = /<[a-z/!][^>]*>/i;

const verseSchema = z.object({
  surah: z.coerce.number().int().min(1).max(114),
  ayah: z.coerce.number().int().min(1),
  text: z.string().trim().min(1).max(MAX_VERSE_LENGTH),
});
const languagePackSchema = z.record(z.string().max(200), z.string().max(2000));

@Injectable()
export class AdminCurriculumService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly audit: AuditService,
    private readonly settings: SettingsService,
    private readonly notifications: NotificationsService,
    private readonly plans: PlanService,
    private readonly storage: StorageService,
  ) {}

  // ---------- Tracks ----------

  async listTracks() {
    const [tracks, waitlists, enrollment] = await Promise.all([
      this.prisma.trackTemplate.findMany({ orderBy: TRACK_ORDER, include: { files: TRACK_FILES_SELECT, correctionTeachers: { select: CLASS_TEACHER_SELECT } } }),
      this.prisma.trackWaitlistEntry.groupBy({ by: ['trackTemplateId'], _count: true }),
      this.prisma.user.groupBy({
        by: ['trackTemplateId', 'section'],
        where: { role: 'STUDENT', status: 'ACTIVE', trackTemplateId: { not: null } },
        _count: true,
      }),
    ]);
    return tracks.map(({ surahOrder: _order, reviewPassScore, planStartsOn, files, correctionTeachers, ...track }) => {
      const teachers = correctionTeachers.map(({ teacher }) => teacher);
      const rows = enrollment.filter((row) => row.trackTemplateId === track.id);
      return {
        ...track,
        /** The day plans on the track begin, as YYYY-MM-DD. Null begins each on acceptance. */
        planStartsOn: planStartsOn?.toISOString().slice(0, 10) ?? null,
        wirdSteps: track.wirdSteps ?? DEFAULT_WIRD_STEPS,
        restDayTasks: restDayTasksOf(track.restDayTasks),
        /** A correction track's week. A class whose teacher no longer corrects the track is nobody's. */
        weeklyClasses: weeklyClassesOf(track.weeklyClasses).map((row) => ({ ...row, teacherId: teacherOfClass(row, teachers)?.id ?? null })),
        /** Who may be given one of its classes. */
        classTeachers: teachers.map(({ id, fullName, section }) => ({ id, name: fullName, section })),
        /** The words of its card and page: the saved ones, or the program's own. */
        page: trackPageOf(track),
        pageEdited: track.page !== null,
        reviewPassScore: reviewPassScore === null ? null : Number(reviewPassScore),
        scopeLabel: track.kind !== 'CORRECTION' ? scopeLabel(track.memorizationOrder, track.juzFrom, track.juzTo, track.selectedSurahs, track.startSurah) : null,
        reviewDays: [0, 1, 2, 3, 4, 5, 6].filter((day) => !track.wirdDays.includes(day)),
        planFileUrl: trackPlanUrl(track),
        /** PDFs beside the plan, such as a tafsir file, each with its title. */
        files: trackFilesOut(files),
        /** Students waiting for this track to open. */
        waitlisted: waitlists.find((row) => row.trackTemplateId === track.id)?._count ?? 0,
        enrollment: {
          total: rows.reduce((sum, row) => sum + row._count, 0),
          women: rows.find((row) => row.section === 'WOMEN')?._count ?? 0,
          men: rows.find((row) => row.section === 'MEN')?._count ?? 0,
        },
      };
    });
  }

  /**
   * Opens or closes tracks to new students: the ones named, or all. A closed track shows as closed, takes no one new,
   * and keeps a waitlist. Opening tells each student waiting for it, unless she is on it already, and clears its list.
   */
  async setTrackEnrollment(admin: StaffActor, { open, trackIds }: TrackEnrollmentDto): Promise<{ changed: number; notified: number }> {
    const where = { ...(trackIds ? { id: { in: trackIds } } : {}), enrollmentOpen: !open };
    const tracks = await this.prisma.trackTemplate.findMany({ where, select: { id: true, name: true } });
    if (tracks.length === 0) return { changed: 0, notified: 0 };
    const ids = tracks.map(({ id }) => id);
    await this.prisma.trackTemplate.updateMany({ where: { id: { in: ids } }, data: { enrollmentOpen: open } });
    await this.audit.record(admin, open ? 'track.enrollment_open' : 'track.enrollment_close', { type: 'track', id: ids.length === 1 ? ids[0] : 'several' }, { trackIds: ids });
    if (!open) return { changed: ids.length, notified: 0 };

    const entries = await this.prisma.trackWaitlistEntry.findMany({
      where: { trackTemplateId: { in: ids } },
      select: { studentId: true, trackTemplateId: true, student: { select: { trackTemplateId: true, status: true } } },
    });
    let notified = 0;
    for (const track of tracks) {
      const waiting = entries
        .filter((entry) => entry.trackTemplateId === track.id && entry.student.status === 'ACTIVE' && entry.student.trackTemplateId !== track.id)
        .map(({ studentId }) => studentId);
      notified += await this.notifications.send(waiting, {
        type: 'GENERAL',
        title: `فُتح التسجيل في «${track.name}»`,
        body: 'المسار الذي كنت{{|ِ}} تنتظر{{|ين}}ه أصبح متاحًا الآن. افتح{{|ي}} التطبيق لاختياره قبل اكتمال العدد.',
      });
    }
    await this.prisma.trackWaitlistEntry.deleteMany({ where: { trackTemplateId: { in: ids } } });
    return { changed: ids.length, notified };
  }

  async createTrack(admin: StaffActor, input: CreateTrackDto) {
    const dto = { ...input, duration: formatDuration(input.durationMonths) };
    if (dto.kind === 'REVIEW' && dto.reviewNextTrackId) await this.assertMainTrack(dto.reviewNextTrackId);
    const track = await this.prisma.trackTemplate.create({
      data:
        dto.kind !== 'CORRECTION'
          ? { ...dto, wirdSteps: dto.wirdSteps && withStepIds(dto.wirdSteps), restDayTasks: dto.restDayTasks && withTaskIds(dto.restDayTasks), code: randomId(), surahOrder: surahOrderFor(dto.memorizationOrder, dto.selectedSurahs, dto.startSurah), gateMode: 'ACTIVE' }
          : { ...dto, ...(await this.classFields(null, dto.weeklyClasses)), code: randomId(), surahOrder: [], wirdDays: [], gateMode: 'PAUSED' },
      select: { id: true },
    });
    await this.audit.record(admin, 'track.create', { type: 'track', id: track.id });
    return track;
  }

  /** The classes as saved, and how many there are a week. Each class's teacher must correct the track. */
  private async classFields(trackId: string | null, classes: WeeklyClass[] | undefined) {
    if (classes === undefined) return {};
    const teacherIds = [...new Set(classes.flatMap(({ teacherId }) => teacherId ?? []))];
    if (teacherIds.length > 0) {
      const found = trackId
        ? await this.prisma.teacherCorrectionTrack.count({ where: { trackTemplateId: trackId, teacherId: { in: teacherIds } } })
        : 0;
      if (found !== teacherIds.length) throw new ApiError(409, 'class_teacher_invalid');
    }
    return { weeklyClasses: classes, sessionsPerWeek: classes.length || null };
  }

  /** Every list of tracks, the students' included, follows this order. */
  async reorderTracks(admin: StaffActor, trackIds: string[]): Promise<void> {
    const tracks = await this.prisma.trackTemplate.findMany({ select: { id: true, position: true } });
    const changes = placeChanges(tracks, trackIds);
    if (changes.length === 0) return;
    await this.prisma.$transaction(changes.map(({ id, position }) => this.prisma.trackTemplate.update({ where: { id }, data: { position } })));
    await this.audit.record(admin, 'track.reorder', { type: 'track', id: trackIds[0] });
  }

  /** A review track moves students who pass to a main track, so it must point at an active memorization track. */
  private async assertMainTrack(trackId: string) {
    const found = await this.prisma.trackTemplate.count({ where: { id: trackId, kind: 'MEMORIZATION', active: true } });
    if (found === 0) throw new ApiError(409, 'next_track_invalid');
  }

  /** Plans read their rules from here, so a change reaches every student on the track at once. */
  async updateTrack(admin: StaffActor, id: string, dto: UpdateTrackDto) {
    const track = await this.prisma.trackTemplate.findUnique({
      where: { id },
      select: {
        kind: true,
        dailyUnit: true,
        dailyAyahs: true,
        selectedSurahs: true,
        reviewFailAction: true,
        reviewExtendDays: true,
        reviewMoveMode: true,
        reviewNextTrackId: true,
      },
    });
    if (!track) throw notFound();

    const reviewOnly =
      dto.reviewEndRule ?? dto.reviewFinalKinds ?? dto.reviewPassScore ?? dto.reviewFailAction ?? dto.reviewExtendDays ?? dto.reviewMoveMode ?? dto.reviewNextTrackId;
    if (track.kind !== 'REVIEW' && reviewOnly !== undefined) throw new ApiError(400, 'field_not_for_this_track');
    // The review's rules are checked as the track will be after the change. Leaving EXTEND drops its days.
    const review = {
      reviewFailAction: dto.reviewFailAction ?? track.reviewFailAction,
      reviewExtendDays:
        dto.reviewExtendDays !== undefined ? dto.reviewExtendDays : dto.reviewFailAction && dto.reviewFailAction !== 'EXTEND' ? null : track.reviewExtendDays,
      reviewMoveMode: dto.reviewMoveMode ?? track.reviewMoveMode,
      reviewNextTrackId: dto.reviewNextTrackId !== undefined ? dto.reviewNextTrackId : track.reviewNextTrackId,
    };
    if (track.kind === 'REVIEW') {
      if (!reviewRulesAreValid(review)) throw new ApiError(400, 'review_rules_invalid');
      if (dto.reviewNextTrackId) {
        if (dto.reviewNextTrackId === id) throw new ApiError(409, 'next_track_invalid');
        await this.assertMainTrack(dto.reviewNextTrackId);
      }
    }

    const memorizationOnly = dto.dailyUnit ?? dto.dailyAyahs ?? dto.dailySessions ?? dto.wirdDays ?? dto.consolidationDays ?? dto.consolidationEnd ?? dto.wirdSteps ?? dto.recitationMode ?? dto.repeatTarget ?? dto.reviewTarget ?? dto.listenTarget ?? dto.encouragements ?? dto.restDayTasks ?? dto.memorizationOrder ?? dto.startSurah ?? dto.startChoice ?? dto.reviewIntervals;
    const correctionOnly = dto.focus ?? dto.sessionsPerWeek ?? dto.weeklyClasses ?? dto.application;
    if (track.kind === 'CORRECTION' ? memorizationOnly !== undefined : correctionOnly !== undefined) {
      throw new ApiError(400, 'field_not_for_this_track');
    }
    // The daily amount is checked as the track will be after the change, since each part may change alone.
    const daily = {
      dailyUnit: dto.dailyUnit ?? track.dailyUnit,
      // Leaving AYAHS drops the number with it.
      dailyAyahs: dto.dailyAyahs !== undefined ? dto.dailyAyahs : dto.dailyUnit && dto.dailyUnit !== 'AYAHS' ? null : track.dailyAyahs,
      selectedSurahs: dto.selectedSurahs ?? track.selectedSurahs,
    };
    if (track.kind !== 'CORRECTION' && !dailyAmountIsValid(daily)) throw new ApiError(400, 'daily_ayahs_invalid');
    // Online recitation is for the women's section only, so a track can't take it while men are on it.
    if (dto.recitationMode === 'LIVE') {
      const men = await this.prisma.user.count({ where: { role: 'STUDENT', section: 'MEN', trackTemplateId: id } });
      if (men > 0) throw new ApiError(409, 'track_has_men');
    }

    const classFields = await this.classFields(id, dto.weeklyClasses);

    // A track's rules apply to everyone on it, including students who have already started.
    const from = track.dailyUnit && { dailyUnit: track.dailyUnit, dailyAyahs: track.dailyAyahs };
    const to = daily.dailyUnit && { dailyUnit: daily.dailyUnit, dailyAyahs: daily.dailyAyahs };
    const amountChanged = Boolean(from && to) && (from!.dailyUnit !== to!.dailyUnit || from!.dailyAyahs !== to!.dailyAyahs);
    await this.prisma.$transaction(
      async (tx) => {
        await tx.trackTemplate.update({
          where: { id },
          data: {
            ...dto,
            ...classFields,
            page: dto.page === null ? Prisma.DbNull : dto.page,
            ...(track.kind !== 'CORRECTION' ? { dailyAyahs: daily.dailyAyahs } : {}),
            ...(track.kind === 'REVIEW' ? { reviewExtendDays: review.reviewExtendDays } : {}),
            ...(dto.durationMonths === undefined ? {} : { duration: formatDuration(dto.durationMonths) }),
            // Plans copy the order and range when they start, so a change reaches only students who start after it.
            // The start goes with the scope: a scope sent without it begins at the order's own start.
            ...(dto.memorizationOrder === undefined
              ? {}
              : { startSurah: dto.startSurah ?? null, surahOrder: surahOrderFor(dto.memorizationOrder, dto.selectedSurahs, dto.startSurah ?? null) }),
            wirdSteps: dto.wirdSteps && withStepIds(dto.wirdSteps),
            restDayTasks: dto.restDayTasks && withTaskIds(dto.restDayTasks),
          },
        });
        if (amountChanged) await this.plans.changeDailyUnit(id, from!, to!, tx);
      },
      { timeout: 60_000 },
    );
    await this.audit.record(admin, 'track.update', { type: 'track', id }, { active: dto.active ?? null });
  }

  /** The track's plan as a PDF, replacing any earlier one. Visitors choosing a track and its students open it. */
  async setTrackPlanFile(admin: StaffActor, id: string, file: { buffer: Buffer } | undefined) {
    const data = assertPdf(file);
    const found = await this.prisma.trackTemplate.count({ where: { id } });
    if (found === 0) throw notFound();
    await this.storage.write(filePaths.trackPlan(id), data);
    const track = await this.prisma.trackTemplate.update({ where: { id }, data: { planFileAt: new Date() }, select: { id: true, planFileAt: true } });
    await this.audit.record(admin, 'track.plan_file', { type: 'track', id });
    return { planFileUrl: trackPlanUrl(track) };
  }

  async removeTrackPlanFile(admin: StaffActor, id: string): Promise<void> {
    const { count } = await this.prisma.trackTemplate.updateMany({ where: { id }, data: { planFileAt: null } });
    if (count !== 1) throw notFound();
    await this.storage.remove(filePaths.trackPlan(id));
    await this.audit.record(admin, 'track.plan_file_remove', { type: 'track', id });
  }

  /** Adds a PDF beside the track's plan, under its own title, such as a tafsir file. */
  async addTrackFile(admin: StaffActor, trackId: string, title: string, file: { buffer: Buffer } | undefined) {
    const data = assertPdf(file);
    const track = await this.prisma.trackTemplate.findUnique({ where: { id: trackId }, select: { _count: { select: { files: true } } } });
    if (!track) throw notFound();
    if (track._count.files >= MAX_TRACK_FILES) throw new ApiError(409, 'track_files_full');
    const created = await this.prisma.trackFile.create({ data: { trackTemplateId: trackId, title }, select: { id: true, title: true } });
    try {
      await this.storage.write(filePaths.trackFile(created.id), data);
    } catch (error) {
      await this.prisma.trackFile.delete({ where: { id: created.id } });
      throw error;
    }
    await this.audit.record(admin, 'track.file_add', { type: 'track', id: trackId }, { fileId: created.id, title });
    return trackFilesOut([created])[0];
  }

  async removeTrackFile(admin: StaffActor, trackId: string, fileId: string): Promise<void> {
    const { count } = await this.prisma.trackFile.deleteMany({ where: { id: fileId, trackTemplateId: trackId } });
    if (count !== 1) throw notFound();
    await this.storage.remove(filePaths.trackFile(fileId));
    await this.audit.record(admin, 'track.file_remove', { type: 'track', id: trackId }, { fileId });
  }

  /** Sets the day plans on the track begin, or clears it. Plans not yet worked on move with it. */
  async setTrackPlanStart(admin: StaffActor, id: string, startsOn: string | null): Promise<{ moved: number; begun: number }> {
    const track = await this.prisma.trackTemplate.findUnique({ where: { id }, select: { id: true } });
    if (!track) throw notFound();
    const result = await this.plans.setTrackStartDate(id, startsOn === null ? null : new Date(`${startsOn}T00:00:00Z`));
    await this.audit.record(admin, 'track.plan_start', { type: 'track', id }, { startsOn, ...result });
    return result;
  }

  // ---------- Gate rules ----------

  async gateRules() {
    const [conditions, tracks] = await Promise.all([
      this.settings.get('gate'),
      this.prisma.trackTemplate.findMany({
        where: { kind: { in: ['MEMORIZATION', 'REVIEW'] } },
        orderBy: TRACK_ORDER,
        select: { id: true, name: true, kind: true, gateMode: true, stageExamMode: true },
      }),
    ]);
    return { conditions, tracks, stageExam: await this.settings.get('stageExam') };
  }

  async setGateMode(admin: StaffActor, trackId: string, mode: 'ACTIVE' | 'RELAXED' | 'TEACHER' | 'PAUSED') {
    const { count } = await this.prisma.trackTemplate.updateMany({ where: { id: trackId, kind: { in: ['MEMORIZATION', 'REVIEW'] } }, data: { gateMode: mode } });
    if (count !== 1) throw notFound();
    await this.audit.record(admin, 'gate.set_mode', { type: 'track', id: trackId }, { mode });
  }

  /** Whether the track tests each seventh, and whether new memorization waits for the exam. */
  async setStageExamMode(admin: StaffActor, trackId: string, mode: 'OFF' | 'REQUIRED' | 'BLOCKING') {
    const { count } = await this.prisma.trackTemplate.updateMany({ where: { id: trackId, kind: { in: ['MEMORIZATION', 'REVIEW'] } }, data: { stageExamMode: mode } });
    if (count !== 1) throw notFound();
    await this.audit.record(admin, 'stage_exam.set_mode', { type: 'track', id: trackId }, { mode });
  }

  async listExceptions() {
    const rows = await this.prisma.gateException.findMany({
      orderBy: { createdAt: 'desc' },
      take: 200,
      select: {
        id: true,
        type: true,
        reason: true,
        expiresAt: true,
        student: { select: { id: true, fullName: true } },
        circle: { select: { id: true, name: true } },
      },
    });
    return rows.map(({ student, circle, ...row }) => ({
      ...row,
      student: student && { id: student.id, name: student.fullName },
      circle,
    }));
  }

  /**
   * For one student, or for every student in each chosen circle, those who join later included. Each circle gets its
   * own exception, so one can be removed later without touching the others.
   */
  async createException(admin: StaffActor, { circleId, circleIds, studentId, expiresAt, ...dto }: CreateExceptionDto) {
    const fields = { ...dto, expiresAt: expiresAt ? new Date(expiresAt) : null, createdById: admin.id };
    if (studentId) {
      if (!(await this.prisma.user.findFirst({ where: { id: studentId, role: 'STUDENT' }, select: { id: true } }))) throw notFound();
      const row = await this.prisma.gateException.create({ data: { ...fields, studentId }, select: { id: true } });
      await this.audit.record(admin, 'gate.add_exception', { type: 'student', id: studentId }, { type: dto.type });
      return { ...row, count: 1 };
    }

    const ids = [...new Set([...(circleIds ?? []), ...(circleId ? [circleId] : [])])];
    const found = await this.prisma.circle.count({ where: { id: { in: ids }, archivedAt: null } });
    if (found !== ids.length) throw notFound();
    const rows = await this.prisma.gateException.createManyAndReturn({
      data: ids.map((id) => ({ ...fields, circleId: id })),
      select: { id: true, circleId: true },
    });
    for (const row of rows) await this.audit.record(admin, 'gate.add_exception', { type: 'circle', id: row.circleId! }, { type: dto.type });
    return { id: rows[0].id, count: rows.length };
  }

  async removeException(admin: StaffActor, id: string): Promise<void> {
    const { count } = await this.prisma.gateException.deleteMany({ where: { id } });
    if (count !== 1) throw notFound();
    await this.audit.record(admin, 'gate.remove_exception', { type: 'exception', id });
  }

  // ---------- Tadabbur ----------

  async listTadabbur() {
    const rows = await this.prisma.surahTadabbur.findMany({ select: { surah: true, published: true, link: true, _count: { select: { tasks: true } } } });
    return SURAHS.map(({ number, name }) => {
      const row = rows.find((item) => item.surah === number);
      return { surah: number, name, status: !row ? 'empty' : row.published ? 'complete' : 'draft', tasks: row?._count.tasks ?? 0 };
    });
  }

  async getTadabbur(surah: number) {
    const content = await this.prisma.surahTadabbur.findUnique({
      where: { surah },
      include: { tasks: { orderBy: { position: 'asc' }, select: { id: true, title: true, note: true } } },
    });
    return { surah, name: findSurah(surah)?.name ?? null, content };
  }

  async saveTadabbur(admin: StaffActor, surah: number, { tasks, ...content }: TadabburDto) {
    // The lesson itself is scheduled per track now, so a published surah needs only its tasks.
    if (content.published && tasks.length === 0) throw new ApiError(400, 'incomplete_content');

    await this.prisma.$transaction(async (tx) => {
      await tx.surahTadabbur.upsert({ where: { surah }, create: { surah, ...content }, update: content });
      const keep = tasks.flatMap(({ id }) => (id ? [id] : []));
      // Only this surah's tasks can be touched, whatever ids arrive.
      await tx.tadabburTask.deleteMany({ where: { surah, id: { notIn: keep } } });
      for (const [position, task] of tasks.entries()) {
        if (task.id) {
          const { count } = await tx.tadabburTask.updateMany({
            where: { id: task.id, surah },
            data: { title: task.title, note: task.note, position },
          });
          if (count !== 1) throw notFound();
        } else {
          await tx.tadabburTask.create({ data: { surah, title: task.title, note: task.note, position } });
        }
      }
    });
    await this.audit.record(admin, 'tadabbur.save', { type: 'surah', id: String(surah) }, { published: content.published });
    return this.getTadabbur(surah);
  }

  // ---------- Quran content ----------

  async quranContent() {
    const translations = await this.prisma.translation.findMany({
      orderBy: { createdAt: 'desc' },
      select: { id: true, language: true, source: true, fileName: true, status: true, updatedAt: true },
    });
    return {
      facts: { surahs: SURAHS.length, pages: 604, juz: 30, halfPages: 1208, ayahs: TOTAL_AYAHS },
      translations,
    };
  }

  /** Nothing is saved unless the whole file is sound and covers every ayah exactly once. */
  async uploadTranslation(admin: StaffActor, dto: UploadTranslationDto, file: { originalname: string; buffer: Buffer } | undefined) {
    if (!file) throw new ApiError(400, 'file_required');
    const verses = this.parseTranslation(file);

    const translationId = randomId();
    await this.prisma.$transaction(
      async (tx) => {
        await tx.translation.create({
          data: { id: translationId, language: dto.language, source: dto.source, fileName: basename(file.originalname).slice(0, 200) },
        });
        for (let start = 0; start < verses.length; start += VERSE_BATCH) {
          await tx.translationVerse.createMany({
            data: verses.slice(start, start + VERSE_BATCH).map((verse) => ({ translationId, ...verse })),
          });
        }
      },
      { timeout: 120_000 },
    );
    await this.audit.record(admin, 'translation.upload', { type: 'translation', id: translationId }, { verses: verses.length });
    return { id: translationId, verses: verses.length, status: 'REVIEW' };
  }

  async previewTranslation(id: string, surah: number, ayah: number) {
    const verse = await this.prisma.translationVerse.findUnique({
      where: { translationId_surah_ayah: { translationId: id, surah, ayah } },
      select: { surah: true, ayah: true, text: true },
    });
    if (!verse) throw notFound();
    return { ...verse, surahName: findSurah(surah)?.name ?? null };
  }

  /** One approved translation per language: approving replaces the last, and a rejected file's text is removed. */
  async decideTranslation(admin: StaffActor, id: string, approve: boolean): Promise<void> {
    const translation = await this.prisma.translation.findFirst({ where: { id, status: 'REVIEW' }, select: { language: true } });
    if (!translation) throw notFound();

    await this.prisma.$transaction(async (tx) => {
      if (approve) {
        await tx.translation.updateMany({
          where: { language: translation.language, status: 'APPROVED' },
          data: { status: 'REJECTED' },
        });
        await tx.translation.update({ where: { id }, data: { status: 'APPROVED' } });
      } else {
        await tx.translation.update({ where: { id }, data: { status: 'REJECTED' } });
        await tx.translationVerse.deleteMany({ where: { translationId: id } });
      }
    });
    await this.audit.record(admin, approve ? 'translation.approve' : 'translation.reject', { type: 'translation', id });
  }

  private parseTranslation(file: { originalname: string; buffer: Buffer }) {
    const invalid = (reason: string) => new ApiError(400, reason);
    const name = file.originalname.toLowerCase();
    let rows: unknown;
    try {
      const text = file.buffer.toString('utf8').replace(/^﻿/, '');
      if (name.endsWith('.json')) rows = JSON.parse(text);
      else if (name.endsWith('.csv')) rows = parseCsv(text, { columns: true, skip_empty_lines: true, trim: true });
      else throw invalid('unsupported_file_type');
    } catch (error) {
      if (error instanceof ApiError) throw error;
      throw invalid('unreadable_file');
    }

    const parsed = z.array(verseSchema).safeParse(rows);
    if (!parsed.success) throw invalid('invalid_translation_rows');

    const seen = new Set<string>();
    for (const { surah, ayah, text } of parsed.data) {
      const key = `${surah}:${ayah}`;
      if (seen.has(key) || ayah > SURAHS[surah - 1].ayahCount) throw invalid('invalid_ayah_reference');
      if (MARKUP.test(text)) throw invalid('markup_not_allowed');
      seen.add(key);
    }
    if (seen.size !== TOTAL_AYAHS) throw invalid('incomplete_translation');
    return parsed.data;
  }

  // ---------- Settings ----------

  async settingsOverview() {
    const [features, permissions, pledges, admission, stageExam, contactMethods, supportGroups, pages, packs, enrollment, waitlisted, appUpdates] = await Promise.all([
      this.settings.get('features'),
      this.settings.get('permissions'),
      this.settings.get('pledges'),
      this.settings.get('admission'),
      this.settings.get('stageExam'),
      this.settings.contactMethods(),
      this.settings.get('supportGroups'),
      this.prisma.infoPage.findMany({ orderBy: { slug: 'asc' } }),
      this.prisma.languagePack.findMany({ select: { code: true, updatedAt: true } }),
      this.settings.get('enrollment'),
      this.prisma.user.count({ where: { role: 'STUDENT', status: 'ACTIVE', admissionStatus: 'WAITLISTED' } }),
      this.settings.get('appUpdates'),
    ]);
    const [landing, registration, attendance, liveSessions, circleTimes, programDay, admissionCall] = await Promise.all([
      this.settings.get('landing'),
      this.settings.get('registration'),
      this.settings.get('attendance'),
      this.settings.get('liveSessions'),
      this.settings.get('circleTimes'),
      this.settings.get('programDay'),
      this.settings.get('admissionCall'),
    ]);
    return {
      features,
      permissions,
      pledges,
      admission,
      admissionCall,
      stageExam,
      contactMethods,
      supportGroups,
      pages,
      languagePacks: packs,
      enrollment: { ...enrollment, waitlisted },
      registration,
      appUpdates,
      attendance,
      programDay,
      liveSessions,
      circleTimes: circleTimes.items,
      landing,
    };
  }

  /** A picture for the welcome page. It is used once the page that names it is saved. */
  async uploadLandingImage(admin: StaffActor, file: { buffer: Buffer } | undefined) {
    if (file && file.buffer.length > MAX_LANDING_IMAGE_BYTES) throw new ApiError(413, 'payload_too_large');
    const { id, data } = newLandingImage(file);
    await this.storage.write(filePaths.landingImage(id), data);
    await this.audit.record(admin, 'landing.image', { type: 'setting', id: 'landing' }, { imageId: id });
    return { id, url: landingImageUrl(id) };
  }

  /**
   * Opens or closes enrollment. Opening moves every waiting student into admission, as if she had signed up now: to
   * the recitation test when one is required, or straight into her plan, and tells her so.
   */
  async saveEnrollment(admin: StaffActor, value: SettingValue<'enrollment'>): Promise<{ released: number }> {
    await this.saveSetting(admin, 'enrollment', value);
    if (!value.open) return { released: 0 };

    const { required } = await this.settings.get('admission');
    const waiting = await this.prisma.user.findMany({
      where: { role: 'STUDENT', admissionStatus: 'WAITLISTED' },
      orderBy: { createdAt: 'asc' },
      select: { id: true },
    });
    if (waiting.length === 0) return { released: 0 };
    const ids = waiting.map(({ id }) => id);

    // Only those still waiting move: a second admin opening at the same moment releases no one twice.
    await this.prisma.user.updateMany({
      where: { id: { in: ids }, admissionStatus: 'WAITLISTED' },
      data: { admissionStatus: required ? 'PENDING' : 'ACCEPTED' },
    });
    if (!required) for (const id of ids) await this.plans.startPlan(id);

    await this.notifications.send(ids, {
      type: 'GENERAL',
      title: 'فُتح التسجيل في قمم',
      body: required
        ? 'انتهت فترة الانتظار، وانتقل حسابك إلى اختبار القبول. افتح{{|ي}} التطبيق لمتابعة الخطوة التالية.'
        : 'انتهت فترة الانتظار، وبدأت خطتك. افتح{{|ي}} التطبيق وابدأ{{|ي}} وردك.',
    });
    await this.audit.record(admin, 'enrollment.release', { type: 'setting', id: 'enrollment' }, { released: ids.length });
    return { released: ids.length };
  }

  async saveSetting<K extends SettingKey>(admin: StaffActor, key: K, value: SettingValue<K>): Promise<void> {
    await this.settings.set(key, value);
    await this.audit.record(admin, 'settings.update', { type: 'setting', id: key }, { ...(value as object) });
  }

  /** A time some student chose can't be deleted, or her account would lose it. It can be closed instead. */
  async saveCircleTimes(admin: StaffActor, value: SettingValue<'circleTimes'>): Promise<void> {
    const { items } = await this.settings.get('circleTimes');
    const removed = items.map(({ id }) => id).filter((id) => !value.items.some((item) => item.id === id));
    if (removed.length > 0 && (await this.prisma.user.count({ where: { circleTime: { in: removed } } })) > 0) {
      throw new ApiError(409, 'circle_time_in_use');
    }
    await this.saveSetting(admin, 'circleTimes', value);
  }

  /** The sign-in keys, with Apple's private key replaced by whether one is stored. */
  async signInSettings() {
    const { google, apple } = await this.settings.get('signIn');
    const { privateKey, ...rest } = apple;
    return { google, apple: { ...rest, privateKeySet: privateKey !== null } };
  }

  async saveSignIn(admin: StaffActor, dto: SignInUpdateDto): Promise<void> {
    const current = await this.settings.get('signIn');
    const privateKey = dto.apple.privateKey === undefined ? current.apple.privateKey : dto.apple.privateKey || null;
    if (privateKey && !isApplePrivateKey(privateKey)) throw new ApiError(400, 'invalid_apple_key');
    // Turned on without what it needs, the button would show and every sign-in fail.
    if (dto.google.enabled && !dto.google.webClientId) throw new ApiError(400, 'google_keys_missing');
    if (dto.apple.enabled && Boolean(dto.apple.teamId) !== Boolean(dto.apple.keyId)) throw new ApiError(400, 'apple_keys_incomplete');

    await this.settings.set('signIn', { google: dto.google, apple: { ...dto.apple, privateKey } });
    // The key itself never goes to the audit log.
    await this.audit.record(admin, 'settings.update', { type: 'setting', id: 'signIn' }, {
      google: dto.google,
      apple: { ...dto.apple, privateKey: privateKey ? 'stored' : null },
    });
  }

  /** New wording is a new version, so what each student agreed to stays on record. */
  async savePledges(admin: StaffActor, items: string[]): Promise<void> {
    const { version } = await this.settings.get('pledges');
    await this.saveSetting(admin, 'pledges', { version: version + 1, items });
  }

  async createInfoPage(admin: StaffActor, dto: InfoPageDto) {
    const { slug } = await this.prisma.infoPage.create({
      data: { ...dto, slug: `page-${randomBytes(8).toString('hex')}` },
      select: { slug: true },
    });
    await this.audit.record(admin, 'info_page.create', { type: 'info_page', id: slug });
    return { slug };
  }

  async saveInfoPage(admin: StaffActor, slug: string, dto: InfoPageDto) {
    const { count } = await this.prisma.infoPage.updateMany({ where: { slug }, data: dto });
    if (count !== 1) throw notFound();
    await this.audit.record(admin, 'info_page.update', { type: 'info_page', id: slug });
  }

  async uploadLanguagePack(admin: StaffActor, code: string, file: { originalname: string; buffer: Buffer } | undefined) {
    if (!file) throw new ApiError(400, 'file_required');
    if (!file.originalname.toLowerCase().endsWith('.json')) throw new ApiError(400, 'unsupported_file_type');

    let content: unknown;
    try {
      content = JSON.parse(file.buffer.toString('utf8').replace(/^﻿/, ''));
    } catch {
      throw new ApiError(400, 'unreadable_file');
    }
    const parsed = languagePackSchema.safeParse(content);
    if (!parsed.success || Object.keys(parsed.data).length > MAX_LANGUAGE_KEYS) throw new ApiError(400, 'invalid_language_file');
    if (Object.values(parsed.data).some((text) => MARKUP.test(text))) throw new ApiError(400, 'markup_not_allowed');

    await this.prisma.languagePack.upsert({ where: { code }, create: { code, content: parsed.data }, update: { content: parsed.data } });
    await this.audit.record(admin, 'language_pack.upload', { type: 'language', id: code }, { keys: Object.keys(parsed.data).length });
    return { keys: Object.keys(parsed.data).length };
  }

  // ---------- Motivation ----------

  async motivation() {
    const month = new Date().toISOString().slice(0, 7);
    // Badges and certificates have their own pages and routes now, in BadgesModule and CertificatesModule.
    const [messages, features, members] = await Promise.all([
      this.prisma.encouragementMessage.findMany({ orderBy: { createdAt: 'asc' }, select: { id: true, text: true } }),
      this.settings.get('features'),
      this.prisma.circleMembership.findMany({
        where: { leftAt: null, circle: { archivedAt: null } },
        select: { studentId: true, circle: { select: { id: true, name: true, honoredMonth: true, teacher: { select: { fullName: true } } } } },
      }),
    ]);

    const summaries = await this.plans.summaries(members.map(({ studentId }) => studentId));
    const circles = new Map<string, { id: string; name: string; teacher: string | null; honored: boolean; values: number[] }>();
    for (const { studentId, circle } of members) {
      const entry = circles.get(circle.id) ?? {
        id: circle.id,
        name: circle.name,
        teacher: circle.teacher?.fullName ?? null,
        honored: circle.honoredMonth === month,
        values: [],
      };
      const commitment = summaries.get(studentId)?.commitment;
      if (commitment !== null && commitment !== undefined) entry.values.push(commitment);
      circles.set(circle.id, entry);
    }

    return {
      messages,
      messagesEnabled: features.encouragementEnabled,
      topCircles: [...circles.values()]
        .filter(({ values }) => values.length > 0)
        .map(({ values, ...circle }) => ({
          ...circle,
          commitment: Math.round(values.reduce((sum, value) => sum + value, 0) / values.length),
        }))
        .sort((a, b) => b.commitment - a.commitment)
        .slice(0, 5),
    };
  }

  async addMessage(admin: StaffActor, text: string) {
    const { count } = await this.prisma.encouragementMessage.createMany({ data: [{ text }], skipDuplicates: true });
    if (count !== 1) throw new ApiError(409, 'message_exists');
    await this.audit.record(admin, 'encouragement.add', { type: 'setting', id: 'encouragement' });
  }

  async removeMessage(admin: StaffActor, id: string): Promise<void> {
    const { count } = await this.prisma.encouragementMessage.deleteMany({ where: { id } });
    if (count !== 1) throw notFound();
    await this.audit.record(admin, 'encouragement.remove', { type: 'setting', id: 'encouragement' });
  }

  // ---------- Teacher incentives ----------

  async listTeacherIncentives(query: ListTeacherIncentivesDto) {
    const [total, rows] = await Promise.all([
      this.prisma.teacherIncentive.count(),
      this.prisma.teacherIncentive.findMany({
        ...pageArgs(query),
        // Scheduled ones first, soonest first, then what was sent, newest first.
        orderBy: [{ sentAt: { sort: 'desc', nulls: 'first' } }, { sendAt: 'asc' }],
        select: {
          id: true,
          title: true,
          body: true,
          sendAt: true,
          sentAt: true,
          recipients: true,
          createdAt: true,
          teacher: { select: { id: true, fullName: true } },
        },
      }),
    ]);
    return {
      total,
      items: rows.map(({ teacher, ...row }) => ({
        ...row,
        teacher: teacher ? { id: teacher.id, name: teacher.fullName } : null,
        status: row.sentAt ? ('sent' as const) : ('scheduled' as const),
      })),
    };
  }

  async createTeacherIncentive(admin: StaffActor, dto: CreateTeacherIncentiveDto) {
    const now = new Date();
    const sendAt = dto.sendAt ? new Date(dto.sendAt) : now;
    // A minute of grace for a time picked "now" on a slow clock.
    if (sendAt.getTime() < now.getTime() - 60_000) throw new ApiError(400, 'scheduled_in_past');
    if (dto.teacherId) {
      const teacher = await this.prisma.user.findFirst({ where: { id: dto.teacherId, role: 'TEACHER' }, select: { status: true } });
      if (!teacher) throw notFound();
      if (teacher.status !== 'ACTIVE') throw new ApiError(409, 'account_suspended');
    }
    const row = await this.prisma.teacherIncentive.create({
      data: { title: dto.title, body: dto.body, teacherId: dto.teacherId ?? null, sendAt, authorId: admin.id },
      select: { id: true },
    });
    const recipients = sendAt <= now ? await this.notifications.sendTeacherIncentive(row.id) : null;
    await this.audit.record(admin, 'teacher_incentive.create', { type: 'teacher_incentive', id: row.id }, { scheduled: recipients === null });
    return { id: row.id, recipients };
  }

  /** Cancels one still waiting to go out. Sent ones stay as a record. */
  async cancelTeacherIncentive(admin: StaffActor, id: string): Promise<void> {
    const { count } = await this.prisma.teacherIncentive.deleteMany({ where: { id, sentAt: null } });
    if (count !== 1) throw notFound();
    await this.audit.record(admin, 'teacher_incentive.cancel', { type: 'teacher_incentive', id });
  }

  // ---------- Announcements and alerts ----------

  async listBroadcasts(query: ListBroadcastsDto) {
    const [total, items] = await Promise.all([
      this.prisma.announcement.count({ where: { kind: query.kind } }),
      this.prisma.announcement.findMany({
        where: { kind: query.kind },
        ...pageArgs(query),
        orderBy: { createdAt: 'desc' },
        select: {
          id: true,
          title: true,
          body: true,
          scope: true,
          startsAt: true,
          endsAt: true,
          recipients: true,
          public: true,
          createdAt: true,
          circle: { select: { id: true, name: true } },
          track: { select: { id: true, name: true } },
          supervisor: { select: { id: true, fullName: true } },
        },
      }),
    ]);
    return {
      total,
      items: items.map(({ circle, track, supervisor, ...item }) => ({
        ...item,
        audience: circle?.name ?? track?.name ?? supervisor?.fullName ?? null,
        status: announcementStatus(item),
      })),
    };
  }

  async createBroadcast(admin: StaffActor, dto: CreateBroadcastDto) {
    const audience = await this.resolveAudience(dto.audience);
    const data = {
      kind: dto.kind,
      scope: dto.audience.type,
      trackTemplateId: dto.audience.type === 'TRACK' ? dto.audience.trackId : null,
      circleId: dto.audience.type === 'CIRCLE' ? dto.audience.circleId : null,
      authorId: admin.id,
      title: dto.title,
      body: dto.body,
      startsAt: dto.startsAt ? new Date(dto.startsAt) : new Date(),
      endsAt: dto.endsAt ? new Date(dto.endsAt) : null,
      publishedAt: new Date(),
      public: dto.public ?? false,
    };
    const row = await this.prisma.announcement.create({ data, select: { id: true } });

    let recipients: number | null = null;
    if (dto.kind === 'ALERT') {
      recipients = await this.notifications.send(await this.notifications.resolve(audience), {
        type: 'GENERAL',
        title: dto.title,
        body: dto.body,
        dedupeKey: `alert:${row.id}`,
      });
      await this.prisma.announcement.update({ where: { id: row.id }, data: { recipients } });
    }
    await this.audit.record(admin, `${dto.kind.toLowerCase()}.create`, { type: 'announcement', id: row.id });
    return { id: row.id, recipients };
  }

  async endAnnouncement(admin: StaffActor, id: string): Promise<void> {
    const now = new Date();
    const { count } = await this.prisma.announcement.updateMany({
      where: { id, kind: 'ANNOUNCEMENT', OR: [{ endsAt: null }, { endsAt: { gt: now } }] },
      data: { endsAt: now },
    });
    if (count !== 1) throw notFound();
    await this.audit.record(admin, 'announcement.end', { type: 'announcement', id });
  }

  async deleteAnnouncement(admin: StaffActor, id: string): Promise<void> {
    const { count } = await this.prisma.announcement.deleteMany({ where: { id, kind: 'ANNOUNCEMENT' } });
    if (count !== 1) throw notFound();
    await this.audit.record(admin, 'announcement.delete', { type: 'announcement', id });
  }

  private async resolveAudience(audience: CreateBroadcastDto['audience']): Promise<Audience> {
    if (audience.type === 'ALL') return { type: 'ALL' };
    if (audience.type === 'TRACK') {
      const track = await this.prisma.trackTemplate.findUnique({ where: { id: audience.trackId }, select: { id: true } });
      if (!track) throw notFound();
      return { type: 'TRACK', trackTemplateId: track.id };
    }
    const circle = await this.prisma.circle.findFirst({ where: { id: audience.circleId, archivedAt: null }, select: { id: true } });
    if (!circle) throw notFound();
    return { type: 'CIRCLE', circleId: circle.id };
  }

  // ---------- Overview and reports ----------

  async overview() {
    const dayStart = riyadhDayStart();
    const thisMonth = new Date(Date.UTC(dayStart.getUTCFullYear(), dayStart.getUTCMonth(), 1));
    const lastMonth = new Date(Date.UTC(dayStart.getUTCFullYear(), dayStart.getUTCMonth() - 1, 1));
    const student = { role: 'STUDENT' as const };
    // The same students as the list's "awaiting assignment" filter and the supervisor's distribution board.
    const awaitingAssignmentWhere = { ...student, status: 'ACTIVE' as const, admissionStatus: 'ACCEPTED' as const, memberships: { none: { leftAt: null } } };
    // Registered and not yet decided: waiting for the admission test or its result.
    const awaitingAdmissionWhere = { ...student, status: 'ACTIVE' as const, admissionStatus: 'PENDING' as const };

    const [
      students,
      newThisMonth,
      newLastMonth,
      circles,
      teachers,
      byCountry,
      byTrack,
      tracks,
      plans,
      awaitingAssignmentByTrack,
      awaitingAdmissionByTrack,
    ] = await Promise.all([
      this.prisma.user.count({ where: student }),
      this.prisma.user.count({ where: { ...student, createdAt: { gte: thisMonth } } }),
      this.prisma.user.count({ where: { ...student, createdAt: { gte: lastMonth, lt: thisMonth } } }),
      this.prisma.circle.count({ where: { archivedAt: null } }),
      this.prisma.user.count({ where: { role: 'TEACHER', status: 'ACTIVE' } }),
      this.prisma.user.groupBy({ by: ['country'], where: student, _count: true, orderBy: { _count: { country: 'desc' } } }),
      this.prisma.user.groupBy({ by: ['trackTemplateId'], where: student, _count: true }),
      this.prisma.trackTemplate.findMany({ orderBy: TRACK_ORDER, select: { id: true, name: true, kind: true } }),
      this.prisma.studentPlan.findMany({ select: { studentId: true } }),
      this.prisma.user.groupBy({ by: ['trackTemplateId'], where: awaitingAssignmentWhere, _count: true }),
      this.prisma.user.groupBy({ by: ['trackTemplateId'], where: awaitingAdmissionWhere, _count: true }),
    ]);
    const countFor = (rows: { trackTemplateId: string | null; _count: number }[], trackId: string) =>
      rows.find((row) => row.trackTemplateId === trackId)?._count ?? 0;
    const total = (rows: { _count: number }[]) => rows.reduce((sum, row) => sum + row._count, 0);

    const summaries = await this.plans.summaries(plans.map(({ studentId }) => studentId));
    const commitments = [...summaries.values()].flatMap(({ commitment }) => (commitment === null ? [] : [commitment]));

    return {
      stats: {
        students,
        newRegistrations: newThisMonth,
        newRegistrationsChange: newThisMonth - newLastMonth,
        circles,
        teachers,
        awaitingAssignment: total(awaitingAssignmentByTrack),
        awaitingAdmission: total(awaitingAdmissionByTrack),
        commitment: commitments.length === 0 ? null : Math.round(commitments.reduce((sum, value) => sum + value, 0) / commitments.length),
      },
      byCountry: byCountry.map((row) => ({ country: row.country, students: row._count })),
      byTrack: tracks.map((track) => {
        const count = countFor(byTrack, track.id);
        return {
          id: track.id,
          name: track.name,
          kind: track.kind,
          students: count,
          awaitingAssignment: countFor(awaitingAssignmentByTrack, track.id),
          awaitingAdmission: countFor(awaitingAdmissionByTrack, track.id),
          share: students === 0 ? 0 : Math.round((count / students) * 100),
        };
      }),
    };
  }

  /**
   * Program totals over the chosen days: achievement by supervisor, each teacher's performance, attendance and recitation
   * by circle, and general activity. Everything is counted from recorded work. The growth chart always covers six months.
   */
  async programReport(days: number) {
    const since = new Date(Date.now() - days * DAY_MS);
    const sinceDay = riyadhDate(since);
    const dayStart = riyadhDayStart();
    const firstMonth = new Date(Date.UTC(dayStart.getUTCFullYear(), dayStart.getUTCMonth() - (GROWTH_MONTHS - 1), 1));
    const earliest = since < firstMonth ? since : firstMonth;

    const allCircles = await this.prisma.circle.findMany({
      where: { archivedAt: null },
      orderBy: { name: 'asc' },
      select: {
        id: true,
        name: true,
        teacher: { select: { id: true, fullName: true, supervisor: { select: { id: true, fullName: true } } } },
        memberships: { where: { leftAt: null }, select: { studentId: true } },
      },
    });
    // Each supervisor with her teachers' circles. Circles whose teacher has no supervisor are grouped on their own.
    const groups = new Map<string | null, { id: string | null; name: string | null; circles: typeof allCircles }>();
    for (const circle of allCircles) {
      const supervisor = circle.teacher?.supervisor ?? null;
      const key = supervisor?.id ?? null;
      const group = groups.get(key) ?? { id: key, name: supervisor?.fullName ?? null, circles: [] };
      group.circles.push(circle);
      groups.set(key, group);
    }
    const supervisorGroups = [...groups.values()].sort((a, b) =>
      a.name === null ? 1 : b.name === null ? -1 : a.name.localeCompare(b.name, 'ar'),
    );
    const period = { createdAt: { gte: since } };
    const [attendance, teacherAttendance, recitations, teacherRecitations, sessions, gates, passedGates, exams, plans, teachers, activity] =
      await Promise.all([
        this.prisma.evaluation.groupBy({ by: ['circleId', 'attendance'], where: { ...period, ...ATTENDANCE_DAY }, _count: true }),
        this.prisma.evaluation.groupBy({ by: ['teacherId', 'attendance'], where: { ...period, ...ATTENDANCE_DAY }, _count: true }),
        this.prisma.evaluation.groupBy({ by: ['circleId'], where: { ...period, score: { not: null } }, _count: true, _avg: { score: true } }),
        this.prisma.evaluation.groupBy({ by: ['teacherId'], where: { ...period, score: { not: null } }, _count: true, _avg: { score: true } }),
        this.prisma.liveSession.findMany({
          where: { status: 'COMPLETED', endedAt: { gte: since } },
          select: { circleId: true, teacherId: true, startedAt: true, endedAt: true },
        }),
        this.prisma.surahGate.groupBy({ by: ['status'], where: { OR: [{ decidedAt: { gte: since } }, { status: 'PENDING' }] }, _count: true }),
        this.prisma.surahGate.findMany({ where: { status: 'PASSED', decidedAt: { gte: earliest } }, select: { decidedAt: true } }),
        this.prisma.stageExam.groupBy({ by: ['passed'], where: period, _count: true }),
        this.prisma.studentPlan.findMany({
          where: { logs: { some: { doneOn: { gte: earliest } } } },
          select: {
            surahOrder: true,
            pageRange: true,
            template: { select: { dailyUnit: true, dailyAyahs: true } },
            logs: { where: { doneOn: { gte: earliest } }, select: { doneOn: true, unitIndex: true } },
          },
        }),
        this.prisma.user.findMany({
          where: { role: 'TEACHER', status: 'ACTIVE' },
          orderBy: { fullName: 'asc' },
          select: { id: true, fullName: true, supervisor: { select: { fullName: true } } },
        }),
        Promise.all([
          this.prisma.user.count({ where: { role: 'STUDENT', ...period } }),
          this.prisma.task.count({ where: period }),
          this.prisma.taskCompletion.count({ where: { completedAt: { gte: since } } }),
          this.prisma.tadabburReflection.count({ where: { updatedAt: { gte: since } } }),
          this.prisma.issuedCertificate.count({ where: { issuedAt: { gte: since } } }),
          this.prisma.studentPlan.count({ where: { completedAt: { gte: since } } }),
          this.prisma.announcement.count({ where: { publishedAt: { gte: since } } }),
        ]),
      ]);
    const memberIds = allCircles.flatMap((circle) => circle.memberships.map(({ studentId }) => studentId));
    const summaries = await this.plans.summaries(memberIds);

    const commitmentOf = (students: string[]) => {
      const values = students.flatMap((id) => {
        const commitment = summaries.get(id)?.commitment;
        return commitment === null || commitment === undefined ? [] : [commitment];
      });
      return values.length === 0 ? null : Math.round(values.reduce((sum, value) => sum + value, 0) / values.length);
    };
    const behindOf = (students: string[]) => students.filter((id) => summaries.get(id)?.status === 'late').length;
    const roundScore = (value: unknown) => (value === null || value === undefined ? null : Math.round(Number(value) * 10) / 10);
    // Tenths of an hour, from when each finished session started and ended.
    const hoursOf = (rows: typeof sessions) => {
      const ms = rows.reduce((sum, row) => sum + (row.startedAt && row.endedAt ? Math.max(0, row.endedAt.getTime() - row.startedAt.getTime()) : 0), 0);
      return Math.round(ms / 360_000) / 10;
    };
    const countsFor = (rows: { attendance: AttendanceStatus | null; _count: number }[], keep: (row: number) => boolean) => {
      const counts: Partial<Record<AttendanceStatus, number>> = {};
      rows.forEach((row, index) => {
        if (row.attendance && keep(index)) counts[row.attendance] = (counts[row.attendance] ?? 0) + row._count;
      });
      return counts;
    };
    const circleCounts = (ids: Set<string>) => countsFor(attendance, (index) => ids.has(attendance[index].circleId ?? ''));

    // Pages memorized, from the units students logged. A surah-by-surah unit is as long as its part of the plan.
    const months = new Map(
      Array.from({ length: GROWTH_MONTHS }, (_, index) => {
        const month = new Date(Date.UTC(firstMonth.getUTCFullYear(), firstMonth.getUTCMonth() + index, 1)).toISOString().slice(0, 7);
        return [month, { month, pages: 0, surahs: 0 }] as [string, { month: string; pages: number; surahs: number }];
      }),
    );
    let pagesMemorized = 0;
    let wirdUnits = 0;
    let activeStudents = 0;
    for (const plan of plans) {
      const dailyUnit = plan.template.dailyUnit;
      const units = dailyUnit ? buildUnits(dailyUnit, plan.surahOrder, plan.pageRange, plan.template.dailyAyahs) : [];
      let active = false;
      for (const log of plan.logs) {
        const pages = units[log.unitIndex]?.pages ?? 0;
        const bucket = months.get(log.doneOn.toISOString().slice(0, 7));
        if (bucket) bucket.pages += pages;
        if (log.doneOn >= sinceDay) {
          pagesMemorized += pages;
          wirdUnits += 1;
          active = true;
        }
      }
      if (active) activeStudents += 1;
    }
    for (const gate of passedGates) {
      const bucket = gate.decidedAt ? months.get(riyadhDate(gate.decidedAt).toISOString().slice(0, 7)) : undefined;
      if (bucket) bucket.surahs += 1;
    }

    const totalCounts = countsFor(attendance, () => true);
    const recited = recitations.reduce((sum, row) => sum + row._count, 0);
    const scoreSum = recitations.reduce((sum, row) => sum + Number(row._avg.score ?? 0) * row._count, 0);
    const passed = exams.find((row) => row.passed)?._count ?? 0;
    const failed = exams.find((row) => !row.passed)?._count ?? 0;
    const [newStudents, tasksAssigned, tasksCompleted, reflections, certificates, completedTracks, announcements] = activity;

    return {
      days,
      totals: {
        pagesMemorized: Math.round(pagesMemorized),
        attendanceRate: attendanceRate(totalCounts),
        sessionHours: hoursOf(sessions),
        sessionsHeld: sessions.length,
        recitations: recited,
        averageScore: recited === 0 ? null : Math.round((scoreSum / recited) * 10) / 10,
      },
      gates: {
        passed: gates.find((row) => row.status === 'PASSED')?._count ?? 0,
        skipped: gates.find((row) => row.status === 'SKIPPED')?._count ?? 0,
        pending: gates.find((row) => row.status === 'PENDING')?._count ?? 0,
      },
      stageExams: { tested: passed + failed, passed, passRate: passed + failed === 0 ? null : Math.round((passed / (passed + failed)) * 100) },
      months: [...months.values()].map((month) => ({ ...month, pages: Math.round(month.pages) })),
      // A null id and name: the circles whose teacher has no supervisor yet.
      supervisors: supervisorGroups.map((group) => {
        const students = group.circles.flatMap((circle) => circle.memberships.map(({ studentId }) => studentId));
        return {
          id: group.id,
          name: group.name,
          circles: group.circles.length,
          students: students.length,
          attendanceRate: attendanceRate(circleCounts(new Set(group.circles.map(({ id }) => id)))),
          commitment: commitmentOf(students),
          behind: behindOf(students),
        };
      }),
      teachers: teachers.map((teacher) => {
        const circles = allCircles.filter((circle) => circle.teacher?.id === teacher.id);
        const students = circles.flatMap((circle) => circle.memberships.map(({ studentId }) => studentId));
        const own = sessions.filter((row) => row.teacherId === teacher.id);
        const scored = teacherRecitations.find((row) => row.teacherId === teacher.id);
        return {
          id: teacher.id,
          name: teacher.fullName,
          supervisor: teacher.supervisor?.fullName ?? null,
          circles: circles.length,
          students: students.length,
          recitations: scored?._count ?? 0,
          averageScore: roundScore(scored?._avg.score),
          attendanceRate: attendanceRate(countsFor(teacherAttendance, (index) => teacherAttendance[index].teacherId === teacher.id)),
          sessionsHeld: own.length,
          sessionHours: hoursOf(own),
          commitment: commitmentOf(students),
        };
      }),
      attendance: {
        present: totalCounts.PRESENT ?? 0,
        late: totalCounts.LATE ?? 0,
        absent: totalCounts.ABSENT ?? 0,
        excused: totalCounts.EXCUSED ?? 0,
        rate: attendanceRate(totalCounts),
      },
      circles: allCircles.map((circle) => {
        const scored = recitations.find((row) => row.circleId === circle.id);
        return {
          id: circle.id,
          name: circle.name,
          supervisor: circle.teacher?.supervisor?.fullName ?? null,
          teacher: circle.teacher?.fullName ?? null,
          students: circle.memberships.length,
          attendanceRate: attendanceRate(circleCounts(new Set([circle.id]))),
          recitations: scored?._count ?? 0,
          averageScore: roundScore(scored?._avg.score),
          sessionsHeld: sessions.filter((row) => row.circleId === circle.id).length,
        };
      }),
      activity: { newStudents, activeStudents, wirdUnits, tasksAssigned, tasksCompleted, reflections, certificates, completedTracks, announcements },
    };
  }
}

/** An Apple .p8 key: an elliptic-curve private key in PEM form. */
function isApplePrivateKey(pem: string): boolean {
  try {
    return createPrivateKey(pem).asymmetricKeyType === 'ec';
  } catch {
    return false;
  }
}
