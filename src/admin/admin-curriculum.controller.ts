import { Body, Controller, Delete, Get, HttpCode, Param, Patch, Post, Put, Query, UploadedFile, UseInterceptors } from '@nestjs/common';
import { FileInterceptor } from '@nestjs/platform-express';
import { memoryStorage } from 'multer';
import type { z } from 'zod';
import { ANY_EMPLOYEE } from '../auth/permissions.js';
import { CurrentStaff, Dashboard, Permissions, Roles, type StaffActor } from '../auth/staff.decorators.js';
import { idSchema } from '../common/staff-api.js';
import { MAX_TRACK_PLAN_BYTES } from '../program/track-plan-file.js';
import { MAX_LANDING_IMAGE_BYTES } from '../program/landing-image.js';
import {
  type ReorderTracksDto,
  reorderTracksSchema,
  trackEnrollmentSchema,
  type TrackEnrollmentDto,
  createBroadcastSchema,
  type CreateBroadcastDto,
  createTeacherIncentiveSchema,
  type CreateTeacherIncentiveDto,
  listTeacherIncentivesSchema,
  type ListTeacherIncentivesDto,
  createExceptionSchema,
  type CreateExceptionDto,
  createTrackSchema,
  type CreateTrackDto,
  admissionCallSettingsSchema,
  admissionSettingsSchema,
  appUpdatesSettingsSchema,
  attendanceSettingsSchema,
  liveSessionsSettingsSchema,
  programDaySettingsSchema,
  landingSettingsSchema,
  enrollmentSettingsSchema,
  registrationSettingsSchema,
  contactMethodsSettingsSchema,
  circleTimesSettingsSchema,
  supportGroupsSettingsSchema,
  featureSettingsSchema,
  gateModeSchema,
  stageExamModeSchema,
  saveStageExamSettingsSchema,
  saveGateSettingsSchema,
  infoPageSchema,
  type InfoPageDto,
  languageParam,
  listBroadcastsSchema,
  type ListBroadcastsDto,
  messageSchema,
  permissionSettingsSchema,
  pledgesSchema,
  type SignInUpdateDto,
  signInUpdateSchema,
  previewQuerySchema,
  reportDaysSchema,
  slugParam,
  surahParam,
  tadabburSchema,
  type TadabburDto,
  updateTrackSchema,
  type UpdateTrackDto,
  type TrackFileDto,
  trackFileSchema,
  uploadTranslationSchema,
  type UploadTranslationDto,
} from './admin-curriculum.schemas.js';
import { AdminCurriculumService } from './admin-curriculum.service.js';
import { type SetPlanStartDto, setPlanStartSchema } from './admin.schemas.js';

// Files are read in memory and checked completely before anything is saved. They are never written to disk.
const MB = 1024 * 1024;
const translationUpload = FileInterceptor('file', { storage: memoryStorage(), limits: { fileSize: 20 * MB, files: 1 } });
const languageUpload = FileInterceptor('file', { storage: memoryStorage(), limits: { fileSize: 2 * MB, files: 1 } });
const landingImageUpload = FileInterceptor('file', { storage: memoryStorage(), limits: { fileSize: MAX_LANDING_IMAGE_BYTES, files: 1 } });
const trackPlanUpload = FileInterceptor('file', { storage: memoryStorage(), limits: { fileSize: MAX_TRACK_PLAN_BYTES, files: 1 } });

type UploadedDoc = { originalname: string; buffer: Buffer } | undefined;

@Dashboard()
@Roles('ADMIN')
@Controller('admin')
export class AdminCurriculumController {
  constructor(private readonly admin: AdminCurriculumService) {}

  @Get('overview')
  @Permissions('reports.view', 'students.manage')
  overview() {
    return this.admin.overview();
  }

  @Get('reports/program')
  @Permissions('reports.view')
  programReport(@Query({ schema: reportDaysSchema }) query: z.infer<typeof reportDaysSchema>) {
    return this.admin.programReport(query.days);
  }

