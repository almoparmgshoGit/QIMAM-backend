import { describe, expect, it } from 'vitest';
import { countMarks, emptyCounts, examScore, itemScore, passMark, type ScoringRules } from './stage-exam-scoring.js';

const RULES: ScoringRules = { deductions: { HIFZ: 1, PROMPT: 0.5, HESITATION: 0.25, TAJWEED: 0.25 }, minSurahs: 3, passScore: 7 };

describe('stage exam scoring', () => {
  it('takes each mistake off a surah\'s 10, by its kind', () => {
    expect(itemScore(emptyCounts(), RULES.deductions)).toBe(10);
    const counts = countMarks([{ kind: 'HIFZ' }, { kind: 'HIFZ' }, { kind: 'PROMPT' }, { kind: 'TAJWEED' }]);
    expect(counts).toEqual({ HIFZ: 2, PROMPT: 1, HESITATION: 0, TAJWEED: 1 });
    expect(itemScore(counts, RULES.deductions)).toBe(7.25);
  });

  it('never goes below zero', () => {
    expect(itemScore({ ...emptyCounts(), HIFZ: 15 }, RULES.deductions)).toBe(0);
  });

  it('scores the exam by the total of its surahs, 10 for each, and passes at the pass score\'s share of it', () => {
    const perfect = emptyCounts();
    const weak = { ...emptyCounts(), HIFZ: 5 };
    expect(examScore([perfect, perfect, weak], RULES)).toEqual({ score: 25, maxScore: 30, passed: true });
    expect(examScore([weak, weak, perfect], RULES)).toEqual({ score: 20, maxScore: 30, passed: false });
    expect(examScore([{ ...emptyCounts(), HIFZ: 3 }], RULES)).toEqual({ score: 7, maxScore: 10, passed: true });
    expect(examScore([perfect, perfect, perfect, perfect, perfect], RULES)).toEqual({ score: 50, maxScore: 50, passed: true });
    expect(examScore([], RULES)).toBeNull();
  });

  it('asks for the same share of any total', () => {
    expect(passMark(10, { passScore: 8 })).toBe(8);
    expect(passMark(50, { passScore: 8 })).toBe(40);
    expect(passMark(30, { passScore: 7.5 })).toBe(22.5);
    expect(passMark(50, { passScore: 35 })).toBe(50);
  });

  it('scores any number of surahs out of the total the administration set', () => {
    const perfect = emptyCounts();
    const rules = { ...RULES, totalScore: 100, passScore: 80 };
    expect(examScore([perfect, perfect, perfect, perfect, perfect], rules)).toEqual({ score: 100, maxScore: 100, passed: true });
    // 24 of 30.
    expect(examScore([perfect, perfect, { ...emptyCounts(), HIFZ: 6 }], rules)).toEqual({ score: 80, maxScore: 100, passed: true });
    expect(examScore([perfect, perfect, { ...emptyCounts(), HIFZ: 7 }], rules)).toEqual({ score: 76.67, maxScore: 100, passed: false });
    expect(examScore([perfect, perfect, perfect], { ...rules, totalScore: 50, passScore: 40 })).toEqual({ score: 50, maxScore: 50, passed: true });
  });
});
