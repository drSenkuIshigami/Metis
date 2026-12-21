import { Injectable, inject, Injector } from '@angular/core';
import { NativeDateAdapter } from '@angular/material/core';
import { DateTimeFormatService } from './date-time-format.service';
import {
  addCalendarMonths,
  CalendarSystem,
  calendarMonthLength,
  calendarParts,
  fromCalendarDate,
  normalizeCalendar,
  withCalendar,
} from './calendar-system';
import { DEFAULT_FIRST_DAY_OF_WEEK } from 'src/app/core/locale.constants';
// eslint-disable-next-line @typescript-eslint/no-restricted-imports -- grandfathered layer-boundary debt
import { GlobalConfigService } from '../../features/config/global-config.service';

// "9", "22", "930", "1430", "2pm", "230 pm" — digits typed without a separator
const COMPACT_TIME_RE = /^(\d{1,2})(\d{2})?\s*(am|pm)?$/i;

/** Custom DateAdapter that handles locale-aware date parsing and formatting */
@Injectable({ providedIn: 'root' })
export class CustomDateAdapter extends NativeDateAdapter {
  private readonly _globalConfigService = inject(GlobalConfigService);

  // Use a getter to avoid circular dependency issues with DateTimeFormatService
  private readonly _injector = inject(Injector);
  private get _dateTimeFormatService(): DateTimeFormatService {
    return this._injector.get(DateTimeFormatService);
  }

  private get _calendar(): CalendarSystem {
    return normalizeCalendar(this._globalConfigService.localization()?.calendarSystem);
  }

  override getYear(date: Date): number {
    return calendarParts(date, this._calendar).year;
  }
  override getMonth(date: Date): number {
    return calendarParts(date, this._calendar).month;
  }
  override getDate(date: Date): number {
    return calendarParts(date, this._calendar).day;
  }

  override createDate(year: number, month: number, day: number): Date {
    if (this._calendar === 'gregory') return super.createDate(year, month, day);
    const date = fromCalendarDate(year, month, day, this._calendar);
    if (!date) throw new Error('Invalid calendar date.');
    return date;
  }

  override getNumDaysInMonth(date: Date): number {
    return this._calendar === 'gregory'
      ? super.getNumDaysInMonth(date)
      : calendarMonthLength(date, this._calendar);
  }

  override addCalendarMonths(date: Date, months: number): Date {
    return this._calendar === 'gregory'
      ? super.addCalendarMonths(date, months)
      : addCalendarMonths(date, months, this._calendar);
  }

  override addCalendarDays(date: Date, days: number): Date {
    if (this._calendar === 'gregory') return super.addCalendarDays(date, days);
    const result = new Date(date);
    result.setDate(result.getDate() + days);
    result.setHours(0, 0, 0, 0);
    return result;
  }

  override getYearName(date: Date): string {
    return this._calendar === 'gregory'
      ? super.getYearName(date)
      : String(this.getYear(date));
  }

  override getDateNames(): string[] {
    return this._calendar === 'gregory'
      ? super.getDateNames()
      : Array.from({ length: 31 }, (_, index) => String(index + 1));
  }

  override getFirstDayOfWeek(): number {
    const cfgValue = this._globalConfigService.localization()?.firstDayOfWeek;

    // If not set or reset - use Monday as default (ISO 8601 standard)
    // Note: Must use explicit null/undefined check since 0 (Sunday) is a valid value
    if (cfgValue === null || cfgValue === undefined) return DEFAULT_FIRST_DAY_OF_WEEK;

    // Default should be monday, if we have an invalid value for some reason
    return cfgValue >= 0 ? cfgValue : DEFAULT_FIRST_DAY_OF_WEEK;
  }

  override parse(value: any, format: string): Date | null {
    if (!value) return null;
    if (value instanceof Date) return this.isValid(value) ? value : null;
    if (typeof value !== 'string') return super.parse(value, format);

    // Parse using locale-aware format
    const parsed = this._dateTimeFormatService.parseStringToDate(
      value,
      this._dateTimeFormatService.dateFormat().raw,
    );

    return parsed !== null
      ? parsed
      : this._calendar === 'gregory'
        ? super.parse(value, format)
        : this.invalid();
  }

