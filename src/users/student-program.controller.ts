import { Body, Controller, Delete, Get, Headers, HttpCode, Param, Post, Put, Query, Res, StreamableFile } from '@nestjs/common';
import type { Response } from 'express';
import { createReadStream } from 'node:fs';
import { stat } from 'node:fs/promises';
import { resolve } from 'node:path';
import { z } from 'zod';
import { type PinsDto, pinsSchema } from '../badges/badges.schemas.js';
import { CurrentUserId } from '../auth/current-user.decorator.js';
import { Throttle } from '@nestjs/throttler';
import { Public } from '../auth/public.decorator.js';
import { PushService } from '../program/push.service.js';
import { appVersion, landingImageId, SettingsService } from '../program/settings.service.js';
import { pushDeviceSchema } from './users.schemas.js';
import { APP_BUNDLE_HEADER, isStaleApp, withReopenNotice } from '../common/stale-app.js';
import { idSchema, textField } from '../common/staff-api.js';
import { positionPreviewQuery, positionSchema, type WirdPosition, wirdPositionSchema } from '../program/plan-position.schemas.js';
import { CircleVoiceService } from '../voice/circle-voice.service.js';
import { VoiceService } from '../voice/voice.service.js';
import { TrackChangeService } from '../program/track-change.service.js';
import { SessionExcuseService } from '../program/session-excuse.service.js';
import { StudentProgramService } from './student-program.service.js';
import { StudentViewService } from './student-view.service.js';

/** A phone with the app, signed in or not, and the store build it runs. */
const appDeviceSchema = pushDeviceSchema.extend({ appVersion: appVersion.nullable().optional() });

/** «التبيان في شرح أرجوزة البيان», without the advertisement on its last page. */
const METHOD_GUIDE = resolve(import.meta.dirname, '../../assets/method-guide.pdf');

const surahParam = z.coerce.number().int().min(1).max(114);
const skipRequestSchema = z.strictObject({
  surah: z.number().int().min(1).max(114).optional(),
  request: textField(200),
  reason: textField(500),
});

const trackChangeSchema = z.strictObject({ trackCode: textField(40), reason: textField(500) });
const trackCodeParam = z.string().trim().min(1).max(40);

const languageCode = z.enum(['ar', 'en']);
// A step's id, which is any non-negative whole number since a track sets its own steps.
const stepParam = z.coerce.number().int().min(0).max(2_147_483_647);
const stepSchema = z.strictObject({ done: z.boolean() });
const companionSchema = z.strictObject({ name: textField(60) });
const sessionParam = z.coerce.number().int().min(1).max(4);
const dayKindParam = z.enum(['REVIEW', 'WRAP', 'CONSOLIDATION']);
const dayDetailSchema = z.strictObject({
  detail: z.string().trim().max(300).optional(),
  /** The rest-day tasks she ticked with a weekly review. */
  taskIds: z.array(z.number().int().min(1).max(2_147_483_647)).max(20).optional(),
});
const restTaskParam = z.coerce.number().int().min(1).max(2_147_483_647);
const reflectionSchema = z.strictObject({ body: textField(4000) });
const achievementsQuery = z.strictObject({ period: z.enum(['week', 'month']).default('week') });
const logQuery = z.strictObject({ period: z.enum(['week', 'month', 'all']).default('week') });

// There is no student id in these routes: a student can only ever reach their own record.
@Controller('me')
export class StudentProgramController {
  constructor(
    private readonly program: StudentProgramService,
    private readonly view: StudentViewService,
    private readonly voice: VoiceService,
    private readonly circleVoice: CircleVoiceService,
    private readonly trackChanges: TrackChangeService,
    private readonly excuses: SessionExcuseService,
  ) {}

  @Get('dashboard')
  dashboard(@CurrentUserId() id: string) {
    return this.view.dashboard(id);
  }

  @Post('wird/steps/:index')
  @HttpCode(204)
  async setStep(
    @CurrentUserId() id: string,
    @Param('index', { schema: stepParam }) index: number,
    @Body({ schema: stepSchema }) body: { done: boolean },
  ) {
    await this.view.setStep(id, index, body.done);
  }

