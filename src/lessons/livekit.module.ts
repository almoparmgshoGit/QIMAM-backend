import { Module } from '@nestjs/common';
import { LiveKitService } from './livekit.service.js';

/** The self-hosted LiveKit server, shared by the tadabbur lessons and the circles' group sessions. */
@Module({
  providers: [LiveKitService],
  exports: [LiveKitService],
})
export class LiveKitModule {}