  @Get('tracks')
  @Permissions(ANY_EMPLOYEE)
  listTracks() {
    return this.admin.listTracks();
  }

  @Post('tracks')
  @Permissions('tracks.manage')
  createTrack(@CurrentStaff() staff: StaffActor, @Body({ schema: createTrackSchema }) body: CreateTrackDto) {
    return this.admin.createTrack(staff, body);
  }

  /** Before the track routes with an id, so "order" is never read as one. */
  @Put('tracks/order')
  @Permissions('tracks.manage')
  @HttpCode(204)
  async reorderTracks(@CurrentStaff() staff: StaffActor, @Body({ schema: reorderTracksSchema }) body: ReorderTracksDto) {
    await this.admin.reorderTracks(staff, body.trackIds);
  }

  /** Opens or closes tracks to new students. Opening tells each one waiting for them; returns how many were told. */
  @Put('tracks/enrollment')
  @Permissions('tracks.manage')
  @HttpCode(200)
  setTrackEnrollment(@CurrentStaff() staff: StaffActor, @Body({ schema: trackEnrollmentSchema }) body: TrackEnrollmentDto) {
    return this.admin.setTrackEnrollment(staff, body);
  }

  @Patch('tracks/:id')
  @Permissions('tracks.manage')
  @HttpCode(204)
  async updateTrack(
    @CurrentStaff() staff: StaffActor,
    @Param('id', { schema: idSchema }) id: string,
    @Body({ schema: updateTrackSchema }) body: UpdateTrackDto,
  ) {
    await this.admin.updateTrack(staff, id, body);
  }

  @Put('tracks/:id/plan-file')
  @Permissions('tracks.manage')
  @UseInterceptors(trackPlanUpload)
  setTrackPlanFile(@CurrentStaff() staff: StaffActor, @Param('id', { schema: idSchema }) id: string, @UploadedFile() file: UploadedDoc) {
    return this.admin.setTrackPlanFile(staff, id, file);
  }

  @Post('tracks/:id/files')
  @Permissions('tracks.manage')
  @UseInterceptors(trackPlanUpload)
  addTrackFile(
    @CurrentStaff() staff: StaffActor,
    @Param('id', { schema: idSchema }) id: string,
    @Body({ schema: trackFileSchema }) body: TrackFileDto,
    @UploadedFile() file: UploadedDoc,
  ) {
    return this.admin.addTrackFile(staff, id, body.title, file);
  }

  @Delete('tracks/:id/files/:fileId')
  @Permissions('tracks.manage')
  @HttpCode(204)
  async removeTrackFile(
    @CurrentStaff() staff: StaffActor,
    @Param('id', { schema: idSchema }) id: string,
    @Param('fileId', { schema: idSchema }) fileId: string,
  ) {
    await this.admin.removeTrackFile(staff, id, fileId);
  }

  @Post('tracks/:id/plan-start')
  @Permissions('tracks.manage')
  @HttpCode(200)
  setTrackPlanStart(
    @CurrentStaff() staff: StaffActor,
    @Param('id', { schema: idSchema }) id: string,
    @Body({ schema: setPlanStartSchema }) body: SetPlanStartDto,
  ) {
    return this.admin.setTrackPlanStart(staff, id, body.startsOn);
  }

  @Delete('tracks/:id/plan-file')
  @Permissions('tracks.manage')
  @HttpCode(204)
  async removeTrackPlanFile(@CurrentStaff() staff: StaffActor, @Param('id', { schema: idSchema }) id: string) {
    await this.admin.removeTrackPlanFile(staff, id);
  }

  @Get('gate-rules')
  @Permissions('gates.manage')
  gateRules() {
    return this.admin.gateRules();
  }