  /** She missed the day's voice session: her teacher opens a recording for her or excuses the step. */
  @Post('wird/session-excuse')
  requestSessionExcuse(@CurrentUserId() id: string) {
    return this.excuses.request(id);
  }

  /** She recited the portion to a companion instead, where her teacher allows it. */
  @Post('wird/companion')
  @HttpCode(204)
  async recitedToCompanion(@CurrentUserId() id: string, @Body({ schema: companionSchema }) body: z.infer<typeof companionSchema>) {
    await this.view.recitedToCompanion(id, body.name);
  }

  /** One of the day's sessions, numbered from 1, on a track that splits the day. */
  @Post('wird/sessions/:number')
  @HttpCode(204)
  async setSession(
    @CurrentUserId() id: string,
    @Param('number', { schema: sessionParam }) number: number,
    @Body({ schema: stepSchema }) body: { done: boolean },
  ) {
    await this.view.setSession(id, number, body.done);
  }

  @Post('wird/repeat')
  @HttpCode(200)
  addRepeat(@CurrentUserId() id: string) {
    return this.view.addCount(id, 'REPEAT');
  }

  @Post('wird/review')
  @HttpCode(200)
  addReview(@CurrentUserId() id: string) {
    return this.view.addCount(id, 'REVIEW');
  }

  @Post('wird/listen')
  @HttpCode(200)
  addListen(@CurrentUserId() id: string) {
    return this.view.addCount(id, 'LISTEN');
  }

  @Post('days/:kind/complete')
  @HttpCode(204)
  async completeDay(
    @CurrentUserId() id: string,
    @Param('kind', { schema: dayKindParam }) kind: 'REVIEW' | 'WRAP' | 'CONSOLIDATION',
    @Body({ schema: dayDetailSchema }) body: { detail?: string; taskIds?: number[] },
  ) {
    await this.view.completeDay(id, kind, body.detail, body.taskIds);
  }

  /** Ticks or unticks one of today's rest-day tasks, shown as the day's steps. */
  @Post('rest-tasks/:id')
  @HttpCode(204)
  async setRestTask(
    @CurrentUserId() id: string,
    @Param('id', { schema: restTaskParam }) taskId: number,
    @Body({ schema: stepSchema }) body: { done: boolean },
  ) {
    await this.view.setRestTask(id, taskId, body.done);
  }

  @Get('reflections/:surah')
  reflection(@CurrentUserId() id: string, @Param('surah', { schema: surahParam }) surah: number) {
    return this.view.reflection(id, surah);
  }

  @Post('reflections/:surah')
  @HttpCode(204)
  async saveReflection(
    @CurrentUserId() id: string,
    @Param('surah', { schema: surahParam }) surah: number,
    @Body({ schema: reflectionSchema }) body: { body: string },
  ) {
    await this.view.saveReflection(id, surah, body.body);
  }

  @Get('achievements')
  achievements(@CurrentUserId() id: string, @Query({ schema: achievementsQuery }) query: { period: 'week' | 'month' }) {
    return this.view.achievements(id, query.period);
  }

  @Get('badge-board')
  badgeBoard(@CurrentUserId() id: string) {
    return this.view.badgeBoard(id);
  }

  @Get('log')
  log(@CurrentUserId() id: string, @Query({ schema: logQuery }) query: { period: 'week' | 'month' | 'all' }) {
    return this.view.log(id, query.period);
  }

  @Get('program')
  getProgram(@CurrentUserId() id: string) {
    return this.program.program(id);
  }

  /** Her whole track, start to finish: its stages, what each holds, and every week's days. Null without a plan. */
  @Get('plan-journey')
  planJourney(@CurrentUserId() id: string) {
    return this.view.planJourney(id);
  }

  @Get('review-schedule')
  reviewSchedule(@CurrentUserId() id: string) {
    return this.view.reviewSchedule(id);
  }

  @Post('review-schedule/:evaluationId/done')
  @HttpCode(204)
  async markSegmentReviewed(@CurrentUserId() id: string, @Param('evaluationId', { schema: idSchema }) evaluationId: string) {
    await this.view.markSegmentReviewed(id, evaluationId);
  }

