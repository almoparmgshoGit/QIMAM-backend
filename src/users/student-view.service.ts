import { TRACK_ORDER } from '../common/ordering.js';
import { Injectable } from '@nestjs/common';
import { BadgesService } from '../badges/badges.service.js';
import { ApiError } from '../common/api-error.js';
import { studentCircleRecitation, studentRecitation } from '../common/circle-recitation.js';
import { sessionStepState, takesVoiceSessions } from '../program/session-step.js';
import { programDate } from '../common/program-day.js';
import { ATTENDANCE_DAY } from '../common/staff-api.js';
import { seventhLabel, seventhOf } from '../common/sevenths.js';
import { findSurah } from '../common/surahs.js';
import { PrismaService } from '../prisma/prisma.service.js';
import {
  absenceLevel,
  buildJourney,
  buildUnits,
  buildWeek,
  computeStreak,
  isWirdDate,
  dailyUnitLabel,
  DAY_MS,
  firstOpenStep,
  isStepDone,
  nextSegmentReview,
  projectFinish,
  canSelfMark,
  effectiveRecitationMode,
  reviewRange,
  sessionName,
  sessionsOf,
  stepOptions,
  unitLabel,
  wirdConfigOf,
  wirdCountsOf,
  type ConsolidationHold,
  type PlanRules,
  type PlanUnit,
  type WirdConfig,
} from '../program/plan-engine.js';
import { scopeLabel } from '../program/scope.js';
import { currentPause } from '../program/plan-pause.js';
import { publicTrackPage } from '../program/track-page.js';
import { classCountLabel, type ClassTeacher, classTimes, teacherOfClass, type WeeklyClass, weeklyClassesOf } from '../program/weekly-classes.js';
import { restTasksOn } from '../program/rest-tasks.js';
import { NotificationsService } from '../program/notifications.service.js';
import { PlanService } from '../program/plan.service.js';
import { landingImageId, registrationStopped, SettingsService } from '../program/settings.service.js';
import { LANDING_IMAGE_TYPES, landingImageUrl } from '../program/landing-image.js';
import { TRACK_FILES_SELECT, trackFilesOut, trackPlanUrl } from '../program/track-plan-file.js';
import { weekPlanUrl, weekStartOf } from '../program/week-plan-image.js';
import { filePaths, StorageService } from '../storage/storage.service.js';

const timesLabel = (count: number) => (count === 1 ? 'مرة واحدة' : count === 2 ? 'مرتان' : count <= 10 ? `${count} مرات` : `${count} مرة`);

/** What a session step says it waits for, when its track wrote nothing of its own. */
const SESSION_SUBTITLES = {
  ATTENDED: 'تُحتسب بحضورك الجلسة الصوتية مع المعلمة',
  EVALUATED: 'تُحتسب حين تقيّم المعلمة تسميعك',
  MASTERED: 'تُحتسب حين تعتمد المعلمة إتقان النصاب',
} as const;

/** On a track that recites both ways: in the session, or by a recording when she missed it. */
const BOTH_SUBTITLES = {
  ATTENDED: 'تُحتسب بحضورك الجلسة الصوتية، أو بإرسال تسجيلك إن فاتتك',
  EVALUATED: 'تُحتسب حين تقيّم المعلمة تسميعك في الجلسة أو تسجيلك',
  MASTERED: 'تُحتسب حين تعتمد المعلمة إتقانك في الجلسة أو في تسجيلك',
} as const;

/** The same on a track that recites by recording, which has no session to attend. */
const RECORDING_SUBTITLES = {
  ATTENDED: 'سجّلي تسميعك وأرسليه، وتُحتسب بمجرد إرساله',
  EVALUATED: 'سجّلي تسميعك وأرسليه، وتُحتسب حين تقيّمه المعلمة',
  MASTERED: 'سجّلي تسميعك وأرسليه، وتُحتسب حين تعتمد المعلمة إتقانه',
} as const;

/** What a wird step says under its title: the track's own words, or what finishes it. */
function stepSubtitleOf(step: WirdConfig['steps'][number], config: WirdConfig): string {
  if (step.subtitle) return step.subtitle;
  if (step.kind === 'REVIEW') return timesLabel(config.reviewTarget);
  if (step.kind === 'LISTEN') return config.listenTarget > 1 ? timesLabel(config.listenTarget) : '';
  if (step.kind === 'SESSION') {
    const subtitles = config.recitationMode === 'RECORDING' ? RECORDING_SUBTITLES : config.recitationMode === 'BOTH' ? BOTH_SUBTITLES : SESSION_SUBTITLES;
    return subtitles[stepOptions(step).completion];
  }
  return step.kind === 'REPEAT' ? timesLabel(config.repeatTarget) : '';
}

const publicDailyTasks = (config: WirdConfig) =>
  config.steps.map((step) => ({ kind: step.kind, title: step.title, subtitle: stepSubtitleOf(step, config) }));

const DAY_NAMES = ['الأحد', 'الاثنين', 'الثلاثاء', 'الأربعاء', 'الخميس', 'الجمعة', 'السبت'];

/** The week days a track meets on: its wird days, or its classes'. */
const classDaysOf = (wirdDays: number[], classes: unknown): string | null => {
  const days = wirdDays.length > 0 ? wirdDays : [...new Set(weeklyClassesOf(classes).map(({ day }) => day))];
  return days.length > 0 ? formatDays(days) : null;
};

const iso = (date: Date) => date.toISOString().slice(0, 10);
const plusDays = (date: Date, days: number) => new Date(date.getTime() + days * DAY_MS);

/** Everything the app's own screens show. Each query is limited to the signed-in student. */
/**
 * When she would finish. A plan set to begin later is laid out from its first day, and the days left still count
 * from today, so they include the wait.
 */
function finishOf(
  units: PlanUnit[],
  rules: PlanRules,
  completed: number,
  today: Date,
  hold: ConsolidationHold | null,
  startOn: Date,
): { remainingDays: number; finishOn: Date } | null {
  if (startOn <= today) return projectFinish(units, rules, completed, today, hold);
  const finish = projectFinish(units, rules, completed, startOn, hold);
  return finish && { finishOn: finish.finishOn, remainingDays: Math.round((finish.finishOn.getTime() - today.getTime()) / DAY_MS) };
}

/** How long a teacher's task or evaluation stays on the student's home screen after it is sent. */
const HOME_NEWS_MS = 24 * 60 * 60 * 1000;