  @Put('gate-rules/conditions')
  @Permissions('gates.manage')
  @HttpCode(204)
  async saveGateConditions(@CurrentStaff() staff: StaffActor, @Body({ schema: saveGateSettingsSchema }) body: z.infer<typeof saveGateSettingsSchema>) {
    await this.admin.saveSetting(staff, 'gate', body);
  }

  @Patch('gate-rules/tracks/:id')
  @Permissions('gates.manage')
  @HttpCode(204)
  async setGateMode(
    @CurrentStaff() staff: StaffActor,
    @Param('id', { schema: idSchema }) id: string,
    @Body({ schema: gateModeSchema }) body: z.infer<typeof gateModeSchema>,
  ) {
    await this.admin.setGateMode(staff, id, body.mode);
  }

  @Patch('gate-rules/tracks/:id/stage-exam')
  @Permissions('gates.manage')
  @HttpCode(204)
  async setStageExamMode(
    @CurrentStaff() staff: StaffActor,
    @Param('id', { schema: idSchema }) id: string,
    @Body({ schema: stageExamModeSchema }) body: z.infer<typeof stageExamModeSchema>,
  ) {
    await this.admin.setStageExamMode(staff, id, body.mode);
  }

  @Get('gate-exceptions')
  @Permissions('gates.manage')
  listExceptions() {
    return this.admin.listExceptions();
  }

  @Post('gate-exceptions')
  @Permissions('gates.manage')
  createException(@CurrentStaff() staff: StaffActor, @Body({ schema: createExceptionSchema }) body: CreateExceptionDto) {
    return this.admin.createException(staff, body);
  }

  @Delete('gate-exceptions/:id')
  @Permissions('gates.manage')
  @HttpCode(204)
  async removeException(@CurrentStaff() staff: StaffActor, @Param('id', { schema: idSchema }) id: string) {
    await this.admin.removeException(staff, id);
  }

  @Get('tadabbur')
  @Permissions('content.manage')
  listTadabbur() {
    return this.admin.listTadabbur();
  }

  @Get('tadabbur/:surah')
  @Permissions('content.manage')
  getTadabbur(@Param('surah', { schema: surahParam }) surah: number) {
    return this.admin.getTadabbur(surah);
  }

  @Put('tadabbur/:surah')
  @Permissions('content.manage')
  saveTadabbur(
    @CurrentStaff() staff: StaffActor,
    @Param('surah', { schema: surahParam }) surah: number,
    @Body({ schema: tadabburSchema }) body: TadabburDto,
  ) {
    return this.admin.saveTadabbur(staff, surah, body);
  }

  @Get('quran-content')
  @Permissions('content.manage')
  quranContent() {
    return this.admin.quranContent();
  }

  @Post('translations')
  @Permissions('content.manage')
  @UseInterceptors(translationUpload)
  uploadTranslation(
    @CurrentStaff() staff: StaffActor,
    @Body({ schema: uploadTranslationSchema }) body: UploadTranslationDto,
    @UploadedFile() file: UploadedDoc,
  ) {
    return this.admin.uploadTranslation(staff, body, file);
  }

  @Get('translations/:id/preview')
  @Permissions('content.manage')
  previewTranslation(@Param('id', { schema: idSchema }) id: string, @Query({ schema: previewQuerySchema }) query: z.infer<typeof previewQuerySchema>) {
    return this.admin.previewTranslation(id, query.surah, query.ayah);
  }

  @Post('translations/:id/approve')
  @Permissions('content.manage')
  @HttpCode(204)
  async approveTranslation(@CurrentStaff() staff: StaffActor, @Param('id', { schema: idSchema }) id: string) {
    await this.admin.decideTranslation(staff, id, true);
  }

  @Post('translations/:id/reject')
  @Permissions('content.manage')
  @HttpCode(204)
  async rejectTranslation(@CurrentStaff() staff: StaffActor, @Param('id', { schema: idSchema }) id: string) {
    await this.admin.decideTranslation(staff, id, false);
  }

