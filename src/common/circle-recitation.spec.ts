import { describe, expect, it } from 'vitest';
import { circleTakesLiveRecitation, studentTakesLiveRecitation, withOwnRecording } from './circle-recitation.js';
import { effectiveRecitationMode } from '../program/plan-engine.js';

type Mode = 'LIVE' | 'RECORDING' | 'BOTH';

/** A circle with its own mode, its track's and its teacher's section. */
const own = (recitationMode: Mode | null, hasRecitation = true, trackMode: Mode | null = 'LIVE', section: 'MEN' | 'WOMEN' | null = 'WOMEN') => ({
  hasRecitation,
  recitationMode,
  trackTemplate: trackMode ? { recitationMode: trackMode } : null,
  teacher: { section },
});

describe('circle recitation', () => {
  it('closes voice sessions to a circle without isma or set to recordings only', () => {
    expect(circleTakesLiveRecitation(own(null), false)).toBe(true);
    expect(circleTakesLiveRecitation(own('LIVE'), false)).toBe(true);
    expect(circleTakesLiveRecitation(own('BOTH'), false)).toBe(true);
    expect(circleTakesLiveRecitation(own('RECORDING'), false)).toBe(false);
    expect(circleTakesLiveRecitation(own('LIVE', false), false)).toBe(false);
  });

  it('keeps isma open to circles of a recorded track while the administration allows it', () => {
    expect(circleTakesLiveRecitation(own(null, true, 'RECORDING'), false)).toBe(true);
    expect(circleTakesLiveRecitation(own(null, true, 'BOTH', 'MEN'), false)).toBe(true);
  });

  it('closes every circle reciting by recording when the administration blocks them', () => {
    // By its track.
    expect(circleTakesLiveRecitation(own(null, true, 'RECORDING'), true)).toBe(false);
    // By its own mode.
    expect(circleTakesLiveRecitation(own('RECORDING', true, 'LIVE'), true)).toBe(false);
    // A men's circle reciting both ways sends recordings.
    expect(circleTakesLiveRecitation(own(null, true, 'BOTH', 'MEN'), true)).toBe(false);
    expect(circleTakesLiveRecitation(own(null, true, 'RECORDING', 'MEN'), true)).toBe(false);
    // Circles that recite online stay open.
    expect(circleTakesLiveRecitation(own(null, true, 'LIVE'), true)).toBe(true);
    expect(circleTakesLiveRecitation(own(null, true, 'BOTH'), true)).toBe(true);
    expect(circleTakesLiveRecitation(own('LIVE', true, 'RECORDING'), true)).toBe(true);
    // A circle with no track recites online.
    expect(circleTakesLiveRecitation(own(null, true, null), true)).toBe(true);
  });

  it('gives a student a voice session only where she recites online', () => {
    expect(studentTakesLiveRecitation('WOMEN', 'LIVE', own(null), false)).toBe(true);
    expect(studentTakesLiveRecitation('WOMEN', 'BOTH', null, false)).toBe(true);
    // A live track's circle set to recordings only.
    expect(studentTakesLiveRecitation('WOMEN', 'LIVE', own('RECORDING'), false)).toBe(false);
    // A recordings track's circle set to recite online as well.
    expect(studentTakesLiveRecitation('WOMEN', 'RECORDING', own('BOTH'), false)).toBe(true);
    expect(studentTakesLiveRecitation('WOMEN', 'RECORDING', own(null), false)).toBe(false);
    expect(studentTakesLiveRecitation('MEN', 'BOTH', own(null), false)).toBe(false);
  });

  it('gives no student a voice session in a circle the administration closed', () => {
    // Her own track recites online, but the circle's recites by recording.
    expect(studentTakesLiveRecitation('WOMEN', 'LIVE', own(null, true, 'RECORDING'), true)).toBe(false);
    expect(studentTakesLiveRecitation('WOMEN', 'LIVE', own(null, true, 'RECORDING'), false)).toBe(true);
  });
});

describe('withOwnRecording', () => {
  const live = { hasRecitation: true, recitationMode: 'LIVE' as const };

  it('leaves the circle as it is for a student without her own recording', () => {
    expect(withOwnRecording(live, false, 'LIVE')).toBe(live);
  });

  it('adds recordings beside voice sessions', () => {
    expect(effectiveRecitationMode('LIVE', withOwnRecording(live, true, 'LIVE'))).toBe('BOTH');
  });

  it('reads the track where the circle follows it', () => {
    const follows = { hasRecitation: true, recitationMode: null };
    expect(effectiveRecitationMode('LIVE', withOwnRecording(follows, true, 'LIVE'))).toBe('BOTH');
    expect(withOwnRecording(follows, true, 'RECORDING')).toBe(follows);
  });

  it('gives recordings to her alone in a circle without isma', () => {
    expect(effectiveRecitationMode('LIVE', withOwnRecording({ hasRecitation: false, recitationMode: null }, true, 'LIVE'))).toBe('RECORDING');
  });
});
