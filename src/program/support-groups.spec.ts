import { describe, expect, it } from 'vitest';
import { contactMethodsSettingsSchema, supportGroupSchema } from './settings.service.js';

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

describe('contact methods', () => {
  const stored = (value: string) => contactMethodsSettingsSchema.safeParse({ items: [{ id: 'a', title: 'دعم', value }] }).data?.items[0].value;

  it('take a WhatsApp number, a Telegram username, or any link', () => {
    expect(stored('0503334444')).toBe('+966503334444');
    expect(stored('https://wa.me/message/ABC')).toBe('https://wa.me/message/ABC');
    expect(stored('https://t.me/+AbC123')).toBe('https://t.me/+AbC123');
    expect(stored('https://www.instagram.com/qimam')).toBe('https://www.instagram.com/qimam');
    expect(stored('@Track_Lead')).toBe('https://t.me/Track_Lead');
  });

  it('refuse anything else', () => {
    for (const value of ['http://t.me/lead', 'https://lead', 'https://lead@example.com', 'lead@example.com', '@ab', '@name/x', 'lead', 'javascript:alert(1)']) {
      expect(stored(value)).toBeUndefined();
    }
  });
});