@Injectable()
export class StudentViewService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly plans: PlanService,
    private readonly settings: SettingsService,
    private readonly badgeService: BadgesService,
    private readonly storage: StorageService,
    private readonly notifications: NotificationsService,
  ) {}

  /** A track's plan as a PDF, with the track's name for the file's name. Only the plan uploaded now is served. */
  async trackPlanFile(trackId: string): Promise<{ name: string; data: Buffer }> {
    const track = await this.prisma.trackTemplate.findUnique({ where: { id: trackId }, select: { name: true, planFileAt: true } });
    const data = track?.planFileAt ? await this.storage.read(filePaths.trackPlan(trackId)) : null;
    if (!track || !data) throw new ApiError(404, 'not_found');
    return { name: track.name, data };
  }

  /** One of a track's other PDFs, with its title for the file's name. */
  async trackFile(fileId: string): Promise<{ name: string; data: Buffer }> {
    const file = await this.prisma.trackFile.findUnique({ where: { id: fileId }, select: { title: true } });
    const data = file ? await this.storage.read(filePaths.trackFile(fileId)) : null;
    if (!file || !data) throw new ApiError(404, 'not_found');
    return { name: file.title, data };
  }

  async dashboard(studentId: string) {
    // Students who signed up, or were added by the administration, before they had a plan get one now.
    await this.plans.startPlan(studentId);
    const [plan, circle, announcement, segments, weekPlan] = await Promise.all([
      this.planView(studentId),
      this.circleSummary(studentId),
      this.latestAnnouncement(studentId),
      this.reviewSegments(studentId),
      this.weekPlanImage(studentId),
    ]);
    return { plan, circle, announcement, reviewSegments: segments, weekPlan };
  }

  /** A picture of a circle's week plan, served by its id alone. Only a picture that still exists is served. */
  /**
   * The welcome page before signing in: what the administration wrote, the tracks with whether each takes new
   * students, and how to reach the centre. Pictures are given as addresses under the API.
   */
  async landing() {
    const [page, contact, enrollment, tracks] = await Promise.all([
      this.settings.get('landing'),
      this.settings.publicContact(),
      this.settings.get('enrollment'),
      this.publicTracks(),
    ]);
    const [registration, admission] = await Promise.all([this.settings.get('registration'), this.settings.get('admission')]);
    return {
      hero: { title: page.hero.title, subtitle: page.hero.subtitle, imageUrl: landingImageUrl(page.hero.imageId) },
      buttons: page.buttons,
      about: page.about,
      tracks: {
        show: page.tracks.show,
        title: page.tracks.title,
        subtitle: page.tracks.subtitle,
        items: tracks.map((track) => ({ ...track, imageUrl: landingImageUrl(page.tracks.images[track.code] ?? null) })),
      },
      contact: { ...page.contact, ...contact },
      location: {
        show: page.location.show,
        title: page.location.title,
        address: page.location.address,
        mapUrl: page.location.mapUrl,
        imageUrl: landingImageUrl(page.location.imageId),
      },
      /** Closed for everyone: the apps still show the page, and sign-up puts her on the waitlist. */
      enrollment: { open: enrollment.open, message: enrollment.message },
      /** Stopped: no new account at all, so the page offers sign-in only. */
      registration: { open: !registrationStopped(registration, admission), message: registration.message },
    };
  }

  async landingImageFile(id: string): Promise<{ mimeType: string; data: Buffer }> {
    const data = landingImageId.safeParse(id).success ? await this.storage.read(filePaths.landingImage(id)) : null;
    if (!data) throw new ApiError(404, 'not_found');
    return { mimeType: LANDING_IMAGE_TYPES[id.slice(id.lastIndexOf('.') + 1)] ?? 'application/octet-stream', data };
  }

  async weekPlanFile(id: string): Promise<{ mimeType: string; data: Buffer }> {
    const image = await this.prisma.weekPlanImage.findUnique({ where: { id }, select: { mimeType: true } });
    const data = image ? await this.storage.read(filePaths.weekPlan(id, image.mimeType)) : null;
    if (!image || !data) throw new ApiError(404, 'not_found');
    return { mimeType: image.mimeType, data };
  }

  /**
   * The picture her teacher uploaded of this week's plan, while her circle's track allows them. Null otherwise,
   * so the app and the website show nothing for it.
   */
  private async weekPlanImage(studentId: string) {
    const weekStart = weekStartOf();
    const membership = await this.prisma.circleMembership.findFirst({
      where: { studentId, leftAt: null, circle: { archivedAt: null, trackTemplate: { teacherWeekPlans: true } } },
      select: {
        circle: {
          select: {
            teacher: { select: { fullName: true } },
            weekPlans: { where: { weekStart }, select: { id: true, createdAt: true } },
          },
        },
      },
    });
    const image = membership?.circle.weekPlans[0];
    if (!image) return null;
    return {
      url: weekPlanUrl(image),
      uploadedAt: image.createdAt,
      weekStart: iso(weekStart),
      teacherName: membership.circle.teacher?.fullName ?? null,
    };
  }

  private async planView(studentId: string) {
    const plan = await this.prisma.studentPlan.findUnique({
      where: { studentId },
      include: {
        template: {
          select: { id: true, planFileAt: true, files: TRACK_FILES_SELECT, name: true, restDayTasks: true, dailyUnit: true, dailyAyahs: true, dailySessions: true, wirdDays: true, consolidationDays: true, consolidationEnd: true, wirdSteps: true, recitationMode: true, repeatTarget: true, reviewTarget: true, listenTarget: true, encouragements: true },
        },
        logs: { orderBy: { doneOn: 'desc' }, take: 800, select: { doneOn: true, unitIndex: true } },
      },
    });
    const today = programDate();
    const resolved = plan && (await this.plans.rulesAndHold(plan, plan.template, today));
    if (!plan || !resolved) return null;
    const { rules, hold } = resolved;
    const units = buildUnits(rules.dailyUnit, plan.surahOrder, plan.pageRange, rules.dailyAyahs);
    // A gate waiting on no one passes as soon as it is read, so one left from before the teacher turned approval off moves on.
    await this.plans.settleGates([studentId]);
    const [summaries, gateRows] = await Promise.all([
      this.plans.summaries([studentId]),
      this.prisma.surahGate.findMany({ where: { studentId, status: 'PENDING' } }),
    ]);
    const summary = summaries.get(studentId)!;
    const [gate] = await this.plans.describeGates(gateRows);
    const doneDates = new Set(plan.logs.map(({ doneOn }) => iso(doneOn)));
    const position = {
      startOn: plan.startOn,
      completedUnits: plan.completedUnits,
      creditedDays: plan.creditedDays,
      gateOpenedOn: gateRows[0]?.openedOn ?? null,
    };
    const week = buildWeek(units, rules, position, today, doneDates, hold);
    // A plan set to begin later counts its days from then.
    const notStarted = plan.startOn > today;
    const finish = finishOf(units, rules, plan.completedUnits, today, hold, plan.startOn);
    // Once she has done today's wird, the day shows it finished, and the next unit opens tomorrow.
    // A missed day carries over, so today's wird can hold several portions, done one after another.
    const todayWird = await this.plans.todayWird(plan.id);
    const doneToday = todayWird.doneUnit;
    const shownIndex = doneToday ?? plan.completedUnits;
    const next = units[shownIndex] as (typeof units)[number] | undefined;

    const progressRow = next
      ? await this.prisma.wirdProgress.findUnique({ where: { planId_unitIndex: { planId: plan.id, unitIndex: next.index } } })
      : null;
    const counts = wirdCountsOf(progressRow);
    // Her circle's own recitation comes before her track's. Men have no online recitation, so where she would
    // recite both ways, a man sends recordings.
    const [circleRecitation, student, membership] = await Promise.all([
      studentCircleRecitation(this.prisma, studentId),
      this.prisma.user.findUnique({ where: { id: studentId }, select: { section: true } }),
      this.prisma.circleMembership.findFirst({ where: { studentId, leftAt: null }, select: { circleId: true } }),
    ]);
    const config = wirdConfigOf(plan.template, circleRecitation, student?.section ?? null);
    // The review step can go over several portions before today's, as the track sets.
    const reviewStep = config.steps.find(({ kind }) => kind === 'REVIEW');
    const reviewed = reviewRange(units, shownIndex, stepOptions(reviewStep).portions);
    const previous = reviewed.length > 0 ? { ...reviewed[0], toAyah: reviewed.at(-1)!.toAyah, count: reviewed.length } : undefined;
    const sessionStep = config.steps.find(({ kind }) => kind === 'SESSION');
    // The voice session she can join for the session step: one for her alone, running now or coming up today.
    const liveSession =
      sessionStep && (config.recitationMode === 'LIVE' || config.recitationMode === 'BOTH') && next && doneToday === null
        ? await this.prisma.liveSession.findFirst({
            where: {
              studentId,
              kind: 'RECITATION',
              status: { in: ['SCHEDULED', 'IN_PROGRESS'] },
              scheduledAt: { gte: new Date(Date.now() - 3 * 60 * 60 * 1000), lt: plusDays(today, 2) },
            },
            orderBy: [{ status: 'desc' }, { startedAt: { sort: 'desc', nulls: 'last' } }, { scheduledAt: 'asc' }],
            select: { id: true, title: true, status: true, scheduledAt: true },
          })
        : null;
    // With voice sessions, «سمّعتُ» waits for the day's session to end, and one who missed it asks to be excused.
    const sessionState =
      sessionStep && takesVoiceSessions(config.recitationMode) && next && doneToday === null
        ? await sessionStepState(this.prisma, await this.settings.get('attendance'), studentId, membership?.circleId ?? null)
        : null;
    const lastCompanion =
      sessionStep && config.companion
        ? await this.prisma.companionRecitation.findFirst({ where: { studentId }, orderBy: { createdAt: 'desc' }, select: { companionName: true } })
        : null;
    const stepSubtitle = (step: (typeof config.steps)[number]) =>
      step.kind === 'REVIEW' && !previous ? 'لا يوجد نصيب سابق بعد' : stepSubtitleOf(step, config);

    const todayKey = iso(today);
    const [dayKinds, restTicks] = await Promise.all([
      this.prisma.dayCompletion.findMany({ where: { studentId, doneOn: today }, select: { kind: true, taskIds: true } }),
      this.prisma.restTaskTick.findMany({ where: { studentId, doneOn: today }, select: { taskId: true } }),
    ]);
    const pause = currentPause(rules.pauses as Parameters<typeof currentPause>[0], today);
    const reviewDone = dayKinds.find(({ kind }) => kind === 'REVIEW');
    const weekStart = week[0].date;
    const logsThisWeek = plan.logs.filter(({ doneOn }) => iso(doneOn) >= weekStart);
    // Only the wird days since she began count toward the week.
    const wirdThisWeek = week.filter((day) => rules.wirdDays.includes(day.weekday) && day.kind !== 'before_start' && day.kind !== 'paused');

    return {
      trackName: plan.template.name,
      /** The day her plan begins, as YYYY-MM-DD, while it is still ahead. Null once it has begun: no wird opens before it. */
      startsOn: notStarted ? iso(plan.startOn) : null,
      /** Her track's plan as a PDF. Null while the administration hasn't uploaded one. */
      planFileUrl: trackPlanUrl(plan.template),
      /** Her track's other PDFs, such as a tafsir file, each with its title. */
      planFiles: trackFilesOut(plan.template.files),
      rule: `${dailyUnitLabel(rules.dailyUnit, rules.dailyAyahs)} · ${formatDays(rules.wirdDays)}`,
      status: summary.status,
      progress: summary.progress,
      commitment: summary.commitment,
      delay: summary.delay,
      passedSurahs: summary.passedSurahs,
      remainingDays: finish?.remainingDays ?? null,
      finishOn: finish?.finishOn ?? null,
      streak: computeStreak(doneDates, rules.wirdDays, today, rules.pauses),
      weekdayName: DAY_NAMES[today.getUTCDay()],
      isWirdDay: isWirdDate(rules, today),
      /**
       * The pause her plan is in today, such as a stage exam week: no wird opens and nothing is owed until it ends.
       * Null on an ordinary day.
       */
      pause: pause ? { reason: pause.reason, startsOn: iso(pause.startsOn), endsOn: iso(pause.endsOn) } : null,
      /**
       * Today's tasks off the wird, such as Friday's and Saturday's, set by the administration for her track. Shown
       * as the day's steps in place of the wird's, each ticked on its own (POST /me/rest-tasks/:id), and on the weekly
       * review. Empty on a wird day or when the track sets none.
       */
      restTasks: rules.wirdDays.includes(today.getUTCDay())
        ? []
        : restTasksOn(plan.template.restDayTasks, today.getUTCDay()).map(({ id, title, subtitle }) => ({
            id,
            title,
            subtitle,
            done: (reviewDone?.taskIds.includes(id) ?? false) || restTicks.some(({ taskId }) => taskId === id),
          })),
      next: next
        ? {
            label: unitLabel(next, rules.dailyUnit),
            surah: next.surah,
            surahName: findSurah(next.surah)?.name ?? null,
            fromAyah: next.fromAyah,
            toAyah: next.toAyah,
            page: next.page,
            ayahCount: findSurah(next.surah)?.ayahCount ?? null,
            // The plan's next surah, which a juz' range may end before.
            nextSurahName: findSurah(units.slice(next.index).find((unit) => unit.surah !== next.surah)?.surah ?? 0)?.name ?? null,
          }
        : null,
      /** What the student memorized last, which the review step opens straight onto. */
      previous: previous
        ? {
            label: previous.count > 1 ? `${findSurah(previous.surah)?.name ?? ''} · ${previous.fromAyah}-${previous.toAyah}` : unitLabel(previous, rules.dailyUnit),
            surah: previous.surah,
            fromAyah: previous.fromAyah,
            toAyah: previous.toAyah,
            page: previous.page,
            /** How many portions the review covers. */
            portions: previous.count,
          }
        : null,
      steps: config.steps.map((step) => {
        const options = stepOptions(step);
        return {
          index: step.id,
          kind: step.kind,
          title: step.title,
          subtitle: stepSubtitle(step),
          // A unit she finished is finished, whatever its counters say.
          done: doneToday !== null || isStepDone(step, counts, config, Boolean(previous)),
          /** The step's own settings, for the buttons it shows. */
          options: {
            optional: step.kind !== 'TASK' && options.optional,
            showMushaf: options.showMushaf,
            allowPeek: options.allowPeek,
            selfConfirm: step.kind === 'SESSION' && options.selfConfirm,
            completion: step.kind === 'SESSION' ? options.completion : null,
            /** «سمّعتُ مع رفيقة» (POST /me/wird/companion). */
            companion: step.kind === 'SESSION' && (config.companion ?? false),
          },
        };
      }),
      /**
       * How the track's students recite to the teacher: LIVE in a voice session, RECORDING by a recording sent
       * from the app, BOTH either way, NONE not at all (the wird then has no session step).
       */
      recitationMode: config.recitationMode,
      /** The voice session for the session step, when the teacher has set one up. Only on a LIVE track. */
      liveSession,
      /**
       * Where the session step stands today, with voice sessions: whether the day's session ended, whether she
       * attended it, and her request to be excused (PENDING, RECORDING: she may send a recording instead, EXCUSED).
       * Null without voice sessions, or once today's wird is done.
       */
      sessionToday: sessionState && { ended: sessionState.ended, attended: sessionState.attended, excuse: sessionState.excuse },
      /** The companion she last recited to, offered again. Null without one, or where her circle doesn't allow it. */
      lastCompanion: lastCompanion?.companionName ?? null,
      /**
       * The day's portion split into the track's sessions, such as morning and evening, each marked done on its own.
       * Empty when the track keeps the day whole. The wird completes once every session is done.
       */
      sessions: next
        ? sessionsOf(next, plan.template.dailySessions).map((session) => ({
            ...session,
            title: sessionName(session.number),
            label: session.fromAyah === session.toAyah ? `الآية ${session.fromAyah}` : `الآيات ${session.fromAyah}-${session.toAyah}`,
            done: doneToday !== null || (progressRow?.doneSessions ?? []).includes(session.number),
          }))
        : [],
      /** Today's wird is done, so `next` is the unit she finished and nothing more opens until tomorrow. */
      wirdDoneToday: doneToday !== null,
      /**
       * Today's wird in portions: what carried over from missed wird days plus today's own. `done` of `total`;
       * `carried` is how many of them are left over from earlier days.
       */
      todayPortions: { total: todayWird.total, done: todayWird.done, carried: summary.behindUnits },
      repeat: { count: counts.repeatCount, target: config.repeatTarget },
      review: { count: counts.reviewCount, target: config.reviewTarget },
      listen: { count: counts.listenCount, target: config.listenTarget },
      encouragements: plan.template.encouragements,
      gate: gate ?? null,
      week,
      weekSummary: {
        done: wirdThisWeek.filter((day) => day.state === 'done').length + (doneDates.has(todayKey) ? 1 : 0),
        total: wirdThisWeek.length,
        missed: wirdThisWeek.filter((day) => day.state === 'missed').map((day) => DAY_NAMES[day.weekday]),
        memorized: [...new Set(logsThisWeek.map(({ unitIndex }) => units[unitIndex]?.surah))].flatMap((surah) => {
          const name = findSurah(surah ?? 0)?.name;
          return name ? [name] : [];
        }),
      },
      todayDone: { wird: doneDates.has(todayKey), kinds: dayKinds.map(({ kind }) => kind) },
      /** The surah a wrap or consolidation day works on: the last one finished. */
      lastFinishedSurah: findLastFinished(units, plan.completedUnits),
      /**
       * The surah she finished whose consolidation days still keep the next one closed, or null. While it is set
       * nothing new is memorized: `today` is one of its days, which she spends on consolidation and tafsir, and
       * `remaining` counts them with today's. With `end` STUDENT the next surah opens only the day after she marks
       * the last one done (`doneToday`); with DAY it opens once they pass.
       */
      consolidation: hold
        ? {
            surah: hold.surah,
            surahName: findSurah(hold.surah)?.name ?? null,
            remaining: hold.remaining,
            today: hold.today,
            doneToday: hold.doneToday,
            end: plan.template.consolidationEnd,
          }
        : null,
      /** Every surah the student has memorized some of, in the order memorized: all there is to review. */
      reviewSurahs: [...new Set(units.slice(0, plan.completedUnits).map(({ surah }) => surah))].flatMap((surah) => {
        const name = findSurah(surah)?.name;
        return name ? [name] : [];
      }),
    };
  }

  /**
   * Her whole track, start to finish: each surah as a stage with its dates, what it holds (memorization days,
   * consolidation, the tadabbur gate, a seventh's exam), and every week's days. Null without a memorization plan.
   */
  async planJourney(studentId: string) {
    const plan = await this.prisma.studentPlan.findUnique({
      where: { studentId },
      include: {
        template: {
          select: { name: true, dailyUnit: true, dailyAyahs: true, wirdDays: true, consolidationDays: true, consolidationEnd: true, gateMode: true, stageExamMode: true, wirdSteps: true, recitationMode: true, repeatTarget: true, reviewTarget: true, listenTarget: true },
        },
        logs: { orderBy: { doneOn: 'asc' }, select: { doneOn: true, unitIndex: true } },
      },
    });
    const today = programDate();
    const resolved = plan && (await this.plans.rulesAndHold(plan, plan.template, today));
    if (!plan || !resolved) return null;
    const { rules, hold } = resolved;
    const units = buildUnits(rules.dailyUnit, plan.surahOrder, plan.pageRange, rules.dailyAyahs);
    const logged = new Map<string, number[]>();
    for (const { doneOn, unitIndex } of plan.logs) logged.set(iso(doneOn), [...(logged.get(iso(doneOn)) ?? []), unitIndex]);
    const days = buildJourney(units, rules, plan, today, logged, hold);
    const { division } = await this.settings.get('stageExam');

    // Where each unit falls on the calendar, and each surah's consolidation days.
    const unitDate = new Map<number, string>();
    const consolidation = new Map<number, string[]>();
    for (const day of days) {
      for (const index of day.units) if (!unitDate.has(index)) unitDate.set(index, day.date);
      if (day.surah !== null) consolidation.set(day.surah, [...(consolidation.get(day.surah) ?? []), day.date]);
    }
    // The last unit of each seventh in the plan, where its exam opens.
    const seventhEnds = new Map<number, number>();
    if (plan.template.stageExamMode !== 'OFF') units.forEach((unit) => seventhEnds.set(seventhOf(unit, division), unit.index));
    const examAfter = new Map([...seventhEnds].map(([stage, index]) => [index, seventhLabel(stage)]));

    const stages: {
      surah: number;
      name: string;
      fromAyah: number;
      toAyah: number;
      portions: number;
      donePortions: number;
      pages: number;
      status: 'done' | 'current' | 'upcoming';
      startOn: string | null;
      endOn: string | null;
      consolidationDays: number;
      gate: boolean;
      exam: string | null;
    }[] = [];
    for (const unit of units) {
      let stage = stages.at(-1);
      if (!stage || stage.surah !== unit.surah) {
        stage = {
          surah: unit.surah,
          name: findSurah(unit.surah)?.name ?? '',
          fromAyah: unit.fromAyah,
          toAyah: unit.toAyah,
          portions: 0,
          donePortions: 0,
          pages: 0,
          status: 'upcoming',
          startOn: unitDate.get(unit.index) ?? null,
          endOn: null,
          consolidationDays: rules.consolidationDays,
          gate: plan.template.gateMode !== 'PAUSED',
          exam: null,
        };
        stages.push(stage);
      }
      stage.toAyah = unit.toAyah;
      stage.portions++;
      stage.pages = Math.round((stage.pages + unit.pages) * 100) / 100;
      if (unit.index < plan.completedUnits) stage.donePortions++;
      stage.endOn = consolidation.get(unit.surah)?.at(-1) ?? unitDate.get(unit.index) ?? stage.endOn;
      stage.exam = examAfter.get(unit.index) ?? stage.exam;
    }
    // The surah she is on now is the first one not finished.
    const current = stages.find((item) => item.donePortions < item.portions);
    for (const stage of stages) stage.status = stage.donePortions === stage.portions ? 'done' : stage === current ? 'current' : 'upcoming';

    const dayLabel = (indexes: number[]) => {
      const picked = indexes.map((index) => units[index]).filter(Boolean);
      if (picked.length === 0) return null;
      if (picked.length === 1) return unitLabel(picked[0], rules.dailyUnit);
      const first = picked[0];
      const last = picked.at(-1)!;
      return first.surah === last.surah
        ? `${findSurah(first.surah)?.name ?? ''} · ${first.fromAyah}-${last.toAyah}`
        : picked.map((unit) => unitLabel(unit, rules.dailyUnit)).join('، ');
    };
    const weeks: { from: string; to: string; current: boolean; days: { date: string; weekday: number; kind: string; label: string | null; state: string }[] }[] = [];
    for (const day of days) {
      const sunday = iso(plusDays(new Date(`${day.date}T00:00:00Z`), -day.weekday));
      let week = weeks.at(-1);
      if (!week || week.from !== sunday) {
        week = { from: sunday, to: iso(plusDays(new Date(`${sunday}T00:00:00Z`), 6)), current: false, days: [] };
        weeks.push(week);
      }
      if (day.state === 'today') week.current = true;
      week.days.push({
        date: day.date,
        weekday: day.weekday,
        kind: day.kind,
        label: day.kind === 'consolidation' ? (findSurah(day.surah ?? 0)?.name ?? null) : dayLabel(day.units),
        state: day.state,
      });
    }
    // Today's wird done, today stays a day already over; the week holding it is still this week.
    const todayKey = iso(today);
    for (const week of weeks) if (week.from <= todayKey && todayKey <= week.to) week.current = true;

    const finish = finishOf(units, rules, plan.completedUnits, today, hold, plan.startOn);
    const recitation = await studentRecitation(this.prisma, studentId);
    const config = wirdConfigOf(plan.template, recitation.circle, recitation.section);
    return {
      trackName: plan.template.name,
      rule: `${dailyUnitLabel(rules.dailyUnit, rules.dailyAyahs)} · ${formatDays(rules.wirdDays)}`,
      startOn: iso(plan.startOn),
      finishOn: finish ? iso(finish.finishOn) : null,
      remainingDays: finish?.remainingDays ?? null,
      totalUnits: units.length,
      completedUnits: plan.completedUnits,
      progress: units.length === 0 ? 0 : Math.round((plan.completedUnits / units.length) * 100),
      totalPages: Math.round(units.reduce((sum, unit) => sum + unit.pages, 0) * 10) / 10,
      /** What every wird day asks of her, in order. */
      dailyTasks: config.steps.map((step) => ({ kind: step.kind, title: step.title, subtitle: step.subtitle })),
      stages,
      weeks,
    };
  }

  async setStep(studentId: string, id: number, done: boolean): Promise<void> {
    const { planId, unitIndex, config } = await this.currentWird(studentId);
    const position = config.steps.findIndex((step) => step.id === id);
    if (position === -1) throw new ApiError(400, 'unknown_step');
    const step = config.steps[position];
    // A counted step finishes through its counter, and a session through the teacher, unless the track lets her mark it.
    if (!canSelfMark(step)) throw new ApiError(400, step.kind === 'SESSION' ? 'step_needs_teacher' : 'step_is_counted');
    // An optional session may be skipped whatever happened to it; only «سمّعتُ» on a required one waits on the session.
    if (step.kind === 'SESSION' && done && !stepOptions(step).optional) await this.assertSessionHeard(studentId);

    const row = await this.prisma.wirdProgress.findUnique({ where: { planId_unitIndex: { planId, unitIndex } } });
    const counts = wirdCountsOf(row);
    // Steps go in order: nothing is memorized before the reading is mastered, and undoing a step reopens what followed it.
    if (done && !counts.doneSteps.includes(id) && firstOpenStep(counts, config, unitIndex > 0)?.id !== id) {
      throw new ApiError(409, 'wird_step_locked');
    }
    // What the teacher confirmed stays confirmed when an earlier step of hers is undone.
    const keep = new Set(config.steps.filter((other, index) => index < position || (other.kind === 'SESSION' && other.id !== id)).map((other) => other.id));
    const doneSteps = done ? [...new Set([...counts.doneSteps, id])] : counts.doneSteps.filter((other) => keep.has(other));
    await this.prisma.wirdProgress.upsert({
      where: { planId_unitIndex: { planId, unitIndex } },
      create: { planId, unitIndex, doneSteps },
      update: { doneSteps },
    });
  }

  /**
   * «سمّعتُ مع رفيقة»: finishes the session step on her word that she recited the portion to a companion, whose name
   * her teacher sees. It waits on no voice session, and counts for this portion alone.
   */
  async recitedToCompanion(studentId: string, companionName: string): Promise<void> {
    const { planId, unitIndex, config } = await this.currentWird(studentId);
    const step = config.steps.find(({ kind }) => kind === 'SESSION');
    if (!step || !config.companion) throw new ApiError(409, 'companion_not_allowed');
    const key = { planId_unitIndex: { planId, unitIndex } };
    const row = await this.prisma.wirdProgress.findUnique({ where: key });
    const counts = wirdCountsOf(row);
    // A second tap, or her teacher heard her meanwhile.
    if (counts.doneSteps.includes(step.id)) return;
    if (firstOpenStep(counts, config, unitIndex > 0)?.id !== step.id) throw new ApiError(409, 'wird_step_locked');

    const [plan, membership, student] = await Promise.all([
      this.prisma.studentPlan.findUniqueOrThrow({
        where: { id: planId },
        select: { surahOrder: true, pageRange: true, template: { select: { dailyUnit: true, dailyAyahs: true } } },
      }),
      this.prisma.circleMembership.findFirst({ where: { studentId, leftAt: null }, select: { circleId: true } }),
      this.prisma.user.findUniqueOrThrow({ where: { id: studentId }, select: { fullName: true } }),
    ]);
    const { dailyUnit, dailyAyahs } = plan.template;
    const unit = dailyUnit && buildUnits(dailyUnit, plan.surahOrder, plan.pageRange, dailyAyahs)[unitIndex];
    if (!unit) throw new ApiError(404, 'no_plan');

    const { surah, fromAyah, toAyah } = unit;
    const doneOn = programDate();
    await this.prisma.$transaction([
      this.prisma.wirdProgress.upsert({ where: key, create: { planId, unitIndex, doneSteps: [step.id] }, update: { doneSteps: { push: step.id } } }),
      this.prisma.companionRecitation.upsert({
        where: { studentId_doneOn_surah_fromAyah: { studentId, doneOn, surah, fromAyah } },
        create: { studentId, circleId: membership?.circleId ?? null, companionName, surah, fromAyah, toAyah, doneOn },
        update: { companionName, toAyah },
      }),
    ]);
    await this.notifications.notifyTeacherOf(studentId, {
      type: 'GENERAL',
      title: `${student.fullName ?? ''} {{سمّع مع رفيق|سمّعت مع رفيقة}}`,
      body: `${findSurah(surah)?.name ?? surah} · ${fromAyah}-${toAyah}، مع ${companionName}.`,
      dedupeKey: `companion:${studentId}:${doneOn.toISOString().slice(0, 10)}:${surah}:${fromAyah}`,
    });
  }

  /** One more repetition, one more review of the previous portion, or one more listen to the sheikh. */
  async addCount(studentId: string, kind: 'REPEAT' | 'REVIEW' | 'LISTEN'): Promise<{ count: number; target: number }> {
    const { planId, unitIndex, config } = await this.currentWird(studentId);
    const position = config.steps.findIndex((step) => step.kind === kind);
    if (position === -1) throw new ApiError(400, 'unknown_step');
    if (kind === 'REVIEW' && unitIndex === 0) throw new ApiError(409, 'nothing_to_review');

    const where = { planId, unitIndex };
    const before = await this.prisma.wirdProgress.findUnique({ where: { planId_unitIndex: where } });
    const counts = wirdCountsOf(before);
    const open = firstOpenStep(counts, config, unitIndex > 0);
    if (open && config.steps.indexOf(open) < position) throw new ApiError(409, 'wird_step_locked');

    await this.prisma.wirdProgress.createMany({ data: [{ planId, unitIndex, doneSteps: [] }], skipDuplicates: true });
    // The condition stops it at the target, however many taps arrive together.
    if (kind === 'REPEAT') {
      await this.prisma.wirdProgress.updateMany({ where: { ...where, repeatCount: { lt: config.repeatTarget } }, data: { repeatCount: { increment: 1 } } });
    } else if (kind === 'REVIEW') {
      await this.prisma.wirdProgress.updateMany({ where: { ...where, reviewCount: { lt: config.reviewTarget } }, data: { reviewCount: { increment: 1 } } });
    } else {
      await this.prisma.wirdProgress.updateMany({ where: { ...where, listenCount: { lt: config.listenTarget } }, data: { listenCount: { increment: 1 } } });
    }
    const row = await this.prisma.wirdProgress.findUniqueOrThrow({ where: { planId_unitIndex: where } });
    if (kind === 'REPEAT') return { count: row.repeatCount, target: config.repeatTarget };
    return kind === 'REVIEW' ? { count: row.reviewCount, target: config.reviewTarget } : { count: row.listenCount, target: config.listenTarget };
  }

  /** Today's rest-day tasks of her own track, by id. */
  private async todaysRestTaskIds(studentId: string, today: Date): Promise<Set<number>> {
    const plan = await this.prisma.studentPlan.findUnique({ where: { studentId }, select: { template: { select: { restDayTasks: true } } } });
    return new Set(restTasksOn(plan?.template.restDayTasks, today.getUTCDay()).map(({ id }) => id));
  }

  /** One of today's rest-day tasks, ticked on its own. Once the day's review is recorded, it is kept there. */
  async setRestTask(studentId: string, taskId: number, done: boolean): Promise<void> {
    const today = programDate();
    if (!(await this.todaysRestTaskIds(studentId, today)).has(taskId)) throw new ApiError(404, 'not_found');
    const key = { studentId, doneOn: today, taskId };
    if (done) await this.prisma.restTaskTick.createMany({ data: [key], skipDuplicates: true });
    else await this.prisma.restTaskTick.deleteMany({ where: key });
    // After the review, the review's own list is what the teacher reads.
    const review = await this.prisma.dayCompletion.findUnique({ where: { studentId_doneOn_kind: { studentId, doneOn: today, kind: 'REVIEW' } }, select: { taskIds: true } });
    if (review) {
      const taskIds = done ? [...new Set([...review.taskIds, taskId])] : review.taskIds.filter((id) => id !== taskId);
      await this.prisma.dayCompletion.update({ where: { studentId_doneOn_kind: { studentId, doneOn: today, kind: 'REVIEW' } }, data: { taskIds } });
    }
  }

  async completeDay(studentId: string, kind: 'REVIEW' | 'WRAP' | 'CONSOLIDATION', detail?: string, taskIds: number[] = []): Promise<void> {
    if (kind === 'REVIEW' && !detail) throw new ApiError(400, 'review_detail_required');
    const today = programDate();
    let ticked: number[] = [];
    if (kind === 'REVIEW') {
      // Only today's tasks of her own track are kept, with those she ticked on their own before.
      const [todays, ticks] = await Promise.all([
        this.todaysRestTaskIds(studentId, today),
        this.prisma.restTaskTick.findMany({ where: { studentId, doneOn: today }, select: { taskId: true } }),
      ]);
      ticked = [...new Set([...taskIds, ...ticks.map(({ taskId }) => taskId)])].filter((id) => todays.has(id));
    }
    await this.prisma.dayCompletion.createMany({
      data: [{ studentId, doneOn: today, kind, detail, taskIds: ticked }],
      skipDuplicates: true,
    });
    // The day's review or consolidation is the day's wird, so it makes her present. A surah's wrap comes on top of it.
    if (kind !== 'WRAP') await this.plans.presentForWork(studentId, 'DAY');
  }

  async saveReflection(studentId: string, surah: number, body: string): Promise<void> {
    await this.prisma.tadabburReflection.upsert({
      where: { studentId_surah: { studentId, surah } },
      create: { studentId, surah, body },
      update: { body },
    });
    await this.plans.settleGates([studentId]);
  }

  async reflection(studentId: string, surah: number) {
    const row = await this.prisma.tadabburReflection.findUnique({ where: { studentId_surah: { studentId, surah } }, select: { body: true } });
    return { body: row?.body ?? '' };
  }

  async achievements(studentId: string, period: 'week' | 'month') {
    const today = programDate();
    const days = period === 'week' ? 7 : 28;
    const since = plusDays(today, -(days - 1));
    const plan = await this.prisma.studentPlan.findUnique({
      where: { studentId },
      include: {
        template: { select: { dailyUnit: true, dailyAyahs: true, wirdDays: true, consolidationDays: true, consolidationEnd: true } },
        logs: { where: { doneOn: { gte: since } }, select: { doneOn: true, unitIndex: true } },
      },
    });
    const resolved = plan && (await this.plans.rulesAndHold(plan, plan.template, today));
    const [scores, attendance, exam, summaries, reviews] = await Promise.all([
      this.prisma.evaluation.findMany({
        where: { studentId, score: { not: null }, createdAt: { gte: since } },
        select: { score: true, maxScore: true, createdAt: true },
      }),
      this.prisma.evaluation.findMany({
        where: { studentId, ...ATTENDANCE_DAY, createdAt: { gte: plusDays(today, -30) } },
        orderBy: { attendanceOn: 'desc' },
        select: { attendance: true },
      }),
      this.prisma.stageExam.findFirst({ where: { studentId, finalKind: null }, orderBy: { createdAt: 'desc' }, select: { stage: true, score: true, maxScore: true, passed: true } }),
      this.plans.summaries([studentId]),
      this.prisma.dayCompletion.findMany({ where: { studentId, kind: 'REVIEW', doneOn: { gte: since } }, select: { detail: true } }),
    ]);
    // A score has no upper limit any more, so one above its maxScore counts as full marks in the student's chart.
    const percent = (row: { score: unknown; maxScore: unknown }) => Math.min(100, (Number(row.score) / Number(row.maxScore)) * 100);
    const average = (rows: { score: unknown; maxScore: unknown }[]) =>
      rows.length === 0 ? null : Math.round(rows.reduce((sum, row) => sum + percent(row), 0) / rows.length);

    const bars =
      period === 'week'
        ? Array.from({ length: 7 }, (_, offset) => {
            const date = plusDays(today, offset - 6);
            const key = iso(date);
            return {
              label: DAY_NAMES[date.getUTCDay()].replace('ال', '').charAt(0),
              value: average(scores.filter(({ createdAt }) => iso(programDate(createdAt)) === key)) ?? 0,
            };
          })
        : Array.from({ length: 4 }, (_, offset) => {
            const start = plusDays(since, offset * 7);
            const end = plusDays(start, 7);
            return {
              label: ['الأول', 'الثاني', 'الثالث', 'الرابع'][offset],
              value: average(scores.filter(({ createdAt }) => createdAt >= start && createdAt < end)) ?? 0,
            };
          });

    const logs = plan?.logs ?? [];
    const units = plan?.template.dailyUnit ? buildUnits(plan.template.dailyUnit, plan.surahOrder, plan.pageRange, plan.template.dailyAyahs) : [];
    const summary = summaries.get(studentId);

    return {
      mastery: average(scores),
      bars,
      commitmentDays: new Set(logs.map(({ doneOn }) => iso(doneOn))).size,
      pages: logs.reduce((sum, { unitIndex }) => sum + (units[unitIndex]?.pages ?? 0), 0),
      reviewsDone: reviews.length,
      absenceLevel: absenceLevel(attendance.flatMap(({ attendance: status }) => (status ? [status] : []))),
      progress: summary?.status === 'no_plan' ? null : (summary?.progress ?? null),
      finish:
        plan && resolved && units.length > 0 ? finishOf(units, resolved.rules, plan.completedUnits, today, resolved.hold, plan.startOn) : null,
      stageExam: exam && { stage: exam.stage, score: Number(exam.score), maxScore: Number(exam.maxScore), passed: exam.passed },
    };
  }

  async badgeBoard(studentId: string) {
    const today = programDate();
    const weekStart = plusDays(today, -today.getUTCDay());
    const [badges, plan, gates, messages] = await Promise.all([
      this.badgeService.forStudent(studentId),
      this.prisma.studentPlan.findUnique({
        where: { studentId },
        select: {
          status: true,
          surahOrder: true,
          pageRange: true,
          completedAt: true,
          updatedAt: true,
          student: { select: { fullName: true, section: true } },
          template: { select: { name: true, dailyUnit: true, dailyAyahs: true } },
          logs: { where: { doneOn: { gte: weekStart } }, select: { doneOn: true, unitIndex: true } },
        },
      }),
      this.prisma.surahGate.count({ where: { studentId, status: 'PASSED', decidedAt: { gte: weekStart } } }),
      this.prisma.notification.findMany({
        where: { userId: studentId, type: 'ENCOURAGEMENT' },
        orderBy: { createdAt: 'desc' },
        take: 5,
        select: { id: true, body: true },
      }),
    ]);
    const summary = (await this.plans.summaries([studentId])).get(studentId);
    const units = plan?.template.dailyUnit ? buildUnits(plan.template.dailyUnit, plan.surahOrder, plan.pageRange, plan.template.dailyAyahs) : [];

    return {
      badges,
      trackProgress: summary?.progress ?? 0,
      certificate:
        plan?.status === 'COMPLETED'
          ? {
              trackName: plan.template.name,
              studentName: plan.student.fullName,
              section: plan.student.section,
              completedAt: plan.completedAt ?? plan.updatedAt,
            }
          : null,
      week: {
        from: weekStart,
        to: plusDays(weekStart, 6),
        pages: (plan?.logs ?? []).reduce((sum, { unitIndex }) => sum + (units[unitIndex]?.pages ?? 0), 0),
        surahsPassed: gates,
        committedDays: new Set((plan?.logs ?? []).map(({ doneOn }) => iso(doneOn))).size,
      },
      encouragements: messages.map(({ id, body }) => ({ id, text: body })),
    };
  }

  /** The student's history: units done, recitations, gates and review days, newest first. */
  async log(studentId: string, period: 'week' | 'month' | 'all') {
    const today = programDate();
    const since = period === 'all' ? undefined : plusDays(today, period === 'week' ? -6 : -29);
    const plan = await this.prisma.studentPlan.findUnique({
      where: { studentId },
      select: {
        surahOrder: true,
        pageRange: true,
        template: { select: { dailyUnit: true, dailyAyahs: true } },
        logs: { where: since ? { doneOn: { gte: since } } : {}, orderBy: { doneOn: 'desc' }, take: 200 },
      },
    });
    const [evaluations, gates, days] = await Promise.all([
      this.prisma.evaluation.findMany({
        where: { studentId, ...(since ? { createdAt: { gte: since } } : {}) },
        orderBy: { createdAt: 'desc' },
        take: 200,
        select: { id: true, title: true, surah: true, score: true, maxScore: true, attendance: true, segmentStatus: true, createdAt: true },
      }),
      this.prisma.surahGate.findMany({
        where: { studentId, status: { in: ['PASSED', 'SKIPPED'] }, ...(since ? { decidedAt: { gte: since } } : {}) },
        select: { id: true, surah: true, status: true, decidedAt: true },
      }),
      this.prisma.dayCompletion.findMany({
        where: { studentId, ...(since ? { doneOn: { gte: since } } : {}) },
        orderBy: { doneOn: 'desc' },
        take: 100,
      }),
    ]);

    const dailyUnit = plan?.template.dailyUnit;
    const units = dailyUnit ? buildUnits(dailyUnit, plan.surahOrder, plan.pageRange, plan.template.dailyAyahs) : [];
    const entries = [
      ...(plan?.logs ?? []).flatMap((row) => {
        const unit = units[row.unitIndex];
        return unit && dailyUnit
          ? [{ id: `w${row.unitIndex}`, at: row.doneOn, kind: 'wird', title: `حفظ: ${unitLabel(unit, dailyUnit)}`, status: row.source === 'SKIP' ? 'skipped' : 'done', score: null as number | null }]
          : [];
      }),
      ...evaluations.map((row) => ({
        id: row.id,
        at: row.createdAt,
        kind: 'evaluation',
        title: row.surah === null ? 'تسجيل الحضور' : `تسميع: ${row.title}`,
        status: row.attendance === 'ABSENT' ? 'absent' : row.surah === null ? 'done' : row.segmentStatus === 'NEEDS_REVIEW' ? 'needs_review' : 'mastered',
        score: row.score === null ? null : Number(row.score),
      })),
      ...gates.map((row) => ({
        id: row.id,
        at: row.decidedAt ?? today,
        kind: 'gate',
        title: `اجتياز سورة ${findSurah(row.surah)?.name ?? ''}`,
        status: row.status === 'SKIPPED' ? 'skipped' : 'passed',
        score: null as number | null,
      })),
      ...days.map((row) => ({
        id: `${row.kind}${iso(row.doneOn)}`,
        at: row.doneOn,
        kind: 'day',
        title: `${row.kind === 'REVIEW' ? 'مراجعة' : row.kind === 'WRAP' ? 'تغليف' : 'تثبيت وتفسير'}${row.detail ? `: ${row.detail}` : ''}`,
        status: 'done',
        score: null as number | null,
      })),
    ].sort((a, b) => b.at.getTime() - a.at.getTime());

    const memorizedSurahs = new Set(units.filter((unit) => unit.lastOfSurah && (plan?.logs ?? []).some((row) => row.unitIndex === unit.index)).map((unit) => unit.surah));
    return {
      stats: { memorizedSurahs: memorizedSurahs.size, passedSurahs: gates.length, recitations: evaluations.filter((row) => row.score !== null).length },
      entries,
    };
  }

  /** A correction track's week of classes, and the next one. Empty for every other track. */
  private classesView(classes: WeeklyClass[], teachers: ClassTeacher[]) {
    const [next] = classTimes(classes);
    return {
      weeklyClasses: classes.map((row) => {
        const teacher = teacherOfClass(row, teachers);
        return { id: row.id, title: row.title, day: row.day, from: row.from, minutes: row.minutes, section: teacher?.section ?? row.section, teacherName: teacher?.fullName ?? null };
      }),
      nextClass: next ? { startsAt: next.startsAt, endsAt: next.endsAt } : null,
    };
  }

  async publicTracks() {
    const tracks = await this.prisma.trackTemplate.findMany({
      // A review track is given after the admission test, so students don't see it among the tracks to choose.
      where: { active: true, kind: { not: 'REVIEW' } },
      orderBy: TRACK_ORDER,
      select: {
        code: true,
        kind: true,
        name: true,
        audience: true,
        duration: true,
        dailyUnit: true, dailyAyahs: true,
        wirdDays: true,
        consolidationDays: true,
        memorizationOrder: true,
        juzFrom: true,
        juzTo: true,
        selectedSurahs: true,
        startSurah: true,
        recitationMode: true,
        wirdSteps: true,
        repeatTarget: true,
        reviewTarget: true,
        listenTarget: true,
        id: true,
        planFileAt: true,
        files: TRACK_FILES_SELECT,
        page: true,
        startChoice: true,
        weeklyClasses: true,
        correctionTeachers: { select: { teacher: { select: { id: true, fullName: true, section: true } } } },
        // A closed track still shows, marked closed, with its waitlist.
        enrollmentOpen: true,
      },
    });
    return tracks.map(({ memorizationOrder, juzFrom, juzTo, selectedSurahs, startSurah, recitationMode, wirdSteps, repeatTarget, reviewTarget, listenTarget, id, planFileAt, files, page, weeklyClasses, correctionTeachers, ...track }) => ({
      ...track,
      ...this.classesView(weeklyClassesOf(weeklyClasses), correctionTeachers.map(({ teacher }) => teacher)),
      /** The words of its card and page, as the administration wrote them. */
      page: publicTrackPage({ ...track, page, recitationMode }),
      /** Every wird day's steps, in the order the administration set them on the track. */
      dailyTasks: publicDailyTasks(wirdConfigOf({ wirdSteps, recitationMode, repeatTarget, reviewTarget, listenTarget })),
      /** The track's other PDFs, such as a tafsir file, each with its title. */
      files: trackFilesOut(files),
      /** The track's plan as a PDF, for anyone choosing a track. Null while the administration hasn't uploaded one. */
      planFileUrl: trackPlanUrl({ id, planFileAt }),
      /** Online recitation with a teacher, which only the women's section has. A correction track has classes instead. */
      liveRecitation: track.kind !== 'CORRECTION' && recitationMode === 'LIVE',
      scopeLabel: track.kind !== 'CORRECTION' ? scopeLabel(memorizationOrder, juzFrom, juzTo, selectedSurahs, startSurah) : null,
      // On a correction track these two tell of its classes, so apps from before the classes show them too.
      dailyLabel: track.dailyUnit ? dailyUnitLabel(track.dailyUnit, track.dailyAyahs) : classCountLabel(weeklyClassesOf(weeklyClasses).length),
      daysLabel: classDaysOf(track.wirdDays, weeklyClasses),
      reviewLabel: track.wirdDays.length > 0 ? formatDays([0, 1, 2, 3, 4, 5, 6].filter((day) => !track.wirdDays.includes(day))) : null,
    }));
  }

  /**
   * Her circle on the home screen, with a task or evaluation only for its first day, so a new one is noticed. The
   * circle page keeps them.
   */
  private async circleSummary(studentId: string) {
    const membership = await this.prisma.circleMembership.findFirst({
      where: { studentId, leftAt: null },
      select: {
        circleId: true,
        circle: { select: { name: true, teacher: { select: { fullName: true } } } },
      },
    });
    if (!membership) return null;
    const since = new Date(Date.now() - HOME_NEWS_MS);
    const [task, evaluation] = await Promise.all([
      this.prisma.task.findFirst({
        where: { circleId: membership.circleId, archivedAt: null, createdAt: { gte: since }, OR: [{ studentId: null }, { studentId }] },
        orderBy: { createdAt: 'desc' },
        select: { id: true, title: true, recurrence: true, dueAt: true },
      }),
      this.prisma.evaluation.findFirst({
        where: { studentId, score: { not: null }, createdAt: { gte: since } },
        orderBy: { createdAt: 'desc' },
        select: { title: true, score: true, maxScore: true, comment: true },
      }),
    ]);
    return {
      name: membership.circle.name,
      teacherName: membership.circle.teacher?.fullName ?? null,
      latestTask: task,
      latestEvaluation: evaluation && { ...evaluation, score: Number(evaluation.score), maxScore: Number(evaluation.maxScore) },
    };
  }

  private async latestAnnouncement(studentId: string) {
    const student = await this.prisma.user.findUniqueOrThrow({
      where: { id: studentId },
      select: {
        trackTemplateId: true,
        memberships: { where: { leftAt: null }, select: { circleId: true } },
      },
    });
    const membership = student.memberships.at(0);
    const now = new Date();
    return this.prisma.announcement.findFirst({
      where: {
        kind: 'ANNOUNCEMENT',
        OR: [
          { scope: 'ALL' },
          ...(student.trackTemplateId ? [{ scope: 'TRACK' as const, trackTemplateId: student.trackTemplateId }] : []),
          ...(membership
            ? [
                { scope: 'CIRCLE' as const, circleId: membership.circleId },
                // What the supervisor of the circle's teacher sent her circles.
                { scope: 'SCOPE' as const, supervisor: { supervisedTeachers: { some: { taughtCircles: { some: { id: membership.circleId } } } } } },
              ]
            : []),
        ],
        AND: [
          { OR: [{ startsAt: null }, { startsAt: { lte: now } }] },
          { OR: [{ endsAt: null }, { endsAt: { gt: now } }] },
        ],
      },
      orderBy: { createdAt: 'desc' },
      select: { id: true, title: true, body: true, createdAt: true },
    });
  }

  /** The teacher's latest verdict on each segment: what was marked for review, and hasn't been marked mastered since. */
  private async reviewSegments(studentId: string) {
    const rows = await this.prisma.evaluation.findMany({
      where: { studentId, segmentStatus: { not: null } },
      orderBy: { createdAt: 'desc' },
      take: 100,
      select: { title: true, segmentStatus: true },
    });
    const seen = new Set<string>();
    const due: string[] = [];
    for (const { title, segmentStatus } of rows) {
      if (seen.has(title)) continue;
      seen.add(title);
      if (segmentStatus === 'NEEDS_REVIEW') due.push(title);
    }
    return due.slice(0, 10);
  }

  /** Each recited segment's next date, from the teacher's latest verdict and the student's reviews since. */
  async reviewSchedule(studentId: string) {
    const today = programDate();
    const student = await this.prisma.user.findUnique({ where: { id: studentId }, select: { trackTemplate: { select: { reviewIntervals: true } } } });
    const rows = await this.prisma.evaluation.findMany({
      where: { studentId, segmentStatus: { not: null }, surah: { not: null } },
      orderBy: { createdAt: 'desc' },
      take: 300,
      select: {
        id: true,
        title: true,
        surah: true,
        score: true,
        maxScore: true,
        segmentStatus: true,
        createdAt: true,
        reviews: { orderBy: { doneOn: 'desc' }, select: { doneOn: true } },
      },
    });
    const seen = new Set<string>();
    const segments = rows.flatMap((row) => {
      if (seen.has(row.title)) return [];
      seen.add(row.title);
      const mastered = row.segmentStatus === 'MASTERED';
      const dueOn = nextSegmentReview({
        mastered,
        reviews: row.reviews.length,
        since: row.reviews[0]?.doneOn ?? programDate(row.createdAt),
        intervals: student?.trackTemplate?.reviewIntervals,
      });
      return [
        {
          id: row.id,
          title: row.title,
          surah: row.surah,
          level: mastered ? ('mastered' as const) : ('needs_review' as const),
          score: row.score === null ? null : Number(row.score),
          maxScore: Number(row.maxScore),
          dueOn,
          reviews: row.reviews.length,
          reviewedToday: row.reviews[0]?.doneOn.getTime() === today.getTime(),
          daysLeft: Math.round((dueOn.getTime() - today.getTime()) / DAY_MS),
        },
      ];
    });
    segments.sort((a, b) => a.dueOn.getTime() - b.dueOn.getTime());
    const plan = await this.planView(studentId);
    return {
      remainingDays: plan?.remainingDays ?? null,
      today: segments.filter(({ daysLeft }) => daysLeft <= 0),
      upcoming: segments.filter(({ daysLeft }) => daysLeft > 0),
    };
  }

  /** Limited to the student's own segments. The key makes a second tap in a day do nothing. */
  async markSegmentReviewed(studentId: string, evaluationId: string): Promise<void> {
    const row = await this.prisma.evaluation.findFirst({ where: { id: evaluationId, studentId, segmentStatus: { not: null } }, select: { id: true } });
    if (!row) throw new ApiError(404, 'not_found');
    await this.prisma.segmentReview.createMany({ data: [{ evaluationId, doneOn: programDate() }], skipDuplicates: true });
  }

  /**
   * «سمّعتُ» with voice sessions comes once the day's session has ended, and only to one who attended it. One who
   * missed it asks her teacher to be excused instead.
   */
  private async assertSessionHeard(studentId: string): Promise<void> {
    const { section, trackMode, circle } = await studentRecitation(this.prisma, studentId);
    if (!takesVoiceSessions(effectiveRecitationMode(trackMode, circle, section))) return;
    const membership = await this.prisma.circleMembership.findFirst({ where: { studentId, leftAt: null }, select: { circleId: true } });
    const state = await sessionStepState(this.prisma, await this.settings.get('attendance'), studentId, membership?.circleId ?? null);
    if (!state.ended) throw new ApiError(409, 'session_not_ended');
    if (!state.attended) throw new ApiError(409, 'session_not_attended');
  }

  private async currentWird(studentId: string) {
    const plan = await this.prisma.studentPlan.findUnique({
      where: { studentId },
      select: { id: true, completedUnits: true, status: true, template: { select: { wirdSteps: true, recitationMode: true, repeatTarget: true, reviewTarget: true, listenTarget: true } } },
    });
    if (!plan) throw new ApiError(404, 'no_plan');
    if (plan.status === 'COMPLETED') throw new ApiError(409, 'plan_completed');
    await this.plans.assertWirdOpen(plan.id);
    return { planId: plan.id, unitIndex: plan.completedUnits, config: wirdConfigOf(plan.template, await studentCircleRecitation(this.prisma, studentId)) };
  }

  /** Marks one of today's sessions done or not. Sessions go in any order, as the student's day allows. */
  async setSession(studentId: string, number: number, done: boolean): Promise<void> {
    const plan = await this.prisma.studentPlan.findUnique({
      where: { studentId },
      select: {
        id: true,
        completedUnits: true,
        status: true,
        surahOrder: true,
        pageRange: true,
        template: { select: { dailyUnit: true, dailyAyahs: true, dailySessions: true } },
      },
    });
    if (!plan?.template.dailyUnit) throw new ApiError(404, 'no_plan');
    if (plan.status === 'COMPLETED') throw new ApiError(409, 'plan_completed');
    await this.plans.assertWirdOpen(plan.id);

    const unit = buildUnits(plan.template.dailyUnit, plan.surahOrder, plan.pageRange, plan.template.dailyAyahs)[plan.completedUnits];
    const sessions = unit ? sessionsOf(unit, plan.template.dailySessions) : [];
    if (!sessions.some((session) => session.number === number)) throw new ApiError(400, 'unknown_session');

    const key = { planId_unitIndex: { planId: plan.id, unitIndex: plan.completedUnits } };
    const row = await this.prisma.wirdProgress.findUnique({ where: key, select: { doneSessions: true } });
    const current = row?.doneSessions ?? [];
    const doneSessions = done ? [...new Set([...current, number])].sort((a, b) => a - b) : current.filter((other) => other !== number);
    await this.prisma.wirdProgress.upsert({
      where: key,
      create: { planId: plan.id, unitIndex: plan.completedUnits, doneSteps: [], doneSessions },
      update: { doneSessions },
    });
  }

  private async currentUnit(studentId: string) {
    const plan = await this.prisma.studentPlan.findUnique({ where: { studentId }, select: { id: true, completedUnits: true, status: true } });
    if (!plan) throw new ApiError(404, 'no_plan');
    if (plan.status === 'COMPLETED') throw new ApiError(409, 'plan_completed');
    return { planId: plan.id, unitIndex: plan.completedUnits };
  }
}

function findLastFinished(units: ReturnType<typeof buildUnits>, completed: number): { surah: number; name: string | null; ayahCount: number | null } | null {
  for (let index = Math.min(completed, units.length) - 1; index >= 0; index--) {
    if (units[index].lastOfSurah) {
      const surah = findSurah(units[index].surah);
      return { surah: units[index].surah, name: surah?.name ?? null, ayahCount: surah?.ayahCount ?? null };
    }
  }
  return null;
}

function formatDays(days: number[]): string {
  const sorted = [...days].sort((a, b) => a - b);
  if (sorted.length === 0) return 'لا يوجد';
  if (sorted.length === 7) return 'طوال الأسبوع';
  if (sorted.length === 2) return `${DAY_NAMES[sorted[0]]} و${DAY_NAMES[sorted[1]]}`;
  const consecutive = sorted.every((day, index) => index === 0 || day === sorted[index - 1] + 1);
  return consecutive && sorted.length > 2
    ? `${DAY_NAMES[sorted[0]]}–${DAY_NAMES[sorted.at(-1)!]}`
    : sorted.map((day) => DAY_NAMES[day]).join('، ');
}

