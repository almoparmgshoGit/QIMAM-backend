import { Injectable } from '@nestjs/common';
import { restDayTasksOf } from '../program/rest-tasks.js';
import type { StaffActor } from '../auth/staff.decorators.js';
import { ApiError } from '../common/api-error.js';
import { programDate } from '../common/program-day.js';
import { ATTENDANCE_DAY } from '../common/staff-api.js';
import { SURAH_PAGES } from '../common/mushaf.js';
import { findSurah } from '../common/surahs.js';
import { AuditService } from '../prisma/audit.service.js';
import { PrismaService } from '../prisma/prisma.service.js';
import { NotificationsService } from '../program/notifications.service.js';
import { buildUnits, DAY_MS, unitLabel } from '../program/plan-engine.js';
import type { WirdPosition } from '../program/plan-position.schemas.js';
import { PlanService, type PositionRange } from '../program/plan.service.js';
import { SettingsService } from '../program/settings.service.js';
import { type StudentLeaveDto, StudentLeaveService } from '../program/student-leave.service.js';
import { examMax, ITEM_MAX, passMark } from '../program/stage-exam-scoring.js';
import { StageExamService } from '../program/stage-exam.service.js';
import { examLabel } from '../program/review-rules.js';
import { announcementStatus } from '../supervisor/supervisor-program.service.js';

const WEEKS_IN_CHART = 4;
const notFound = () => new ApiError(404, 'not_found');

/** A teacher's decisions on gates, skip requests and stage exams, always through their current circles. */
const taskTitles = (value: unknown) => new Map(restDayTasksOf(value).map(({ id, title }) => [id, title]));

