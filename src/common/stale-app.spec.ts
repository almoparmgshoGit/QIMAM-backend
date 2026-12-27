import { describe, expect, it } from 'vitest';
import { isStaleApp, withReopenNotice } from './stale-app.js';

const STORE = 'qmm/6 CFNetwork/3896.200.61 Darwin/27.2.0';

describe('isStaleApp', () => {
  it('knows the copy built into the iPhone store release, until it runs an update', () => {
    expect(isStaleApp(STORE, undefined)).toBe(true);
    expect(isStaleApp(STORE, '1')).toBe(false);
  });

  it.each([
    'qmm/2 CFNetwork/3860.700.1 Darwin/25.6.0',
    'qmm/7 CFNetwork/3896.200.61 Darwin/27.2.0',
    'qmm/60 CFNetwork/3896.200.61 Darwin/27.2.0',
    'okhttp/4.12.0',
    'Mozilla/5.0 (iPhone; CPU iPhone OS 27_2 like Mac OS X)',
    undefined,
  ])('leaves %s alone', (agent) => {
    expect(isStaleApp(agent, undefined)).toBe(false);
  });
});

describe('withReopenNotice', () => {
  it('covers the app with no store link, and leaves the rest of the settings', () => {
    const config = { circleTimes: ['asr'], appUpdates: { minVersion: null, storeUrls: { android: 'a', ios: 'b' } } };
    expect(withReopenNotice(config)).toMatchObject({
      circleTimes: ['asr'],
      appUpdates: { ota: { enabled: true }, minVersion: '999.0.0', storeUrls: { android: 'a', ios: null } },
    });
    expect(config.appUpdates.minVersion).toBeNull();
  });
});
