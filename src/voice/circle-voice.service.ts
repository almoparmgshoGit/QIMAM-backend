import { randomBytes } from 'node:crypto';
import { Injectable } from '@nestjs/common';
import { ApiError } from '../common/api-error.js';
import { correctionStateOf } from '../common/correction-queue.js';
import type { Prisma } from '../generated/prisma/client.js';
import { LiveKitService } from '../lessons/livekit.service.js';
import { PrismaService } from '../prisma/prisma.service.js';

/**
 * Only a session for the whole circle with no queue has this room: a correction session with no one student, and
 * an isma session whose students all come in together (GROUP).
 */
const GROUP_SESSION = {
  OR: [
    { kind: 'CORRECTION', studentId: null },
    { kind: 'ISMA', entryMode: 'GROUP' },
  ],
} satisfies Prisma.LiveSessionWhereInput;

/**
 * A teacher's correction session for her whole circle, as one group voice room on LiveKit: everyone hears everyone,
 * with microphones open as in a call. The teacher runs it and may turn a student's microphone off or send her out.
 * The direct call in `VoiceService` carries two people only, which is why this room is on the media server.
 * No audio is recorded. Coming in records the day's attendance (TeacherService); an isma session also keeps its own (IsmaService).
 */
@Injectable()
export class CircleVoiceService {
  private readonly joinListeners: ((sessionId: string, studentId: string) => void)[] = [];

  constructor(
    private readonly prisma: PrismaService,
    private readonly livekit: LiveKitService,
  ) {}

  /** Told each time a student is let into a live room, as the day's attendance is, to record her present. */
  onStudentJoined(listener: (sessionId: string, studentId: string) => void): void {
    this.joinListeners.push(listener);
  }

  async ticketForTeacher(teacherId: string, sessionId: string) {
    const session = await this.prisma.liveSession.findFirst({
      where: { id: sessionId, teacherId, ...GROUP_SESSION },
      select: { status: true, teacher: { select: { fullName: true } } },
    });
    if (!session) throw new ApiError(404, 'not_found');
    if (session.status !== 'IN_PROGRESS') throw new ApiError(409, 'session_not_live');
    return this.livekit.ticket(LiveKitService.circleRoomName(sessionId), {
      id: teacherId,
      name: session.teacher?.fullName ?? '',
      role: 'HOST',
    });
  }

  /**
   * Anyone in a public lesson: no account, a name only. They come in listening and raise a hand, and the teacher
   * opens the microphone of whoever she lets speak. 32 characters, as the room's teacher routes take.
   */
  async ticketForGuest(sessionId: string, name: string) {
    const identity = `guest_${randomBytes(20).toString('base64url').slice(0, 26)}`;
    return this.livekit.ticket(LiveKitService.circleRoomName(sessionId), { id: identity, name, role: 'STUDENT' });
  }

  /** Lets someone in the room speak, or takes the microphone back. Either way a raised hand comes down. */
  async setSpeaking(teacherId: string, sessionId: string, identity: string, speaking: boolean): Promise<void> {
    await this.liveOrThrow(teacherId, sessionId);
    await this.livekit.setSpeaking(LiveKitService.circleRoomName(sessionId), identity, speaking);
  }

  /** For a student still in the circle the session is for, or in a correction teacher's session. */
  async ticketForStudent(studentId: string, sessionId: string) {
    const session = await this.prisma.liveSession.findFirst({
      where: {
        id: sessionId,
        ...GROUP_SESSION,
        AND: [
          {
            OR: [
              { circle: { memberships: { some: { studentId, leftAt: null } } } },
              { kind: 'CORRECTION', correctionMode: { not: null }, correctionTurns: { some: { studentId } } },
            ],
          },
        ],
      },
      select: { status: true, kind: true, correctionMode: true },
    });
    if (!session) throw new ApiError(404, 'not_found');
    if (session.status !== 'IN_PROGRESS') throw new ApiError(409, 'session_not_live');
    // A correction teacher's session lets her speak only on her turn, or her circle's, and tells her where she stands.
    if (session.kind === 'CORRECTION' && session.correctionMode) {
      await this.prisma.correctionTurn.updateMany({ where: { sessionId, studentId, joinedAt: null }, data: { joinedAt: new Date() } });
      const state = await this.correctionState(sessionId, studentId);
      for (const listener of this.joinListeners) listener(sessionId, studentId);
      const student = await this.prisma.user.findUniqueOrThrow({ where: { id: studentId }, select: { fullName: true } });
      return this.livekit.ticket(
        LiveKitService.circleRoomName(sessionId),
        { id: studentId, name: student.fullName, role: 'STUDENT' },
        { open: state?.speaking ?? false, attributes: { queue: JSON.stringify(state) } },
      );
    }
    // In an isma, coming in is what marks her present when the session ends, if the teacher marks nothing.
    if (session.kind === 'ISMA') {
      await this.prisma.ismaTurn.updateMany({ where: { sessionId, studentId, joinedAt: null }, data: { joinedAt: new Date() } });
      // One who joined the circle after the session began has no turn yet: she gets one at the end, already in.
      if ((await this.prisma.ismaTurn.count({ where: { sessionId, studentId } })) === 0) {
        const last = await this.prisma.ismaTurn.aggregate({ where: { sessionId }, _max: { position: true } });
        await this.prisma.ismaTurn.createMany({
          data: [{ sessionId, studentId, position: (last._max.position ?? 0) + 1, joinedAt: new Date() }],
          skipDuplicates: true,
        });
      }
    }
    for (const listener of this.joinListeners) listener(sessionId, studentId);
    const student = await this.prisma.user.findUniqueOrThrow({ where: { id: studentId }, select: { fullName: true } });
    return this.livekit.ticket(
      LiveKitService.circleRoomName(sessionId),
      { id: studentId, name: student.fullName, role: 'STUDENT' },
      { open: true },
    );
  }