  @Get('settings')
  @Permissions(ANY_EMPLOYEE)
  settingsOverview() {
    return this.admin.settingsOverview();
  }

  @Put('settings/features')
  @Permissions('settings.manage')
  @HttpCode(204)
  async saveFeatures(@CurrentStaff() staff: StaffActor, @Body({ schema: featureSettingsSchema }) body: z.infer<typeof featureSettingsSchema>) {
    await this.admin.saveSetting(staff, 'features', body);
  }

  @Put('settings/admission')
  @Permissions('settings.manage')
  @HttpCode(204)
  async saveAdmission(@CurrentStaff() staff: StaffActor, @Body({ schema: admissionSettingsSchema }) body: z.infer<typeof admissionSettingsSchema>) {
    await this.admin.saveSetting(staff, 'admission', body);
  }

  /** The WhatsApp message to a student whose admission test has begun without her, and the app's link under it. */
  @Put('settings/admission-call')
  @Permissions('settings.manage')
  @HttpCode(204)
  async saveAdmissionCall(@CurrentStaff() staff: StaffActor, @Body({ schema: admissionCallSettingsSchema }) body: z.infer<typeof admissionCallSettingsSchema>) {
    await this.admin.saveSetting(staff, 'admissionCall', body);
  }

  /** How the phone app takes over-the-air updates, and the oldest store build that may still run. */
  @Put('settings/app-updates')
  @Permissions('settings.manage')
  @HttpCode(204)
  async saveAppUpdates(@CurrentStaff() staff: StaffActor, @Body({ schema: appUpdatesSettingsSchema }) body: z.infer<typeof appUpdatesSettingsSchema>) {
    await this.admin.saveSetting(staff, 'appUpdates', body);
  }

  /** When teachers take the daily attendance: the time the sheet opens and how many hours it stays open. */
  @Put('settings/attendance')
  @Permissions('settings.manage')
  @HttpCode(204)
  async saveAttendance(@CurrentStaff() staff: StaffActor, @Body({ schema: attendanceSettingsSchema }) body: z.infer<typeof attendanceSettingsSchema>) {
    await this.admin.saveSetting(staff, 'attendance', body);
  }

  /** When the program's day begins: the hour the new wird opens and the day before closes. */
  @Put('settings/program-day')
  @Permissions('settings.manage')
  @HttpCode(204)
  async saveProgramDay(@CurrentStaff() staff: StaffActor, @Body({ schema: programDaySettingsSchema }) body: z.infer<typeof programDaySettingsSchema>) {
    await this.admin.saveSetting(staff, 'programDay', body);
  }

  /** Whether circles that recite by recording, by their track or their own mode, are closed to isma and voice sessions. */
  @Put('settings/live-sessions')
  @Permissions('settings.manage')
  @HttpCode(204)
  async saveLiveSessions(@CurrentStaff() staff: StaffActor, @Body({ schema: liveSessionsSettingsSchema }) body: z.infer<typeof liveSessionsSettingsSchema>) {
    await this.admin.saveSetting(staff, 'liveSessions', body);
  }

  /** Opens or closes enrollment. Opening releases the waitlist and tells each waiting student; returns how many. */
  @Put('settings/enrollment')
  @Permissions('settings.manage')
  @HttpCode(200)
  saveEnrollment(@CurrentStaff() staff: StaffActor, @Body({ schema: enrollmentSettingsSchema }) body: z.infer<typeof enrollmentSettingsSchema>) {
    return this.admin.saveEnrollment(staff, body);
  }

  /** Stops or resumes sign-up. Stopped, no new account is made while the admission test is required. */
  @Put('settings/registration')
  @Permissions('settings.manage')
  @HttpCode(204)
  async saveRegistration(@CurrentStaff() staff: StaffActor, @Body({ schema: registrationSettingsSchema }) body: z.infer<typeof registrationSettingsSchema>) {
    await this.admin.saveSetting(staff, 'registration', body);
  }

