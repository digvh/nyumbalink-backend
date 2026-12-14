import type { RentalDurationUnit } from '@prisma/client';

export interface ZonedDateParts {
  year: number;
  month: number; // 1..12
  day: number; // 1..31
  hour: number;
  minute: number;
  second: number;
}

export const DEFAULT_RENT_TIMEZONE = 'Africa/Dar_es_Salaam';

export const isValidTimezone = (tz: string): boolean => {
  try {
    Intl.DateTimeFormat('en-US', { timeZone: tz }).format(new Date());
    return true;
  } catch {
    return false;
  }
};

export const safeTimezone = (tz?: string | null): string =>
  tz && isValidTimezone(tz) ? tz : DEFAULT_RENT_TIMEZONE;

/**
 * Extract wall-clock date/time components for a Date in a specific IANA timezone.
 */
export const getZonedParts = (date: Date, timezone = DEFAULT_RENT_TIMEZONE): ZonedDateParts => {
  const tz = safeTimezone(timezone);
  const fmt = new Intl.DateTimeFormat('en-CA', {
    timeZone: tz,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
    hour12: false,
  });

  const parts = fmt.formatToParts(date);
  const get = (type: Intl.DateTimeFormatPartTypes): number => {
    const val = parts.find((p) => p.type === type)?.value ?? '0';
    return parseInt(val, 10);
  };

  const hour = get('hour');
  return {
    year: get('year'),
    month: get('month'),
    day: get('day'),
    hour: hour === 24 ? 0 : hour,
    minute: get('minute'),
    second: get('second'),
  };
};

/**
 * Number of days in a given Gregorian calendar month (1..12).
 */
export const daysInMonth = (year: number, month1to12: number): number =>
  new Date(Date.UTC(year, month1to12, 0)).getUTCDate();

/**
 * Convert a wall-clock date/time in an IANA timezone to the exact UTC Date.
 */
export const zonedWallTimeToUtc = (
  parts: { year: number; month: number; day: number; hour?: number; minute?: number; second?: number },
  timezone = DEFAULT_RENT_TIMEZONE
): Date => {
  const tz = safeTimezone(timezone);
  const hour = parts.hour ?? 0;
  const minute = parts.minute ?? 0;
  const second = parts.second ?? 0;

  const targetAsUtc = Date.UTC(parts.year, parts.month - 1, parts.day, hour, minute, second, 0);
  let guess = new Date(targetAsUtc);

  // Iterative offset convergence handles DST transitions accurately without third-party libs
  for (let i = 0; i < 3; i++) {
    const actual = getZonedParts(guess, tz);
    const actualAsUtc = Date.UTC(
      actual.year,
      actual.month - 1,
      actual.day,
      actual.hour,
      actual.minute,
      actual.second,
      0
    );
    const diffMs = targetAsUtc - actualAsUtc;
    if (diffMs === 0) break;
    guess = new Date(guess.getTime() + diffMs);
  }

  return guess;
};

/**
 * Add calendar days / months / years in the property's configured timezone.
 * Properly handles 1, 2, 3, 6, 12 months, 2 & 3 years, custom durations,
 * leap years, and month-end clamping (e.g., Jan 31 + 1 month -> Feb 28/29).
 */
export const calculateExpirationDate = (
  startDate: Date,
  durationValue: number,
  durationUnit: RentalDurationUnit,
  timezone = DEFAULT_RENT_TIMEZONE
): Date => {
  if (!Number.isFinite(durationValue) || durationValue <= 0) {
    throw new Error('Duration value must be a positive number');
  }

  const tz = safeTimezone(timezone);
  const p = getZonedParts(startDate, tz);

  if (durationUnit === 'DAYS') {
    const utcDay = new Date(Date.UTC(p.year, p.month - 1, p.day + durationValue));
    return zonedWallTimeToUtc(
      {
        year: utcDay.getUTCFullYear(),
        month: utcDay.getUTCMonth() + 1,
        day: utcDay.getUTCDate(),
        hour: p.hour,
        minute: p.minute,
        second: p.second,
      },
      tz
    );
  }

  const totalMonthsToAdd = durationUnit === 'YEARS' ? durationValue * 12 : durationValue;
  const zeroBasedMonth = p.month - 1 + totalMonthsToAdd;
  const targetYear = p.year + Math.floor(zeroBasedMonth / 12);
  const targetMonth = (((zeroBasedMonth % 12) + 12) % 12) + 1;
  const clampedDay = Math.min(p.day, daysInMonth(targetYear, targetMonth));

  return zonedWallTimeToUtc(
    {
      year: targetYear,
      month: targetMonth,
      day: clampedDay,
      hour: p.hour,
      minute: p.minute,
      second: p.second,
    },
    tz
  );
};

/**
 * Compute exact UTC timestamp for a reminder relative to expirationDate:
 * offsetDays = 7  => 7 days BEFORE expiration at sendHourLocal:00
 * offsetDays = 0  => ON expiration day at sendHourLocal:00
 * offsetDays = -1 => 1 day AFTER expiration (overdue) at sendHourLocal:00
 */
export const computeReminderTimestamp = (
  expirationDate: Date,
  offsetDays: number,
  sendHourLocal = 9,
  timezone = DEFAULT_RENT_TIMEZONE
): Date => {
  const tz = safeTimezone(timezone);
  const exp = getZonedParts(expirationDate, tz);
  const targetDay = new Date(Date.UTC(exp.year, exp.month - 1, exp.day - offsetDays));
  const clampedHour = Math.min(23, Math.max(0, Math.floor(sendHourLocal)));

  return zonedWallTimeToUtc(
    {
      year: targetDay.getUTCFullYear(),
      month: targetDay.getUTCMonth() + 1,
      day: targetDay.getUTCDate(),
      hour: clampedHour,
      minute: 0,
      second: 0,
    },
    tz
  );
};

/**
 * Signed calendar days difference between `referenceDate` and `expirationDate`
 * in the property's timezone:
 *  > 0 : days remaining until expiration
 *  = 0 : expires today
 *  < 0 : days overdue
 */
export const calendarDaysRemaining = (
  expirationDate: Date,
  referenceDate = new Date(),
  timezone = DEFAULT_RENT_TIMEZONE
): number => {
  const tz = safeTimezone(timezone);
  const exp = getZonedParts(expirationDate, tz);
  const ref = getZonedParts(referenceDate, tz);

  const expMidnight = Date.UTC(exp.year, exp.month - 1, exp.day);
  const refMidnight = Date.UTC(ref.year, ref.month - 1, ref.day);
  return Math.round((expMidnight - refMidnight) / (24 * 60 * 60 * 1000));
};

export const formatHumanRentDate = (
  date: Date,
  language = 'en',
  timezone = DEFAULT_RENT_TIMEZONE
): string => {
  const locale = language.toLowerCase().startsWith('sw') ? 'sw-TZ' : 'en-GB';
  return new Intl.DateTimeFormat(locale, {
    timeZone: safeTimezone(timezone),
    day: 'numeric',
    month: 'long',
    year: 'numeric',
  }).format(date);
};