  /**
   * After the queue of a correction session moved: each student in the room now may speak or not, and learns where
   * she stands. One who left in the meantime is passed over.
   */
  async syncCorrection(sessionId: string): Promise<void> {
    const room = LiveKitService.circleRoomName(sessionId);
    const present = await this.livekit.studentsInRoom(room);
    if (present.length === 0) return;
    const { mode, turns, circles } = await this.correctionQueue(sessionId);
    if (!mode) return;
    await Promise.all(
      present.map((studentId) => {
        const state = correctionStateOf(mode, turns, circles, studentId);
        return this.livekit.setTurn(room, studentId, state?.speaking ?? false, JSON.stringify(state)).catch(() => undefined);
      }),
    );
  }

  private async correctionState(sessionId: string, studentId: string) {
    const { mode, turns, circles } = await this.correctionQueue(sessionId);
    return mode ? correctionStateOf(mode, turns, circles, studentId) : null;
  }

  private async correctionQueue(sessionId: string) {
    const [session, turns, circles] = await Promise.all([
      this.prisma.liveSession.findUniqueOrThrow({ where: { id: sessionId }, select: { correctionMode: true } }),
      this.prisma.correctionTurn.findMany({ where: { sessionId }, select: { studentId: true, circleId: true, position: true, status: true } }),
      this.prisma.correctionCircle.findMany({ where: { sessionId }, select: { circleId: true, position: true, status: true } }),
    ]);
    return { mode: session.correctionMode, turns, circles };
  }

  /** She may turn it back on, as in any call. */
  async mute(teacherId: string, sessionId: string, studentId: string): Promise<void> {
    await this.liveOrThrow(teacherId, sessionId);
    await this.livekit.muteMicrophone(LiveKitService.circleRoomName(sessionId), studentId);
  }

  async muteAll(teacherId: string, sessionId: string): Promise<void> {
    await this.liveOrThrow(teacherId, sessionId);
    const room = LiveKitService.circleRoomName(sessionId);
    const students = await this.livekit.studentsInRoom(room);
    await Promise.all(students.map((studentId) => this.livekit.muteMicrophone(room, studentId).catch(() => undefined)));
  }

  /** Sends her out of the room. Her ticket still lets her back in while the session runs. */
  async remove(teacherId: string, sessionId: string, studentId: string): Promise<void> {
    await this.liveOrThrow(teacherId, sessionId);
    await this.livekit.remove(LiveKitService.circleRoomName(sessionId), studentId);
  }

  /** The students in the room now. */
  async present(sessionId: string): Promise<Set<string>> {
    return new Set(await this.livekit.studentsInRoom(LiveKitService.circleRoomName(sessionId)));
  }

  /** Ends the room for everyone in it, when the session ends. A session that never had one is left alone. */
  async close(sessionId: string): Promise<void> {
    await this.livekit.close(LiveKitService.circleRoomName(sessionId));
  }

  private async liveOrThrow(teacherId: string, sessionId: string): Promise<void> {
    const session = await this.prisma.liveSession.findFirst({
      where: { id: sessionId, teacherId, ...GROUP_SESSION },
      select: { status: true },
    });
    if (!session) throw new ApiError(404, 'not_found');
    if (session.status !== 'IN_PROGRESS') throw new ApiError(409, 'session_not_live');
  }
}