  /** The surahs of her plan, where it stands, and whether she may set where her wird begins. Empty without a plan. */
  @Get('plan-position')
  planPosition(@CurrentUserId() id: string) {
    return this.program.planPosition(id);
  }

  /** Where her wird would begin after memorizing up to an ayah, shown before she confirms. */
  @Get('plan-position/preview')
  previewPlanPosition(@CurrentUserId() id: string, @Query({ schema: positionPreviewQuery }) query: { surah: number; toAyah: number }) {
    return this.program.previewPlanPosition(id, query.surah, query.toAyah);
  }

  /** As often as she needs: she memorized fromAyah to toAyah of a surah, and her wird goes on after it, today or from tomorrow. */
  @Post('plan-position')
  @HttpCode(200)
  setPlanPosition(
    @CurrentUserId() id: string,
    @Body({ schema: positionSchema }) body: { surah: number; fromAyah: number; toAyah: number; startsOn: 'today' | 'tomorrow' },
  ) {
    return this.program.setPlanPosition(id, body);
  }

  /** Her wird itself, today's or tomorrow's: a portion of the track, or a surah's consolidation. */
  @Post('plan-position/wird')
  @HttpCode(200)
  setWird(@CurrentUserId() id: string, @Body({ schema: wirdPositionSchema }) body: WirdPosition) {
    return this.program.setWird(id, body);
  }

  @Post('wird/complete')
  @HttpCode(204)
  async completeWird(@CurrentUserId() id: string) {
    await this.program.completeWird(id);
  }

  @Post('gates/:surah/tafsir')
  @HttpCode(204)
  async markTafsirRead(@CurrentUserId() id: string, @Param('surah', { schema: surahParam }) surah: number) {
    await this.program.markTafsirRead(id, surah);
  }

  @Post('gates/:surah/lesson')
  @HttpCode(204)
  async markLesson(@CurrentUserId() id: string, @Param('surah', { schema: surahParam }) surah: number) {
    await this.program.markLessonAttended(id, surah);
  }

  @Post('gates/:surah/wrap')
  @HttpCode(200)
  addWrap(@CurrentUserId() id: string, @Param('surah', { schema: surahParam }) surah: number) {
    return this.program.addWrap(id, surah);
  }

  @Get('tadabbur/:surah')
  tadabbur(@CurrentUserId() id: string, @Param('surah', { schema: surahParam }) surah: number) {
    return this.program.tadabbur(id, surah);
  }

  @Post('practical/:taskId')
  @HttpCode(204)
  async completePractical(@CurrentUserId() id: string, @Param('taskId', { schema: idSchema }) taskId: string) {
    await this.program.completePractical(id, taskId);
  }

  @Post('skip-requests')
  createSkipRequest(
    @CurrentUserId() id: string,
    @Body({ schema: skipRequestSchema }) body: { surah?: number; request: string; reason: string },
  ) {
    return this.program.createSkipRequest(id, body);
  }

  /** The open request to change track, or the last one decided. */
  @Get('track-change')
  trackChange(@CurrentUserId() id: string) {
    return this.trackChanges.latestFor(id);
  }

  /** Without a circle the track changes at once; in one, the request goes to the teacher. */
  @Post('track-change')
  requestTrackChange(@CurrentUserId() id: string, @Body({ schema: trackChangeSchema }) body: { trackCode: string; reason: string }) {
    return this.trackChanges.request(id, body);
  }

  @Post('track-change/cancel')
  @HttpCode(204)
  async cancelTrackChange(@CurrentUserId() id: string) {
    await this.trackChanges.cancel(id);
  }

  @Get('circle')
  circle(@CurrentUserId() id: string) {
    return this.program.circle(id);
  }

  @Post('tasks/:id/complete')
  @HttpCode(204)
  async completeTask(@CurrentUserId() id: string, @Param('id', { schema: idSchema }) taskId: string) {
    await this.program.completeTask(id, taskId);
  }