  @Put('settings/stage-exam')
  @Permissions('settings.manage')
  @HttpCode(204)
  async saveStageExam(@CurrentStaff() staff: StaffActor, @Body({ schema: saveStageExamSettingsSchema }) body: z.infer<typeof saveStageExamSettingsSchema>) {
    await this.admin.saveSetting(staff, 'stageExam', body);
  }

  @Put('settings/permissions')
  @Permissions('settings.manage')
  @HttpCode(204)
  async savePermissions(@CurrentStaff() staff: StaffActor, @Body({ schema: permissionSettingsSchema }) body: z.infer<typeof permissionSettingsSchema>) {
    await this.admin.saveSetting(staff, 'permissions', body);
  }

  /** The welcome page before signing in. Its pictures are uploaded first, then named here. */
  @Put('settings/landing')
  @Permissions('settings.manage')
  @HttpCode(204)
  async saveLanding(@CurrentStaff() staff: StaffActor, @Body({ schema: landingSettingsSchema }) body: z.infer<typeof landingSettingsSchema>) {
    await this.admin.saveSetting(staff, 'landing', body);
  }

  @Post('landing/images')
  @Permissions('settings.manage')
  @UseInterceptors(landingImageUpload)
  uploadLandingImage(@CurrentStaff() staff: StaffActor, @UploadedFile() file: { buffer: Buffer } | undefined) {
    return this.admin.uploadLandingImage(staff, file);
  }

  /** The times circles recite at, which the sign-up form offers. */
  @Put('settings/circle-times')
  @Permissions('settings.manage')
  @HttpCode(204)
  async saveCircleTimes(@CurrentStaff() staff: StaffActor, @Body({ schema: circleTimesSettingsSchema }) body: z.infer<typeof circleTimesSettingsSchema>) {
    await this.admin.saveCircleTimes(staff, body);
  }

  /** The WhatsApp and Telegram chats of support and contact, shown beside «contact support» in the app, the website and the dashboard. */
  @Put('settings/contact-methods')
  @Permissions('settings.manage')
  @HttpCode(204)
  async saveContactMethods(
    @CurrentStaff() staff: StaffActor,
    @Body({ schema: contactMethodsSettingsSchema }) body: z.infer<typeof contactMethodsSettingsSchema>,
  ) {
    await this.admin.saveSetting(staff, 'contactMethods', body);
  }

  /** The WhatsApp and Telegram groups a signed-in student sees: the women's to female students, the men's to male ones. */
  @Put('settings/support-groups')
  @Permissions('settings.manage')
  @HttpCode(204)
  async saveSupportGroups(
    @CurrentStaff() staff: StaffActor,
    @Body({ schema: supportGroupsSettingsSchema }) body: z.infer<typeof supportGroupsSettingsSchema>,
  ) {
    await this.admin.saveSetting(staff, 'supportGroups', body);
  }

  @Put('settings/pledges')
  @Permissions('settings.manage')
  @HttpCode(204)
  async savePledges(@CurrentStaff() staff: StaffActor, @Body({ schema: pledgesSchema }) body: z.infer<typeof pledgesSchema>) {
    await this.admin.savePledges(staff, body.items);
  }

  /** Separate from the overview, which every employee may read: these are keys, one of them secret. */
  @Get('settings/sign-in')
  @Permissions('settings.manage')
  signInSettings() {
    return this.admin.signInSettings();
  }

  @Put('settings/sign-in')
  @Permissions('settings.manage')
  @HttpCode(204)
  async saveSignIn(@CurrentStaff() staff: StaffActor, @Body({ schema: signInUpdateSchema }) body: SignInUpdateDto) {
    await this.admin.saveSignIn(staff, body);
  }

