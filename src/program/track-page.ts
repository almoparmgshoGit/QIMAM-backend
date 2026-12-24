import { z } from 'zod';

// What a track's card and page say beside its rules. The words were fixed in the apps for the three original tracks;
// the administration edits them on the track, and what it never touched keeps the original words.

/** Written in a row, it is replaced with the track's consolidation days, and the row goes when there are none. */
export const CONSOLIDATION_WORD = '[أيام التثبيت]';

const line = (max: number) => z.string().trim().min(1).max(max);

export const trackPageSchema = z.strictObject({
  /** Under the name on the track's page. Empty takes the track's audience line. */
  description: z.string().trim().max(600),
  /** Extra tags on the card. */
  tags: z.array(line(40)).max(6),
  /** The tag of a track that recites online. Empty hides it. */
  liveTag: z.string().trim().max(60),
  /** What the colours of the week mean: the wird days first, then the others. */
  legend: z.array(line(40)).max(4),
  /** The last section of the page. With no rows it isn't shown. */
  afterTitle: z.string().trim().max(80),
  afterRows: z.array(z.strictObject({ title: line(160), subtitle: z.string().trim().max(200).default('') })).max(8),
  /** A correction track's button to its classes. */
  classesButton: line(40),
});
export type TrackPage = z.infer<typeof trackPageSchema>;

const GENERAL: TrackPage = {
  description: '',
  tags: [],
  liveTag: 'تسميع مباشر · للطالبات',
  legend: ['حفظ جديد', 'مراجعة', 'استراحة'],
  afterTitle: 'بعد إتمام كل سورة',
  afterRows: [
    { title: `${CONSOLIDATION_WORD} للتثبيت والتفسير`, subtitle: '' },
    { title: 'ثم تبدأ السورة التالية', subtitle: 'مع ربطها يوميًا بالسورة التي قبلها' },
  ],
  classesButton: 'حصص التصحيح الأسبوعية',
};

/** The original tracks' own words, by code. */
const ORIGINAL: Record<string, Partial<TrackPage>> = {
  steady: {
    description: 'للمبتدئات وأصحاب الانشغالات والجاليات. تحفظين سورة سورة بإتقان، من الكهف إلى الناس ثم من البقرة إلى الإسراء.',
  },
  advanced: {
    description: 'للراغبات في الحفظ السريع والمكثف. وجه كامل كل يوم من الكهف إلى الناس، مع تكرار الوجه 35 مرة وربطه بالسورة السابقة.',
    legend: ['حفظ جديد', 'مراجعة ذاتية', 'تغليف واستراحة'],
    afterTitle: 'كل أسبوع وبعد كل مرحلة',
    afterRows: [
      { title: 'السبت: تغليف السورة 5 مرات', subtitle: 'والعيش معها' },
      { title: 'اختبار مرحلي بعد كل مرحلة', subtitle: 'الأول بعد الأنفال · الثاني بعد يس · الثالث لربع الصافات' },
    ],
  },
  stabilization: {
    description: 'للخاتمات ومن تعاني تفلّت الحفظ. مراجعة مكثفة موزعة على أيام الأسبوع.',
    legend: ['مراجعة مكثفة'],
    afterTitle: 'متابعة المعلمة',
    afterRows: [
      { title: 'المعلمة تحدد المقطع المتقن والذي يحتاج مراجعة', subtitle: '' },
      { title: 'بعد الإتقان: ختمة كل أسبوع', subtitle: 'على منهجية فمي بشوق' },
    ],
  },
};

/** The page as the administration edits it: what it saved, or the original words. */
export function trackPageOf(track: { code: string; page: unknown }): TrackPage {
  const saved = trackPageSchema.safeParse(track.page);
  return saved.success ? saved.data : { ...GENERAL, ...ORIGINAL[track.code] };
}

const daysLabel = (days: number) => (days === 1 ? 'يوم واحد' : days === 2 ? 'يومان' : days <= 10 ? `${days} أيام` : `${days} يومًا`);

/** The page as students read it, with the consolidation days filled in and the online tag only where it applies. */
export function publicTrackPage(track: { code: string; page: unknown; kind: string; recitationMode: string; consolidationDays: number; audience: string }) {
  const page = trackPageOf(track);
  return {
    ...page,
    description: page.description || track.audience,
    liveTag: track.kind !== 'CORRECTION' && track.recitationMode === 'LIVE' && page.liveTag ? page.liveTag : null,
    afterRows: page.afterRows.flatMap((row) => {
      if (!row.title.includes(CONSOLIDATION_WORD) && !row.subtitle.includes(CONSOLIDATION_WORD)) return [row];
      if (track.consolidationDays <= 0) return [];
      const fill = (text: string) => text.replaceAll(CONSOLIDATION_WORD, daysLabel(track.consolidationDays));
      return [{ title: fill(row.title), subtitle: fill(row.subtitle) }];
    }),
  };
}
