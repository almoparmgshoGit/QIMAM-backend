import { Injectable } from '@nestjs/common';
import { ApiError } from '../common/api-error.js';
import { LiveKitService } from '../lessons/livekit.service.js';
import { PrismaService } from '../prisma/prisma.service.js';

/** Only a correction session with no one student, which is for the whole circle, has this room. */
const GROUP_SESSION = { kind: 'CORRECTION', studentId: null } as const;

/**
 * A teacher's correction session for her whole circle, as one group voice room on LiveKit: everyone hears everyone,
 * with microphones open as in a call. The teacher runs it and may turn a student's microphone off or send her out.
 * The direct call in `VoiceService` carries two people only, which is why this room is on the media server.
 * Nothing is recorded, and neither is attendance.
 */
@Injectable()
export class CircleVoiceService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly livekit: LiveKitService,
  ) {}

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

  /** For a student still in the circle the session is for. */
  async ticketForStudent(studentId: string, sessionId: string) {
    const session = await this.prisma.liveSession.findFirst({
      where: { id: sessionId, ...GROUP_SESSION, circle: { memberships: { some: { studentId, leftAt: null } } } },
      select: { status: true },
    });
    if (!session) throw new ApiError(404, 'not_found');
    if (session.status !== 'IN_PROGRESS') throw new ApiError(409, 'session_not_live');
    const student = await this.prisma.user.findUniqueOrThrow({ where: { id: studentId }, select: { fullName: true } });
    return this.livekit.ticket(
      LiveKitService.circleRoomName(sessionId),
      { id: studentId, name: student.fullName, role: 'STUDENT' },
      { open: true },
    );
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
