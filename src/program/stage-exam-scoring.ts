import type { StageExamMarkKind } from '../generated/prisma/enums.js';

// How a stage exam is scored: each surah the student recited starts at 10 and loses what each mistake costs,
// never going below zero. The exam's score is their total, five surahs being out of 50, unless the administration set what
// every exam is out of: then it is their share of that. Pure, so every rule is tested directly.

export const MARK_KINDS = ['HIFZ', 'PROMPT', 'HESITATION', 'TAJWEED'] as const satisfies readonly StageExamMarkKind[];

export const MARK_LABELS: Record<StageExamMarkKind, string> = {
  HIFZ: 'خطأ حفظ',
  PROMPT: 'تنبيه',
  HESITATION: 'تردد',
  TAJWEED: 'خطأ تجويد',
};

export const ITEM_MAX = 10;

export interface ScoringRules {
  /** What each mistake takes off a surah's 10. */
  deductions: Record<StageExamMarkKind, number>;
  /** The fewest surahs an exam needs before it can be scored. */
  minSurahs: number;
  /** What every exam is out of. Null, or left out by results from before it existed, counts 10 for each surah. */
  totalScore?: number | null;
  /** Out of `totalScore`. Without one, out of 10 for each surah: 8 asks for 40 of 50. */
  passScore: number;
}

export type MarkCounts = Record<StageExamMarkKind, number>;

export const emptyCounts = (): MarkCounts => ({ HIFZ: 0, PROMPT: 0, HESITATION: 0, TAJWEED: 0 });

export function countMarks(marks: { kind: StageExamMarkKind }[]): MarkCounts {
  const counts = emptyCounts();
  for (const { kind } of marks) counts[kind] += 1;
  return counts;
}

const round = (value: number, places: number) => Math.round(value * 10 ** places) / 10 ** places;

/** A surah's score out of 10, to two places. */
export function itemScore(counts: MarkCounts, deductions: ScoringRules['deductions']): number {
  const lost = MARK_KINDS.reduce((sum, kind) => sum + counts[kind] * deductions[kind], 0);
  return round(Math.max(0, ITEM_MAX - lost), 2);
}

type Total = Pick<ScoringRules, 'totalScore'>;

/** What the pass score is out of. */
export const passBase = ({ totalScore }: Total): number => totalScore ?? ITEM_MAX;

/** What an exam of this many surahs is out of. */
export const examMax = (surahs: number, { totalScore }: Total): number => totalScore ?? surahs * ITEM_MAX;

/** The score that passes an exam out of `maxScore`. A pass score over what it is out of asks for full marks. */
export const passMark = (maxScore: number, rules: Total & Pick<ScoringRules, 'passScore'>): number =>
  round((Math.min(rules.passScore, passBase(rules)) / passBase(rules)) * maxScore, 2);

/** The exam's score, its surahs' total or their share of the set one, with what it is out of and whether it passes. Null with no surahs. */
export function examScore(items: MarkCounts[], rules: ScoringRules): { score: number; maxScore: number; passed: boolean } | null {
  if (items.length === 0) return null;
  const maxScore = examMax(items.length, rules);
  const earned = items.reduce((sum, counts) => sum + itemScore(counts, rules.deductions), 0);
  const score = round((earned / (items.length * ITEM_MAX)) * maxScore, 2);
  return { score, maxScore, passed: score >= passMark(maxScore, rules) };
}