  /** A one-time ticket into the voice room of the student's own session, once the teacher has started it. */
  @Post('sessions/:id/voice-ticket')
  @HttpCode(200)
  voiceTicket(@CurrentUserId() id: string, @Param('id', { schema: idSchema }) sessionId: string) {
    return this.voice.ticketForStudent(id, sessionId);
  }

  /** A ticket into the group room of her circle's correction session, once the teacher has started it. */
  @Post('sessions/:id/group-ticket')
  @HttpCode(200)
  groupTicket(@CurrentUserId() id: string, @Param('id', { schema: idSchema }) sessionId: string) {
    return this.circleVoice.ticketForStudent(id, sessionId);
  }

  @Get('notifications')
  notifications(@CurrentUserId() id: string) {
    return this.program.notifications(id);
  }

  @Post('notifications/read-all')
  @HttpCode(204)
  async markAllNotificationsRead(@CurrentUserId() id: string) {
    await this.program.markAllNotificationsRead(id);
  }

  @Post('notifications/:id/read')
  @HttpCode(204)
  async markNotificationRead(@CurrentUserId() id: string, @Param('id', { schema: idSchema }) notificationId: string) {
    await this.program.markNotificationRead(id, notificationId);
  }

  /** The support groups of the student's own section: the women's groups to a female student, the men's to a male one. */
  @Get('support-groups')
  supportGroups(@CurrentUserId() id: string) {
    return this.program.supportGroups(id);
  }

  @Get('announcements')
  announcements(@CurrentUserId() id: string) {
    return this.program.announcements(id);
  }

  /** The closed tracks she waits for, by code. */
  @Get('track-waitlist')
  trackWaitlist(@CurrentUserId() id: string) {
    return this.program.trackWaitlist(id);
  }

  @Put('track-waitlist/:code')
  @HttpCode(204)
  async joinTrackWaitlist(@CurrentUserId() id: string, @Param('code', { schema: trackCodeParam }) code: string) {
    await this.program.joinTrackWaitlist(id, code);
  }

  @Delete('track-waitlist/:code')
  @HttpCode(204)
  async leaveTrackWaitlist(@CurrentUserId() id: string, @Param('code', { schema: trackCodeParam }) code: string) {
    await this.program.leaveTrackWaitlist(id, code);
  }

  @Get('badges')
  badges(@CurrentUserId() id: string) {
    return this.program.badges(id);
  }

  /** The badges she shows on her profile, to herself, her teacher, her supervisor and the administration. */
  @Put('badges/pins')
  @HttpCode(204)
  async pinBadges(@CurrentUserId() id: string, @Body({ schema: pinsSchema }) body: PinsDto) {
    await this.program.pinBadges(id, body.badgeIds);
  }
}

@Controller()
export class AppConfigController {
  constructor(
    private readonly program: StudentProgramService,
    private readonly view: StudentViewService,
    private readonly push: PushService,
    private readonly settings: SettingsService,
  ) {}

  /** Every launch of the app, signed in or not, so an «update the app» notice reaches this phone. */
  @Public()
  @Throttle({ default: { limit: 20, ttl: 60_000 } })
  @Post('app-devices')
  @HttpCode(204)
  async registerAppDevice(@Body({ schema: appDeviceSchema }) body: z.infer<typeof appDeviceSchema>) {
    await this.push.registerAppDevice(body.pushToken, body.platform === 'ios' ? 'IOS' : 'ANDROID', body.appVersion ?? null);
  }

  @Public()
  @Get('app-config')
  async appConfig(@Headers('user-agent') userAgent?: string, @Headers(APP_BUNDLE_HEADER) bundle?: string) {
    const config = await this.program.appConfig();
    if (!isStaleApp(userAgent, bundle)) return config;
    const { reopenFrom } = await this.settings.get('staleApp');
    return reopenFrom && new Date(reopenFrom) <= new Date() ? withReopenNotice(config) : config;
  }

  /** The announcements shown before signing in, on the welcome, sign-in and sign-up screens. */
  @Public()
  @Get('public-announcements')
  publicAnnouncements() {
    return this.program.publicAnnouncements();
  }

