/** Umm al-Qura, the calendar of Saudi Arabia: dates written to people are in it. Stored and sent dates stay Gregorian. */
export const HIJRI_LOCALE = 'ar-SA-u-ca-islamic-umalqura-nu-latn';

const calendarDay = new Intl.DateTimeFormat(HIJRI_LOCALE, { timeZone: 'UTC', weekday: 'long', day: 'numeric', month: 'long' });

/** «الاثنين، 10 شعبان» for a calendar day, held as midnight UTC. */
export const hijriDay = (day: Date): string => calendarDay.format(day);

/** «يوم الاثنين، 10 شعبان», or «من … إلى …» for more than a day. */
export const hijriPeriod = (from: Date, to: Date): string =>
  from.getTime() === to.getTime() ? `يوم ${hijriDay(from)}` : `من ${hijriDay(from)} إلى ${hijriDay(to)}`;

/** «الاثنين، 10 شعبان في 7:30 م» on the clock of the zone. Throws for a zone that doesn't exist. */
export const hijriDateTime = (at: Date, timeZone: string): string =>
  new Intl.DateTimeFormat(HIJRI_LOCALE, { timeZone, weekday: 'long', day: 'numeric', month: 'long', hour: 'numeric', minute: '2-digit' }).format(at);
