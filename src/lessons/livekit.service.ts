import { Injectable, Logger } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { AccessToken, RoomServiceClient, TrackSource } from 'livekit-server-sdk';
import { ApiError } from '../common/api-error.js';

/** What a person is in a lesson's room. Hosts run it; students listen until they are let speak. */
export type RoomRole = 'SHEIKH' | 'HOST' | 'STUDENT';

/** A ticket outlives the lesson's longest stretch, so nobody drops out mid-lesson. */
const TICKET_TTL = '6h';

const SPEAKING = { canPublish: true, canPublishSources: [TrackSource.MICROPHONE], canSubscribe: true, canPublishData: true, canUpdateMetadata: true };
const LISTENING = { canPublish: false, canPublishSources: [], canSubscribe: true, canPublishData: true, canUpdateMetadata: true };

/**
 * The group voice rooms on the self-hosted LiveKit server. No audio reaches this API: it only hands out tickets
 * and tells the media server who may speak.
 */
@Injectable()
export class LiveKitService {
  private readonly logger = new Logger(LiveKitService.name);
  private readonly url?: string;
  private readonly apiKey?: string;
  private readonly apiSecret?: string;
  private readonly rooms?: RoomServiceClient;

  constructor(config: ConfigService) {
    this.url = config.get<string>('LIVEKIT_URL');
    this.apiKey = config.get<string>('LIVEKIT_API_KEY');
    this.apiSecret = config.get<string>('LIVEKIT_API_SECRET');
    if (this.apiKey && this.apiSecret) {
      this.rooms = new RoomServiceClient(config.getOrThrow<string>('LIVEKIT_API_URL'), this.apiKey, this.apiSecret);
    }
  }

  get enabled(): boolean {
    return Boolean(this.url && this.rooms);
  }

  static roomName(lessonId: string): string {
    return `tadabbur-${lessonId}`;
  }

  /** Students enter without a microphone. Raising a hand is an attribute they set on themselves. */
  async ticket(lessonId: string, person: { id: string; name: string; role: RoomRole }): Promise<{ url: string; token: string }> {
    if (!this.url || !this.apiKey || !this.apiSecret) throw new ApiError(503, 'voice_rooms_unavailable');
    const host = person.role !== 'STUDENT';
    const token = new AccessToken(this.apiKey, this.apiSecret, {
      identity: person.id,
      name: person.name,
      ttl: TICKET_TTL,
      attributes: { role: person.role },
    });
    token.addGrant({
      room: LiveKitService.roomName(lessonId),
      roomJoin: true,
      ...(host ? SPEAKING : LISTENING),
    });
    return { url: this.url, token: await token.toJwt() };
  }

  /** Lets a student speak, or takes her microphone away. Taking it unpublishes her track at once. */
  async setSpeaking(lessonId: string, identity: string, speaking: boolean): Promise<void> {
    await this.call(() =>
      this.rooms!.updateParticipant(LiveKitService.roomName(lessonId), identity, {
        permission: speaking ? SPEAKING : LISTENING,
        // Her hand comes down either way: she was answered.
        attributes: { hand: '' },
      }),
    );
  }

  async lowerHand(lessonId: string, identity: string): Promise<void> {
    await this.call(() => this.rooms!.updateParticipant(LiveKitService.roomName(lessonId), identity, { attributes: { hand: '' } }));
  }

  /** The identities of the students in the room now. */
  async studentsInRoom(lessonId: string): Promise<string[]> {
    const people = await this.tryCall(() => this.rooms!.listParticipants(LiveKitService.roomName(lessonId)), []);
    return people.filter((person) => (person.attributes?.role ?? 'STUDENT') === 'STUDENT').map((person) => person.identity);
  }

  async remove(lessonId: string, identity: string): Promise<void> {
    await this.call(() => this.rooms!.removeParticipant(LiveKitService.roomName(lessonId), identity));
  }

  /** Ends the room for everyone in it. */
  async close(lessonId: string): Promise<void> {
    await this.tryCall(() => this.rooms!.deleteRoom(LiveKitService.roomName(lessonId)), undefined);
  }

  /** A person who already left is reported as such; any other failure as the media server's. */
  private async call<T>(run: () => Promise<T>): Promise<T> {
    if (!this.rooms) throw new ApiError(503, 'voice_rooms_unavailable');
    try {
      return await run();
    } catch (error) {
      if (isNotFound(error)) throw new ApiError(404, 'not_in_room');
      this.logger.error(`LiveKit call failed: ${(error as Error)?.message}`);
      throw new ApiError(502, 'voice_room_error');
    }
  }

  /** For what may quietly fail, such as a room nobody opened yet. */
  private async tryCall<T>(run: () => Promise<T>, fallback: T): Promise<T> {
    if (!this.rooms) return fallback;
    try {
      return await run();
    } catch (error) {
      if (!isNotFound(error)) this.logger.warn(`LiveKit call failed: ${(error as Error)?.message}`);
      return fallback;
    }
  }
}

const isNotFound = (error: unknown) => /not.?found|does not exist/i.test(String((error as Error)?.message));