  @Public()
  @Get('language-packs/:code')
  languagePack(@Param('code', { schema: languageCode }) code: string) {
    return this.program.languagePack(code);
  }

  @Public()
  @Get('translations/:id/surahs/:surah')
  translationSurah(@Param('id', { schema: idSchema }) id: string, @Param('surah', { schema: surahParam }) surah: number) {
    return this.program.translationSurah(id, surah);
  }

  /** The welcome page before signing in, in the app and on the website. */
  @Public()
  @Get('landing')
  landing() {
    return this.view.landing();
  }

  /** A welcome-page picture. Its id is new for each upload, so it caches for good. */
  @Public()
  @Get('landing-images/:id')
  async landingImage(@Param('id', { schema: landingImageId }) id: string, @Res({ passthrough: true }) response: Response) {
    const { mimeType, data } = await this.view.landingImageFile(id);
    response.setHeader('Cache-Control', 'public, max-age=31536000, immutable');
    response.setHeader('Cross-Origin-Resource-Policy', 'cross-origin');
    return new StreamableFile(data, { type: mimeType, length: data.length });
  }

  /** Before signing up, a student chooses from the tracks open now. */
  @Public()
  @Get('tracks')
  tracks() {
    return this.view.publicTracks();
  }

  /**
   * A track's plan as a PDF. Public, as the tracks are: anyone choosing a track reads it before signing up. It opens
   * in the browser, so it is sent to be shown, not saved. The address changes with each upload, so it caches for good.
   */
  @Public()
  @Get('track-plans/:id')
  async trackPlan(@Param('id', { schema: idSchema }) id: string, @Res({ passthrough: true }) response: Response) {
    const { name, data } = await this.view.trackPlanFile(id);
    response.setHeader('Cache-Control', 'public, max-age=31536000, immutable');
    response.setHeader('Cross-Origin-Resource-Policy', 'cross-origin');
    return new StreamableFile(data, { type: 'application/pdf', length: data.length, disposition: `inline; filename*=UTF-8''${encodeURIComponent(`${name}.pdf`)}` });
  }

  /** The method guide an accepted student reads before her track opens. */
  @Public()
  @Get('method-guide.pdf')
  async methodGuide(@Res({ passthrough: true }) response: Response) {
    const { size } = await stat(METHOD_GUIDE);
    response.setHeader('Cache-Control', 'public, max-age=86400');
    response.setHeader('Cross-Origin-Resource-Policy', 'cross-origin');
    return new StreamableFile(createReadStream(METHOD_GUIDE), {
      type: 'application/pdf',
      length: size,
      disposition: `inline; filename*=UTF-8''${encodeURIComponent('التبيان في شرح أرجوزة البيان.pdf')}`,
    });
  }

  /** One of a track's other PDFs, such as a tafsir file. Public as the plan is; a new upload has a new address. */
  @Public()
  @Get('track-files/:id')
  async trackFile(@Param('id', { schema: idSchema }) id: string, @Res({ passthrough: true }) response: Response) {
    const { name, data } = await this.view.trackFile(id);
    response.setHeader('Cache-Control', 'public, max-age=31536000, immutable');
    response.setHeader('Cross-Origin-Resource-Policy', 'cross-origin');
    return new StreamableFile(data, { type: 'application/pdf', length: data.length, disposition: `inline; filename*=UTF-8''${encodeURIComponent(`${name}.pdf`)}` });
  }

  /**
   * A teacher's picture of her circle's week plan. Public by its id, which no one can guess, so the app's image
   * view can load it without the account's token. A replaced picture has a new id, so it caches for good.
   */
  @Public()
  @Get('week-plans/:id')
  async weekPlan(@Param('id', { schema: idSchema }) id: string, @Res({ passthrough: true }) response: Response) {
    const { mimeType, data } = await this.view.weekPlanFile(id);
    response.setHeader('Cache-Control', 'private, max-age=31536000, immutable');
    response.setHeader('Cross-Origin-Resource-Policy', 'cross-origin');
    return new StreamableFile(data, { type: mimeType, length: data.length });
  }
}