  @Post('settings/pages')
  @Permissions('settings.manage')
  createInfoPage(@CurrentStaff() staff: StaffActor, @Body({ schema: infoPageSchema }) body: InfoPageDto) {
    return this.admin.createInfoPage(staff, body);
  }

  @Patch('settings/pages/:slug')
  @Permissions('settings.manage')
  @HttpCode(204)
  async saveInfoPage(
    @CurrentStaff() staff: StaffActor,
    @Param('slug', { schema: slugParam }) slug: string,
    @Body({ schema: infoPageSchema }) body: InfoPageDto,
  ) {
    await this.admin.saveInfoPage(staff, slug, body);
  }

  @Post('settings/languages/:code')
  @Permissions('settings.manage')
  @UseInterceptors(languageUpload)
  uploadLanguagePack(
    @CurrentStaff() staff: StaffActor,
    @Param('code', { schema: languageParam }) code: string,
    @UploadedFile() file: UploadedDoc,
  ) {
    return this.admin.uploadLanguagePack(staff, code, file);
  }

  @Get('motivation')
  @Permissions('motivation.manage')
  motivation() {
    return this.admin.motivation();
  }

  // Badges are managed in BadgesModule: /admin/badges and /staff/badges.

  @Post('encouragement-messages')
  @Permissions('motivation.manage')
  @HttpCode(204)
  async addMessage(@CurrentStaff() staff: StaffActor, @Body({ schema: messageSchema }) body: z.infer<typeof messageSchema>) {
    await this.admin.addMessage(staff, body.text);
  }

  @Delete('encouragement-messages/:id')
  @Permissions('motivation.manage')
  @HttpCode(204)
  async removeMessage(@CurrentStaff() staff: StaffActor, @Param('id', { schema: idSchema }) id: string) {
    await this.admin.removeMessage(staff, id);
  }

  @Get('teacher-incentives')
  @Permissions('motivation.manage')
  listTeacherIncentives(@Query({ schema: listTeacherIncentivesSchema }) query: ListTeacherIncentivesDto) {
    return this.admin.listTeacherIncentives(query);
  }

  @Post('teacher-incentives')
  @Permissions('motivation.manage')
  createTeacherIncentive(@CurrentStaff() staff: StaffActor, @Body({ schema: createTeacherIncentiveSchema }) body: CreateTeacherIncentiveDto) {
    return this.admin.createTeacherIncentive(staff, body);
  }

  @Delete('teacher-incentives/:id')
  @Permissions('motivation.manage')
  @HttpCode(204)
  async cancelTeacherIncentive(@CurrentStaff() staff: StaffActor, @Param('id', { schema: idSchema }) id: string) {
    await this.admin.cancelTeacherIncentive(staff, id);
  }

  // Honoring a circle, with its certificates, is in CertificatesModule: /admin/circles/:id/honor.

  @Get('broadcasts')
  @Permissions('announcements.manage')
  listBroadcasts(@Query({ schema: listBroadcastsSchema }) query: ListBroadcastsDto) {
    return this.admin.listBroadcasts(query);
  }

  @Post('broadcasts')
  @Permissions('announcements.manage')
  createBroadcast(@CurrentStaff() staff: StaffActor, @Body({ schema: createBroadcastSchema }) body: CreateBroadcastDto) {
    return this.admin.createBroadcast(staff, body);
  }

  @Post('broadcasts/:id/end')
  @Permissions('announcements.manage')
  @HttpCode(204)
  async endAnnouncement(@CurrentStaff() staff: StaffActor, @Param('id', { schema: idSchema }) id: string) {
    await this.admin.endAnnouncement(staff, id);
  }

  @Delete('broadcasts/:id')
  @Permissions('announcements.manage')
  @HttpCode(204)
  async deleteAnnouncement(@CurrentStaff() staff: StaffActor, @Param('id', { schema: idSchema }) id: string) {
    await this.admin.deleteAnnouncement(staff, id);
  }
}