@Injectable()
export class TeacherProgramService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly plans: PlanService,
    private readonly settings: SettingsService,
    private readonly audit: AuditService,
    private readonly notifications: NotificationsService,
    private readonly stageExams: StageExamService,
    private readonly leaves: StudentLeaveService,
  ) {}

  /** Only the gates that wait on her: an exam to score or a lesson to confirm. The rest pass by themselves. */
  async listGates(teacher: StaffActor) {
    const open = await this.prisma.surahGate.findMany({
      where: { status: 'PENDING', student: { memberships: { some: { leftAt: null, circle: { teacherId: teacher.id, archivedAt: null } } } } },
      orderBy: { openedOn: 'asc' },
      include: { student: { select: { fullName: true, trackTemplate: { select: { name: true } } } } },
    });
    const waiting = await this.plans.teacherGates(open);
    const reflections = await this.prisma.tadabburReflection.findMany({
      where: { OR: waiting.map(({ row }) => ({ studentId: row.studentId, surah: row.surah })) },
      select: { studentId: true, surah: true, body: true },
    });
    return waiting.map(({ row, described: gate }) => ({
      ...gate,
      studentName: row.student.fullName,
      track: row.student.trackTemplate?.name ?? null,
      /** What the student wrote about the lesson for this surah. Apart from `reflection`, the gate's condition. */
      reflectionText: reflections.find((row) => row.studentId === gate.studentId && row.surah === gate.surah)?.body ?? null,
    }));
  }

  async approveGate(teacher: StaffActor, gateId: string, score: number | null): Promise<void> {
    const gate = await this.ownGate(teacher, gateId);
    await this.plans.approveGate(teacher, gate, score);
    await this.notifications.send([gate.studentId], {
      type: 'EVALUATION',
      title: 'اعتُمدت البوابة',
      body: 'فُتحت {{لك|لكِ}} السورة التالية. بارك الله فيك.',
      dedupeKey: `gate-pass:${gate.id}`,
    });
  }

  async returnGate(teacher: StaffActor, gateId: string, note: string | null): Promise<void> {
    const gate = await this.ownGate(teacher, gateId);
    await this.plans.returnGate(teacher, gate, note);
    await this.notifications.send([gate.studentId], {
      type: 'EVALUATION',
      title: '{{أعاد معلمك|أعادت معلمتك}} البوابة',
      body: note ?? '{{أعد|أعيدي}} التغليف ثم الاختبار.',
    });
  }

  async confirmLesson(teacher: StaffActor, gateId: string): Promise<void> {
    const gate = await this.ownGate(teacher, gateId);
    // A teacher who saw the student there can confirm before the student has marked it.
    const now = new Date();
    await this.prisma.surahGate.updateMany({
      where: { id: gate.id, status: 'PENDING' },
      data: { lessonAttendedAt: gate.lessonAttendedAt ?? now, lessonConfirmedAt: now },
    });
    await this.audit.record(teacher, 'gate.lesson_confirm', { type: 'student', id: gate.studentId }, { surah: gate.surah });
    // The lesson may have been all that was left: without an exam, the gate opens now.
    await this.plans.settleGates([gate.studentId]);
  }

  /** The student goes back to attending, and hears why the gate didn't move. */
  async rejectLesson(teacher: StaffActor, gateId: string): Promise<void> {
    const gate = await this.ownGate(teacher, gateId);
    await this.prisma.surahGate.updateMany({
      where: { id: gate.id, status: 'PENDING' },
      data: { lessonAttendedAt: null, lessonConfirmedAt: null },
    });
    await this.notifications.send([gate.studentId], {
      type: 'EVALUATION',
      title: 'لم يتأكد حضورك لدرس التدبر',
      body: 'يرجى حضور الدرس المباشر ثم تأكيد ذلك من جديد.',
    });
    await this.audit.record(teacher, 'gate.lesson_reject', { type: 'student', id: gate.studentId }, { surah: gate.surah });
  }

  async listSkipRequests(teacher: StaffActor) {
    const requests = await this.prisma.skipRequest.findMany({
      where: { status: 'PENDING', student: this.inTeacherCircle(teacher.id) },
      orderBy: { createdAt: 'asc' },
      select: {
        id: true,
        surah: true,
        request: true,
        reason: true,
        createdAt: true,
        student: { select: { id: true, fullName: true, trackTemplate: { select: { name: true } } } },
      },
    });
    return requests.map(({ student, ...row }) => ({
      ...row,
      student: { id: student.id, name: student.fullName, track: student.trackTemplate?.name ?? null },
    }));
  }

  /** Approving a surah moves the student past it. Any other request is recorded for the teacher to act on. */
  async decideSkipRequest(teacher: StaffActor, id: string, approve: boolean): Promise<void> {
    const request = await this.prisma.skipRequest.findFirst({
      where: { id, status: 'PENDING', student: this.inTeacherCircle(teacher.id) },
      select: { id: true, studentId: true, surah: true, request: true },
    });
    if (!request) throw notFound();

    if (approve && request.surah) await this.plans.skipCurrentSurah(teacher, request.studentId, request.surah);

    const { count } = await this.prisma.skipRequest.updateMany({
      where: { id, status: 'PENDING' },
      data: { status: approve ? 'APPROVED' : 'REJECTED', decidedById: teacher.id, decidedAt: new Date() },
    });
    if (count !== 1) throw new ApiError(409, 'invalid_request_state');
    await this.audit.record(teacher, approve ? 'skip.approve' : 'skip.reject', { type: 'student', id: request.studentId }, { surah: request.surah });
    await this.notifications.send([request.studentId], {
      type: 'EVALUATION',
      title: approve ? '{{وافق معلمك|وافقت معلمتك}} على طلبك' : '{{اعتذر معلمك|اعتذرت معلمتك}} عن طلبك',
      body: request.request,
      dedupeKey: `request-decision:${request.id}`,
    });
  }

  /** What the teacher can do with the student's position: skip the current surah, or go back to an earlier one. */
  async planActions(teacher: StaffActor, studentId: string) {
    await this.memberOrThrow(teacher.id, studentId);
    const [summaries, rewindable] = await Promise.all([this.plans.summaries([studentId]), this.plans.rewindableSurahs(studentId)]);
    const summary = summaries.get(studentId);
    const current = summary && summary.status !== 'no_plan' && summary.status !== 'completed' ? summary.currentSurah : null;
    return {
      currentSurah: current && { surah: current, name: findSurah(current)?.name ?? null },
      rewindable: rewindable.map((surah) => ({ surah, name: findSurah(surah)?.name ?? null })),
    };
  }

  /** Approves passing the current surah, as an approved skip request would: its next surah opens. */
  async skipSurah(teacher: StaffActor, studentId: string): Promise<void> {
    const { currentSurah } = await this.planActions(teacher, studentId);
    if (!currentSurah) throw new ApiError(409, 'no_current_surah');
    await this.plans.skipCurrentSurah(teacher, studentId, currentSurah.surah);
    await this.audit.record(teacher, 'skip.approve', { type: 'student', id: studentId }, { surah: currentSurah.surah });
    await this.notifications.send([studentId], {
      type: 'EVALUATION',
      title: '{{اعتمد معلمك|اعتمدت معلمتك}} تجاوز السورة',
      body: `فُتحت {{لك|لكِ}} السورة التي بعد ${currentSurah.name ?? currentSurah.surah}.`,
    });
  }

  async rewind(teacher: StaffActor, studentId: string, surah: number): Promise<void> {
    await this.memberOrThrow(teacher.id, studentId);
    await this.plans.rewindToSurah(teacher, studentId, surah);
    await this.notifications.send([studentId], {
      type: 'EVALUATION',
      title: '{{أعادك معلمك|أعادتك معلمتك}} إلى سورة سابقة',
      body: `{{ابدأ|ابدئي}} من جديد من سورة ${findSurah(surah)?.name ?? surah} حتى تتقنها.`,
    });
  }

  async giveLeave(teacher: StaffActor, studentId: string, dto: StudentLeaveDto): Promise<{ id: string }> {
    await this.memberOrThrow(teacher.id, studentId);
    return this.leaves.give(teacher, studentId, dto, 'TEACHER');
  }

  async endLeave(teacher: StaffActor, studentId: string): Promise<void> {
    await this.memberOrThrow(teacher.id, studentId);
    await this.leaves.end(teacher, studentId, 'TEACHER');
  }

  async planPosition(teacher: StaffActor, studentId: string) {
    await this.memberOrThrow(teacher.id, studentId);
    return this.plans.ownPositionOptions(studentId);
  }

  async previewPlanPosition(teacher: StaffActor, studentId: string, surah: number, toAyah: number) {
    await this.memberOrThrow(teacher.id, studentId);
    return this.plans.previewOwnPosition(studentId, surah, toAyah);
  }

  /** Changes the student's wird as she can herself, and tells her where it now begins. */
  async setPlanPosition(teacher: StaffActor, studentId: string, range: PositionRange) {
    await this.memberOrThrow(teacher.id, studentId);
    const next = await this.plans.setPositionByTeacher(teacher, studentId, range);
    await this.notifications.send([studentId], {
      type: 'EVALUATION',
      title: '{{غيّر معلمك وردك|غيّرت معلمتك وردكِ}}',
      body: `${range.startsOn === 'today' ? 'وردك اليوم' : 'يبدأ وردك الجديد غدًا'}: سورة ${next.surahName}، الآيات ${next.fromAyah}-${next.toAyah}.`,
    });
    return next;
  }

  /** Sets the student's wird to a portion or a surah's consolidation, and tells her. */
  async setWird(teacher: StaffActor, studentId: string, wird: WirdPosition) {
    await this.memberOrThrow(teacher.id, studentId);
    const set = await this.plans.setWirdByTeacher(teacher, studentId, wird);
    const portion = set.kind === 'CONSOLIDATION' ? `تثبيت سورة ${set.surahName}` : `سورة ${set.surahName}، الآيات ${set.fromAyah}-${set.toAyah}`;
    await this.notifications.send([studentId], {
      type: 'EVALUATION',
      title: '{{غيّر معلمك وردك|غيّرت معلمتك وردكِ}}',
      body: `${wird.startsOn === 'today' ? 'وردك اليوم' : 'يبدأ وردك الجديد غدًا'}: ${portion}.`,
    });
    return set;
  }

  async recordStageExam(teacher: StaffActor, dto: { studentId: string; stage: number; surahs?: number; score: number }) {
    const rules = await this.settings.get('stageExam');
    // The number of surahs comes only from a page that counts 10 for each. Opened before the administration set a total,
    // its score is out of something else.
    if (rules.totalScore !== null && dto.surahs !== undefined) throw new ApiError(409, 'exam_total_changed');
    // Without the number of surahs or a set total, it is taken to the next whole ten.
    const maxScore = examMax(dto.surahs ?? Math.max(1, Math.ceil(dto.score / ITEM_MAX)), rules);
    if (dto.score > maxScore) throw new ApiError(400, 'score_above_total');
    const membership = await this.prisma.circleMembership.findFirst({
      where: { studentId: dto.studentId, leftAt: null, circle: { teacherId: teacher.id, archivedAt: null } },
      select: { circleId: true },
    });
    if (!membership) throw notFound();

    const exam = await this.prisma.stageExam.create({
      data: {
        studentId: dto.studentId,
        teacherId: teacher.id,
        circleId: membership.circleId,
        stage: dto.stage,
        score: dto.score,
        maxScore,
        passed: dto.score >= passMark(maxScore, rules),
      },
      select: { id: true, passed: true },
    });
    await this.audit.record(teacher, 'stage_exam.create', { type: 'student', id: dto.studentId }, { stage: dto.stage, score: dto.score, maxScore });
    if (exam.passed && dto.stage <= 7) await this.stageExams.settledByHand(dto.studentId, dto.stage);
    await this.stageExams.presentForExam(dto.studentId, programDate(), false);
    await this.notifications.send([dto.studentId], {
      type: 'EVALUATION',
      title: 'نتيجة الاختبار المرحلي',
      body: `المرحلة ${dto.stage}: ${dto.score} من ${maxScore} · ${exam.passed ? 'ناجحة' : '{{تحتاج|تحتاجين}} إلى إعادة الاختبار'}`,
      dedupeKey: `stage-exam:${exam.id}`,
    });
    return exam;
  }

  /** A result she entered by hand. A live exam's comes from its scoring sheet, so it isn't changed here. */
  private async ownHandExam(teacher: StaffActor, examId: string) {
    const exam = await this.prisma.stageExam.findFirst({
      where: { id: examId, teacherId: teacher.id },
      select: { id: true, studentId: true, stage: true, score: true, maxScore: true, passed: true, session: { select: { id: true } } },
    });
    if (!exam) throw notFound();
    if (exam.session) throw new ApiError(409, 'exam_result_from_sheet');
    return { ...exam, score: Number(exam.score), maxScore: Number(exam.maxScore) };
  }

  /** Corrects a result entered by hand. Whether it passes is decided again, by today's pass score. */
  async editStageExam(teacher: StaffActor, examId: string, dto: { surahs?: number; score: number }) {
    const exam = await this.ownHandExam(teacher, examId);
    const rules = await this.settings.get('stageExam');
    if (rules.totalScore !== null && dto.surahs !== undefined) throw new ApiError(409, 'exam_total_changed');
    const maxScore = dto.surahs === undefined ? exam.maxScore : examMax(dto.surahs, rules);
    if (dto.score > maxScore) throw new ApiError(400, 'score_above_total');
    const passed = dto.score >= passMark(maxScore, rules);
    if (dto.score === exam.score && maxScore === exam.maxScore && passed === exam.passed) return { id: exam.id, passed };

    await this.prisma.stageExam.update({ where: { id: exam.id }, data: { score: dto.score, maxScore, passed } });
    await this.audit.record(
      teacher,
      'stage_exam.update',
      { type: 'student', id: exam.studentId },
      { examId, stage: exam.stage, score: dto.score, maxScore, passed, before: { score: exam.score, maxScore: exam.maxScore, passed: exam.passed } },
    );
    if (passed && exam.stage <= 7) await this.stageExams.settledByHand(exam.studentId, exam.stage);
    await this.notifications.send([exam.studentId], {
      type: 'EVALUATION',
      title: 'تعديل نتيجة الاختبار المرحلي',
      body: `المرحلة ${exam.stage}: ${dto.score} من ${maxScore} · ${passed ? 'ناجحة' : '{{تحتاج|تحتاجين}} إلى إعادة الاختبار'}`,
    });
    return { id: exam.id, passed };
  }

  /** Removes a result entered by mistake, with the notice the student had of it. The audit log keeps what it was. */
  async deleteStageExam(teacher: StaffActor, examId: string): Promise<void> {
    const { studentId, stage, score, maxScore, passed } = await this.ownHandExam(teacher, examId);
    await this.prisma.$transaction([
      this.prisma.stageExam.deleteMany({ where: { id: examId } }),
      this.prisma.notification.deleteMany({ where: { userId: studentId, dedupeKey: `stage-exam:${examId}` } }),
    ]);
    await this.audit.record(teacher, 'stage_exam.delete', { type: 'student', id: studentId }, { examId, stage, score, maxScore, passed });
  }

  /** What this teacher recorded, newest first. A student who moved away stays here as history. */
  async listStageExams(teacher: StaffActor) {
    const [rows, { passScore, totalScore }] = await Promise.all([
      this.prisma.stageExam.findMany({
        where: { teacherId: teacher.id },
        orderBy: { createdAt: 'desc' },
        take: 100,
        select: { id: true, stage: true, finalKind: true, score: true, maxScore: true, passed: true, createdAt: true, session: { select: { id: true } }, student: { select: { id: true, fullName: true } } },
      }),
      this.settings.get('stageExam'),
    ]);
    return {
      passScore,
      /** What every exam is out of. Null counts 10 for each surah. */
      totalScore,
      items: rows.map(({ student, session, score, maxScore, ...row }) => ({ ...row, /** Entered by hand, so she may correct or delete it. */ byHand: session === null, label: examLabel(row.stage, row.finalKind), score: Number(score), maxScore: Number(maxScore), student: { id: student.id, name: student.fullName } })),
    };
  }

  /** The same reach a student has: everyone's, her supervisor's, the teacher's circles and their tracks. */
  async announcements(teacher: StaffActor) {
    const circles = await this.prisma.circle.findMany({
      where: { teacherId: teacher.id, archivedAt: null },
      select: { id: true, trackTemplateId: true },
    });
    const tracks = circles.flatMap(({ trackTemplateId }) => (trackTemplateId ? [trackTemplateId] : []));
    const items = await this.prisma.announcement.findMany({
      where: {
        kind: 'ANNOUNCEMENT',
        OR: [
          { scope: 'ALL' },
          { scope: 'SCOPE', supervisor: { supervisedTeachers: { some: { id: teacher.id } } } },
          { scope: 'CIRCLE', circleId: { in: circles.map(({ id }) => id) } },
          { scope: 'TRACK', trackTemplateId: { in: tracks } },
        ],
      },
      orderBy: { createdAt: 'desc' },
      take: 100,
      select: {
        id: true,
        title: true,
        body: true,
        scope: true,
        startsAt: true,
        endsAt: true,
        createdAt: true,
        circle: { select: { name: true } },
        track: { select: { name: true } },
      },
    });
    return items.map(({ circle, track, ...item }) => ({ ...item, audience: circle?.name ?? track?.name ?? null, status: announcementStatus(item) }));
  }

  /** The parts of a student's file the profile summary leaves out. */
  async studentRecord(teacher: StaffActor, studentId: string) {
    const membership = await this.prisma.circleMembership.findFirst({
      where: { studentId, leftAt: null, circle: { teacherId: teacher.id, archivedAt: null } },
      select: { circleId: true },
    });
    if (!membership) throw notFound();
    const { openRecord } = await this.settings.get('permissions');
    return this.recordOf(studentId, membership.circleId, !openRecord);
  }

  /**
   * Callers check access first. The tasks are those of the given circle, and with `onlyThatCircle`
   * the recitations, exams and attendance are too.
   */
  async recordOf(studentId: string, circleId: string | null, onlyThatCircle: boolean) {
    const circleLimit = onlyThatCircle && circleId ? { circleId } : {};

    const [plan, days, recitations, exams, attendance, tasks, companions] = await Promise.all([
      this.prisma.studentPlan.findUnique({
        where: { studentId },
        select: {
          surahOrder: true,
          pageRange: true,
          template: { select: { dailyUnit: true, dailyAyahs: true, restDayTasks: true } },
          logs: { orderBy: { doneOn: 'desc' }, take: 100, select: { unitIndex: true, source: true, doneOn: true } },
        },
      }),
      this.prisma.dayCompletion.findMany({ where: { studentId }, orderBy: { doneOn: 'desc' }, take: 60, select: { doneOn: true, kind: true, detail: true, taskIds: true } }),
      this.prisma.evaluation.findMany({
        where: { studentId, surah: { not: null }, ...circleLimit },
        orderBy: { createdAt: 'desc' },
        take: 100,
        select: { id: true, teacherId: true, title: true, score: true, maxScore: true, comment: true, segmentStatus: true, attendance: true, createdAt: true },
      }),
      this.prisma.stageExam.findMany({
        where: { studentId, ...circleLimit },
        orderBy: { createdAt: 'desc' },
        select: { id: true, stage: true, finalKind: true, score: true, maxScore: true, passed: true, createdAt: true },
      }),
      this.prisma.evaluation.findMany({
        where: { studentId, ...ATTENDANCE_DAY, ...circleLimit },
        orderBy: { attendanceOn: 'desc' },
        take: 60,
        select: { id: true, attendance: true, attendanceOn: true, title: true, createdAt: true },
      }),
      this.prisma.task.findMany({
        where: circleId ? { circleId, archivedAt: null, OR: [{ studentId: null }, { studentId }] } : { studentId, archivedAt: null },
        orderBy: { createdAt: 'desc' },
        take: 50,
        select: {
          id: true,
          title: true,
          recurrence: true,
          dueAt: true,
          completions: { where: { studentId }, orderBy: { dueOn: 'desc' }, take: 1, select: { dueOn: true } },
        },
      }),
      this.prisma.companionRecitation.findMany({
        where: { studentId, ...circleLimit },
        orderBy: { createdAt: 'desc' },
        take: 60,
        select: { id: true, companionName: true, surah: true, fromAyah: true, toAyah: true, doneOn: true },
      }),
    ]);

    const dailyUnit = plan?.template.dailyUnit;
    const units = dailyUnit ? buildUnits(dailyUnit, plan.surahOrder, plan.pageRange, plan.template.dailyAyahs) : [];
    const today = programDate().getTime();
    return {
      memorized: (plan?.logs ?? []).flatMap(({ unitIndex, source, doneOn }) => {
        const unit = units[unitIndex];
        return unit && dailyUnit ? [{ id: String(unitIndex), label: unitLabel(unit, dailyUnit), source, doneOn }] : [];
      }),
      // Each weekly review with the rest-day tasks she ticked, by their titles.
      days: days.map(({ taskIds, ...day }) => {
        const titles = taskTitles(plan?.template.restDayTasks);
        return { ...day, tasks: taskIds.flatMap((taskId) => titles.get(taskId) ?? []) };
      }),
      recitations: recitations.map(({ score, maxScore, comment, ...row }) => ({
        ...row,
        score: score === null ? null : Number(score),
        maxScore: Number(maxScore),
        note: comment,
      })),
      /** What she recited to a companion in place of her teacher, on her own word. */
      companions: companions.map(({ surah, fromAyah, toAyah, ...row }) => ({ ...row, title: `${findSurah(surah)?.name ?? surah} · ${fromAyah}-${toAyah}` })),
      stageExams: exams.map(({ score, maxScore, ...row }) => ({ ...row, label: examLabel(row.stage, row.finalKind), score: Number(score), maxScore: Number(maxScore) })),
      attendance,
      tasks: tasks.map(({ completions, ...task }) => {
        const last = completions[0]?.dueOn ?? null;
        return { ...task, lastDoneOn: last, done: last !== null && (task.recurrence !== 'DAILY' || last.getTime() === today) };
      }),
    };
  }

  /** Pages memorized per week over the last four weeks, by track, oldest first. */
  async weeklyPages(teacher: StaffActor) {
    const now = Date.now();
    const since = new Date(now - WEEKS_IN_CHART * 7 * DAY_MS);
    const plans = await this.prisma.studentPlan.findMany({
      where: { student: this.inTeacherCircle(teacher.id) },
      select: {
        surahOrder: true,
        pageRange: true,
        template: { select: { name: true, dailyUnit: true, dailyAyahs: true } },
        logs: { where: { doneOn: { gte: since } }, select: { doneOn: true, unitIndex: true } },
      },
    });

    const blankWeeks = () => Array.from({ length: WEEKS_IN_CHART }, () => 0);
    const result = new Map<string, number[]>();
    for (const plan of plans) {
      const weeks = result.get(plan.template.name) ?? blankWeeks();
      const dailyUnit = plan.template.dailyUnit;
      const units = dailyUnit ? buildUnits(dailyUnit, plan.surahOrder, plan.pageRange, plan.template.dailyAyahs) : [];
      for (const log of plan.logs) {
        const week = WEEKS_IN_CHART - 1 - Math.floor((now - log.doneOn.getTime()) / (7 * DAY_MS));
        if (week < 0 || week >= WEEKS_IN_CHART) continue;
        // A surah-by-surah unit is as long as the part of its surah in the plan.
        weeks[week] += units[log.unitIndex]?.pages ?? 0;
      }
      result.set(plan.template.name, weeks);
    }
    // Pages the teacher heard recited, counted by the mushaf pages each recitation covers.
    const heard = await this.prisma.evaluation.findMany({
      where: { teacherId: teacher.id, surah: { not: null }, score: { not: null }, createdAt: { gte: since } },
      select: {
        surah: true,
        fromAyah: true,
        toAyah: true,
        createdAt: true,
        student: { select: { trackTemplate: { select: { name: true } } } },
      },
    });
    const reviewed = new Map<string, number[]>();
    for (const row of heard) {
      const track = row.student.trackTemplate?.name;
      const week = WEEKS_IN_CHART - 1 - Math.floor((now - row.createdAt.getTime()) / (7 * DAY_MS));
      if (!track || week < 0 || week >= WEEKS_IN_CHART) continue;
      const pages = (SURAH_PAGES[row.surah ?? 0] ?? []).filter(([, first, , last]) => first <= (row.toAyah ?? 0) && last >= (row.fromAyah ?? 0)).length;
      const weeks = reviewed.get(track) ?? blankWeeks();
      weeks[week] += pages;
      reviewed.set(track, weeks);
    }

    return [...new Set([...result.keys(), ...reviewed.keys()])].map((track) => ({
      track,
      memorized: result.get(track) ?? blankWeeks(),
      reviewed: reviewed.get(track) ?? blankWeeks(),
    }));
  }

  private async memberOrThrow(teacherId: string, studentId: string): Promise<void> {
    const member = await this.prisma.circleMembership.findFirst({
      where: { studentId, leftAt: null, circle: { teacherId, archivedAt: null } },
      select: { id: true },
    });
    if (!member) throw notFound();
  }

  private inTeacherCircle(teacherId: string) {
    return { memberships: { some: { leftAt: null, circle: { teacherId, archivedAt: null } } } };
  }

  private async ownGate(teacher: StaffActor, gateId: string) {
    const gate = await this.prisma.surahGate.findFirst({
      where: { id: gateId, status: 'PENDING', student: this.inTeacherCircle(teacher.id) },
    });
    if (!gate) throw notFound();
    return gate;
  }
}
