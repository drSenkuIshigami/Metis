/** Display calendar only. Persisted dates remain Gregorian local-day keys or timestamps. */
export type CalendarSystem = 'gregory' | 'persian' | 'islamic-civil';

export const normalizeCalendar = (value: unknown): CalendarSystem =>
  value === 'persian' || value === 'islamic-civil' ? value : 'gregory';

const localeCache = new Map<string, string>();
const calendarCache = new Map<string, CalendarSystem>();

export const withCalendar = (locale: string, calendar: CalendarSystem): string => {
  const key = `${locale}|${calendar}`;
  const cached = localeCache.get(key);
  if (cached) return cached;
  const result =
    calendar === 'gregory' &&
    new Intl.DateTimeFormat(locale).resolvedOptions().calendar === 'gregory'
      ? locale
      : new Intl.Locale(locale, { calendar, numberingSystem: 'latn' }).toString();
  localeCache.set(key, result);
  return result;
};

export const calendarFromLocale = (locale: string): CalendarSystem => {
  const known = calendarCache.get(locale);
  if (known) return known;
  const calendar = normalizeCalendar(new Intl.Locale(locale).calendar);
  calendarCache.set(locale, calendar);
  return calendar;
};

interface CalendarParts {
  year: number;
  month: number;
  day: number;
}
const DAY_MS = 86_400_000;
const formatters = new Map<string, Intl.DateTimeFormat>();
const formatter = (
  locale: string,
  options: Intl.DateTimeFormatOptions,
): Intl.DateTimeFormat => {
  const key = JSON.stringify([locale, options]);
  let result = formatters.get(key);
  if (!result) {
    result = new Intl.DateTimeFormat(locale, options);
    formatters.set(key, result);
  }
  return result;
};

export const calendarParts = (date: Date, calendar: CalendarSystem): CalendarParts => {
  if (calendar === 'gregory')
    return { year: date.getFullYear(), month: date.getMonth(), day: date.getDate() };
  const parts = formatter('en-US', {
    calendar,
    numberingSystem: 'latn',
    year: 'numeric',
    month: 'numeric',
    day: 'numeric',
  }).formatToParts(date);
  const get = (type: string): number =>
    Number(parts.find((part) => part.type === type)?.value);
  return { year: get('year'), month: get('month') - 1, day: get('day') };
};

const localDate = (year: number, month: number, day: number): Date => {
  const date = new Date(0);
  date.setFullYear(year, month, day);
  date.setHours(0, 0, 0, 0);
  return date;
};
const dayNumber = (date: Date): number => {
  const utc = new Date(0);
  utc.setUTCFullYear(date.getFullYear(), date.getMonth(), date.getDate());
  utc.setUTCHours(0, 0, 0, 0);
  return utc.getTime() / DAY_MS;
};
const dateAtDay = (day: number): Date => {
  const utc = new Date(day * DAY_MS);
  return localDate(utc.getUTCFullYear(), utc.getUTCMonth(), utc.getUTCDate());
};
const compare = (a: CalendarParts, b: CalendarParts): number =>
  a.year - b.year || a.month - b.month || a.day - b.day;

/** Locate a calendar date using the same ICU calendar definition used for display. */
export const fromCalendarDate = (
  year: number,
  month: number,
  day: number,
  calendar: CalendarSystem,
): Date | null => {
  if (
    ![year, month, day].every(Number.isInteger) ||
    year < 1 ||
    month < 0 ||
    month > 11 ||
    day < 1 ||
    day > 31
  )
    return null;
  if (calendar === 'gregory') {
    const date = localDate(year, month, day);
    return compare(calendarParts(date, calendar), { year, month, day }) === 0
      ? date
      : null;
  }
  const elapsedGregorianYears = ((year - 1) * 354.367) / 365.2425;
  const estimate =
    calendar === 'persian' ? year + 621 : Math.floor(622 + elapsedGregorianYears);
  let low = dayNumber(localDate(estimate - 2, 0, 1));
  let high = dayNumber(localDate(estimate + 3, 0, 1));
  const target = { year, month, day };
  while (low <= high) {
    const mid = Math.floor((low + high) / 2);
    const date = dateAtDay(mid);
    const order = compare(calendarParts(date, calendar), target);
    if (order === 0) return date;
    if (order < 0) low = mid + 1;
    else high = mid - 1;
  }
  return null;
};

export const startCalendarMonth = (
  date: Date,
  calendar: CalendarSystem,
  offset = 0,
): Date => {
  const { year, month } = calendarParts(date, calendar);
  const monthsBeforeYear = year * 12;
  const total = monthsBeforeYear + month + offset;
  const result = fromCalendarDate(
    Math.floor(total / 12),
    ((total % 12) + 12) % 12,
    1,
    calendar,
  );
  if (!result) throw new Error('Calendar month is outside the supported range.');
  return result;
};

export const calendarMonthLength = (date: Date, calendar: CalendarSystem): number =>
  dayNumber(startCalendarMonth(date, calendar, 1)) -
  dayNumber(startCalendarMonth(date, calendar));

