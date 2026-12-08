import { Module } from '@nestjs/common';
import { LiveKitModule } from '../lessons/livekit.module.js';
import { CircleVoiceService } from './circle-voice.service.js';
import { VoiceGateway } from './voice.gateway.js';
import { VoiceService } from './voice.service.js';

@Module({
  imports: [LiveKitModule],
  providers: [VoiceService, VoiceGateway, CircleVoiceService],
  exports: [VoiceService, CircleVoiceService],
})
export class VoiceModule {}