  /**
   * Also accepts times typed without a separator ("1430", "22", "2pm"), as a
   * native time input does; the base adapter requires "14:30" (#8565).
   */
  override parseTime(value: unknown, parseFormat: unknown): Date | null {
    if (typeof value === 'string') value = this._toLatinDayPeriod(value);
    const parsed = super.parseTime(value, parseFormat);
    if (typeof value !== 'string' || (parsed && this.isValid(parsed))) return parsed;

    const match = COMPACT_TIME_RE.exec(value.trim());
    if (!match) return parsed;
    let hours = +match[1];
    const minutes = match[2] ? +match[2] : 0;
    const amPm = match[3]?.toLowerCase();
    if (amPm) {
      if (hours < 1 || hours > 12) return this.invalid();
      hours = (hours % 12) + (amPm === 'pm' ? 12 : 0);
    }
    if (hours > 23 || minutes > 59) return this.invalid();
    return this.setTime(this.today(), hours, minutes, 0);
  }

  /**
   * Rewrites the locale's own AM/PM marker ("오후 2:30", "下午2:30") as a trailing
   * AM/PM: the base parser drops non-Latin text, which would read every
   * formatted afternoon time back as morning.
   */
  private _toLatinDayPeriod(value: string): string {
    const dayPeriodOf = (hours: number): string | undefined =>
      new Intl.DateTimeFormat(this.locale, { hour: 'numeric', hour12: true })
        .formatToParts(new Date(2000, 0, 1, hours))
        .find((part) => part.type === 'dayPeriod')?.value;

    for (const [hours, latin] of [
      [1, 'AM'],
      [13, 'PM'],
    ] as const) {
      const marker = dayPeriodOf(hours);
      if (marker && !/^[ap]\.?m\.?$/i.test(marker) && value.includes(marker)) {
        return `${value.replace(marker, '').trim()} ${latin}`;
      }
    }
    return value;
  }

  override format(
    date: Date,
    displayFormat: Intl.DateTimeFormatOptions | string,
  ): string {
    if (!this.isValid(date)) throw Error('DateAdapter: Cannot format invalid date.');

    // locale-specific format
    const localeSpecificFormat = this._dateTimeFormatService.dateFormat().raw;
    if (displayFormat === localeSpecificFormat) {
      return this._dateTimeFormatService.formatDate(date);
    }

    // Spelled-out month/weekday labels (e.g. the calendar's "July 2026" header)
    // follow the UI language when the ISO 8601 option is active. Numeric and
    // time-only formats keep the configured locale, so ISO stays YYYY-MM-DD and
    // the 24h clock is preserved (#8987 follow-up).
    if (this._hasSpelledOutName(displayFormat)) {
      return this._withTextLocale(() => super.format(date, displayFormat));
    }

    // For other formats, use default
    return super.format(date, displayFormat);
  }

  // Calendar weekday header row ('M T W ...'). Localized to the UI language for
  // the ISO 8601 option; unchanged for every other locale.
  override getDayOfWeekNames(style: 'long' | 'short' | 'narrow'): string[] {
    return this._withTextLocale(() => super.getDayOfWeekNames(style));
  }

  // Month names shown in the calendar's year view.
  override getMonthNames(style: 'long' | 'short' | 'narrow'): string[] {
    if (this._calendar === 'gregory')
      return this._withTextLocale(() => super.getMonthNames(style));
    const year = this.getYear(this.today());
    return Array.from({ length: 12 }, (_, month) =>
      this._withTextLocale(() =>
        super.format(this.createDate(year, month, 1), { month: style }),
      ),
    );
  }

  /**
   * Run `fn` with the adapter locale temporarily swapped to the ISO text locale
   * (the UI language, exposed only when the ISO 8601 option is selected). When
   * no ISO text locale is set the callback runs unchanged. Direct field
   * assignment is used instead of `setLocale()` so no `localeChanges` event
   * fires during the swap.
   */
  private _withTextLocale<T>(fn: () => T): T {
    const textLocale = this._dateTimeFormatService.isoTextLocale();
    if (!textLocale) return fn();

    const prevLocale = this.locale;
    this.locale = withCalendar(textLocale, this._calendar);
    try {
      return fn();
    } finally {
      this.locale = prevLocale;
    }
  }

  private _hasSpelledOutName(
    displayFormat: Intl.DateTimeFormatOptions | string,
  ): boolean {
    if (typeof displayFormat === 'string') return false;
    const spelledOut = ['long', 'short', 'narrow'];
    return (
      spelledOut.includes(displayFormat.weekday as string) ||
      spelledOut.includes(displayFormat.month as string)
    );
  }
}