export const addCalendarMonths = (
  date: Date,
  offset: number,
  calendar: CalendarSystem,
): Date => {
  const start = startCalendarMonth(date, calendar, offset);
  const day = Math.min(
    calendarParts(date, calendar).day,
    calendarMonthLength(start, calendar),
  );
  start.setDate(start.getDate() + day - 1);
  return start;
};

export const sameCalendarMonth = (
  a: Date,
  b: Date,
  calendar: CalendarSystem,
): boolean => {
  const first = calendarParts(a, calendar);
  const second = calendarParts(b, calendar);
  return first.year === second.year && first.month === second.month;
};

export const parseCalendarInput = (
  value: string,
  calendar: CalendarSystem,
): Date | null => {
  const normalized = value
    .trim()
    .replace(/[۰-۹]/g, (digit) => String(digit.charCodeAt(0) - 0x06f0))
    .replace(/[٠-٩]/g, (digit) => String(digit.charCodeAt(0) - 0x0660));
  const match = /^(\d{4})[/.\-](\d{1,2})[/.\-](\d{1,2})$/.exec(normalized);
  return match
    ? fromCalendarDate(Number(match[1]), Number(match[2]) - 1, Number(match[3]), calendar)
    : null;
};

export const formatCalendarInput = (date: Date, calendar: CalendarSystem): string => {
  const { year, month, day } = calendarParts(date, calendar);
  return `${String(year).padStart(4, '0')}/${String(month + 1).padStart(2, '0')}/${String(day).padStart(2, '0')}`;
};

/** Format common Angular date patterns in a non-Gregorian display calendar. */
export const formatCalendarDisplay = (
  value: Date | string | number,
  pattern: string,
  locale: string,
): string | null => {
  const calendar = calendarFromLocale(locale);
  if (calendar === 'gregory') return null;
  const dayKey = typeof value === 'string' && /^(\d{4})-(\d{2})-(\d{2})$/.exec(value);
  const date = dayKey
    ? localDate(Number(dayKey[1]), Number(dayKey[2]) - 1, Number(dayKey[3]))
    : new Date(value);
  if (!Number.isFinite(date.getTime())) return null;
  const named: Record<string, Intl.DateTimeFormatOptions> = {
    short: { dateStyle: 'short', timeStyle: 'short' },
    medium: { dateStyle: 'medium', timeStyle: 'medium' },
    long: { dateStyle: 'long', timeStyle: 'long' },
    full: { dateStyle: 'full', timeStyle: 'full' },
    shortDate: { dateStyle: 'short' },
    mediumDate: { dateStyle: 'medium' },
    longDate: { dateStyle: 'long' },
    fullDate: { dateStyle: 'full' },
    shortTime: { timeStyle: 'short' },
    mediumTime: { timeStyle: 'medium' },
    longTime: { timeStyle: 'long' },
    fullTime: { timeStyle: 'full' },
  };
  if (pattern === 'shortDate') return formatCalendarInput(date, calendar);
  if (named[pattern]) return formatter(locale, named[pattern]).format(date);
  const parts = calendarParts(date, calendar);
  const pad = (n: number): string => String(n).padStart(2, '0');
  const name = (options: Intl.DateTimeFormatOptions): string =>
    formatter(locale, options).format(date);
  const tokens: Record<string, () => string> = {
    yyyy: () => String(parts.year).padStart(4, '0'),
    yy: () => pad(parts.year % 100),
    y: () => String(parts.year),
    MMMM: () => name({ month: 'long' }),
    LLLL: () => name({ month: 'long' }),
    MMM: () => name({ month: 'short' }),
    LLL: () => name({ month: 'short' }),
    MM: () => pad(parts.month + 1),
    M: () => String(parts.month + 1),
    LL: () => pad(parts.month + 1),
    L: () => String(parts.month + 1),
    dd: () => pad(parts.day),
    d: () => String(parts.day),
    EEEE: () => name({ weekday: 'long' }),
    EEE: () => name({ weekday: 'short' }),
    EE: () => name({ weekday: 'short' }),
    E: () => name({ weekday: 'short' }),
    HH: () => pad(date.getHours()),
    H: () => String(date.getHours()),
    mm: () => pad(date.getMinutes()),
    ss: () => pad(date.getSeconds()),
    hh: () => pad(date.getHours() % 12 || 12),
    h: () => String(date.getHours() % 12 || 12),
    m: () => String(date.getMinutes()),
    s: () => String(date.getSeconds()),
    a: () =>
      formatter(locale, { hour: 'numeric', hour12: true })
        .formatToParts(date)
        .find((part) => part.type === 'dayPeriod')?.value || '',
  };
  return pattern.replace(
    /'[^']*'|yyyy|MMMM|LLLL|EEEE|MMM|LLL|EEE|yy|MM|LL|dd|HH|hh|mm|ss|EE|[yMLdEHhmsa]/g,
    (token) =>
      token.startsWith("'") ? token.slice(1, -1) : (tokens[token]?.() ?? token),
  );
};
