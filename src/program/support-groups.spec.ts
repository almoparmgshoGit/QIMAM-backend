import { describe, expect, it } from 'vitest';
import { supportGroupSchema } from './settings.service.js';

const group = (platform: 'WHATSAPP' | 'TELEGRAM', url: string) => ({ id: 'g1', platform, title: 'دعم', description: null, url });

describe('supportGroupSchema', () => {
  it('accepts invite links that match their platform', () => {
    expect(supportGroupSchema.safeParse(group('WHATSAPP', 'https://chat.whatsapp.com/AbC123')).success).toBe(true);
    expect(supportGroupSchema.safeParse(group('WHATSAPP', 'https://whatsapp.com/channel/0029Va')).success).toBe(true);
    expect(supportGroupSchema.safeParse(group('TELEGRAM', 'https://t.me/+AbC123')).success).toBe(true);
  });

  it('refuses a link of another platform, another site, or plain http', () => {
    expect(supportGroupSchema.safeParse(group('TELEGRAM', 'https://chat.whatsapp.com/AbC123')).success).toBe(false);
    expect(supportGroupSchema.safeParse(group('WHATSAPP', 'https://evil.example/chat.whatsapp.com')).success).toBe(false);
    expect(supportGroupSchema.safeParse(group('TELEGRAM', 'http://t.me/qimam')).success).toBe(false);
  });
});
