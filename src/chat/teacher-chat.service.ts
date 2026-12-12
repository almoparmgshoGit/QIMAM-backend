import { Injectable } from '@nestjs/common';
import { ApiError } from '../common/api-error.js';
import { teacherChatKey } from '../common/support-keys.js';
import { PrismaService } from '../prisma/prisma.service.js';
import { NotificationsService } from '../program/notifications.service.js';
import { SettingsService } from '../program/settings.service.js';

// A student and her circle's teacher write to each other inside the app. One conversation per student and teacher,
// kept when she leaves the circle, though only the teacher of her current circle can be written to.

/** The newest messages a conversation returns. Older ones stay stored. */
const THREAD_LIMIT = 200;
const PREVIEW_LENGTH = 120;

const messageSelect = { id: true, body: true, fromTeacher: true, createdAt: true } as const;

@Injectable()
export class TeacherChatService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly notifications: NotificationsService,
    private readonly settings: SettingsService,
  ) {}

  /** Whether the administration has messaging turned on. On unless turned off. */
  async enabled(): Promise<boolean> {
    return (await this.settings.get('features')).teacherChat !== false;
  }

  private async assertEnabled(): Promise<void> {
    if (!(await this.enabled())) throw new ApiError(409, 'teacher_chat_disabled');
  }

  /** The teacher of the student's current circle, or null when she has none. */
  private async currentTeacher(studentId: string) {
    const membership = await this.prisma.circleMembership.findFirst({
      where: { studentId, leftAt: null, circle: { teacherId: { not: null }, archivedAt: null } },
      orderBy: { joinedAt: 'desc' },
      select: { circle: { select: { name: true, teacher: { select: { id: true, fullName: true, status: true } } } } },
    });
    const teacher = membership?.circle.teacher;
    return teacher && teacher.status === 'ACTIVE' ? { id: teacher.id, name: teacher.fullName, circleName: membership.circle.name } : null;
  }

  // ---------- The student's side ----------

  /** Her conversation with her circle's teacher, newest last, marked read. */
  async forStudent(studentId: string) {
    const enabled = await this.enabled();
    const teacher = await this.currentTeacher(studentId);
    if (!enabled || !teacher) return { enabled, teacher, messages: [] };
    const chat = await this.prisma.teacherChat.findUnique({ where: { studentId_teacherId: { studentId, teacherId: teacher.id } }, select: { id: true, studentUnread: true } });
    if (!chat) return { enabled, teacher, messages: [] };
    const messages = await this.thread(chat.id);
    if (chat.studentUnread > 0) await this.prisma.teacherChat.update({ where: { id: chat.id }, data: { studentUnread: 0 } });
    return { enabled, teacher, messages: messages.map(({ fromTeacher, ...message }) => ({ ...message, mine: !fromTeacher })) };
  }

  /** How many of her teacher's messages she hasn't read, for the badge on the button. */
  async studentUnread(studentId: string): Promise<{ unread: number }> {
    const teacher = await this.currentTeacher(studentId);
    if (!teacher) return { unread: 0 };
    const chat = await this.prisma.teacherChat.findUnique({ where: { studentId_teacherId: { studentId, teacherId: teacher.id } }, select: { studentUnread: true } });
    return { unread: chat?.studentUnread ?? 0 };
  }

  async sendFromStudent(studentId: string, body: string) {
    await this.assertEnabled();
    const teacher = await this.currentTeacher(studentId);
    if (!teacher) throw new ApiError(409, 'no_circle_teacher');
    const student = await this.prisma.user.findUniqueOrThrow({ where: { id: studentId }, select: { fullName: true } });
    const { chatId, message } = await this.append(studentId, teacher.id, studentId, false, body);
    await this.notifications.send([teacher.id], {
      type: 'GENERAL',
      title: `رسالة من ${student.fullName}`,
      body: preview(body),
      dedupeKey: teacherChatKey(chatId, message.id),
    });
    return { ...withoutSide(message), mine: true };
  }

  // ---------- The teacher's side ----------

  /** Every student now in her circles, those who wrote last first, with their unread messages. */
  async listForTeacher(teacherId: string) {
    const memberships = await this.prisma.circleMembership.findMany({
      where: { leftAt: null, circle: { teacherId, archivedAt: null }, student: { status: 'ACTIVE' } },
      select: { studentId: true, student: { select: { fullName: true } }, circle: { select: { id: true, name: true } } },
    });
    const studentIds = memberships.map(({ studentId }) => studentId);
    const chats = await this.prisma.teacherChat.findMany({
      where: { teacherId, studentId: { in: studentIds } },
      select: {
        id: true,
        studentId: true,
        teacherUnread: true,
        lastMessageAt: true,
        messages: { orderBy: { createdAt: 'desc' }, take: 1, select: { body: true, fromTeacher: true } },
      },
    });
    const chatOf = new Map(chats.map((chat) => [chat.studentId, chat]));
    const rows = memberships.map(({ studentId, student, circle }) => {
      const chat = chatOf.get(studentId);
      const last = chat?.messages[0];
      return {
        studentId,
        studentName: student.fullName,
        circleId: circle.id,
        circleName: circle.name,
        unread: chat?.teacherUnread ?? 0,
        lastMessage: last ? { body: preview(last.body), mine: last.fromTeacher } : null,
        lastMessageAt: last ? chat!.lastMessageAt : null,
      };
    });
    rows.sort((a, b) => (b.lastMessageAt?.getTime() ?? 0) - (a.lastMessageAt?.getTime() ?? 0) || a.studentName.localeCompare(b.studentName, 'ar'));
    return { enabled: await this.enabled(), unread: rows.reduce((sum, row) => sum + row.unread, 0), students: rows };
  }

  /** Her conversation with one of her students, marked read. */
  async threadForTeacher(teacherId: string, studentId: string) {
    const student = await this.assertTeachersStudent(teacherId, studentId);
    const chat = await this.prisma.teacherChat.findUnique({ where: { studentId_teacherId: { studentId, teacherId } }, select: { id: true, teacherUnread: true } });
    const messages = chat ? await this.thread(chat.id) : [];
    if (chat && chat.teacherUnread > 0) await this.prisma.teacherChat.update({ where: { id: chat.id }, data: { teacherUnread: 0 } });
    return { enabled: await this.enabled(), student, messages: messages.map(({ fromTeacher, ...message }) => ({ ...message, mine: fromTeacher })) };
  }

  async sendFromTeacher(teacherId: string, studentId: string, body: string) {
    await this.assertEnabled();
    await this.assertTeachersStudent(teacherId, studentId);
    const teacher = await this.prisma.user.findUniqueOrThrow({ where: { id: teacherId }, select: { fullName: true } });
    const { chatId, message } = await this.append(studentId, teacherId, teacherId, true, body);
    await this.notifications.send([studentId], {
      type: 'GENERAL',
      title: `رسالة من ${teacher.fullName}`,
      body: preview(body),
      dedupeKey: teacherChatKey(chatId, message.id),
    });
    return { ...withoutSide(message), mine: true };
  }

  /** The student, when she is now in one of the teacher's circles. */
  private async assertTeachersStudent(teacherId: string, studentId: string) {
    const membership = await this.prisma.circleMembership.findFirst({
      where: { studentId, leftAt: null, circle: { teacherId, archivedAt: null } },
      select: { student: { select: { id: true, fullName: true } }, circle: { select: { name: true } } },
    });
    if (!membership) throw new ApiError(404, 'not_found');
    return { id: membership.student.id, name: membership.student.fullName, circleName: membership.circle.name };
  }

  // ---------- Shared ----------

  private async thread(chatId: string) {
    const newest = await this.prisma.teacherChatMessage.findMany({ where: { chatId }, orderBy: { createdAt: 'desc' }, take: THREAD_LIMIT, select: messageSelect });
    return newest.reverse();
  }

  /** Adds the message and counts it unread for the other side, in one transaction. */
  private async append(studentId: string, teacherId: string, authorId: string, fromTeacher: boolean, body: string) {
    return this.prisma.$transaction(async (tx) => {
      const now = new Date();
      const chat = await tx.teacherChat.upsert({
        where: { studentId_teacherId: { studentId, teacherId } },
        create: { studentId, teacherId, lastMessageAt: now, ...(fromTeacher ? { studentUnread: 1 } : { teacherUnread: 1 }) },
        update: { lastMessageAt: now, ...(fromTeacher ? { studentUnread: { increment: 1 } } : { teacherUnread: { increment: 1 } }) },
        select: { id: true },
      });
      const message = await tx.teacherChatMessage.create({ data: { chatId: chat.id, authorId, fromTeacher, body, createdAt: now }, select: messageSelect });
      return { chatId: chat.id, message };
    });
  }
}

const preview = (body: string) => (body.length > PREVIEW_LENGTH ? `${body.slice(0, PREVIEW_LENGTH)}…` : body);
const withoutSide = ({ fromTeacher: _side, ...message }: { id: string; body: string; fromTeacher: boolean; createdAt: Date }) => message;
