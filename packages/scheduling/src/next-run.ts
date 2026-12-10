import { CronError, type CronSpec } from './cron';
import { assertTimezone, localInstants, localParts } from './timezone';

export interface NextRunOptions {
  /** Exclusive lower bound: the returned instant is strictly later. */
  after: Date;
  /** IANA zone the expression's wall-clock time is written in. */
  timezone: string;
}

/** How far ahead to search before calling the expression impossible. */
const MAX_DAYS = 366 * 5;

interface CalendarDay {
  year: number;
  month: number;
  day: number;
}

function dayFrom(start: CalendarDay, offset: number): CalendarDay {
  const shifted = new Date(Date.UTC(start.year, start.month - 1, start.day + offset));
  return {
    year: shifted.getUTCFullYear(),
    month: shifted.getUTCMonth() + 1,
    day: shifted.getUTCDate(),
  };
}

function weekdayOf(day: CalendarDay): number {
  return new Date(Date.UTC(day.year, day.month - 1, day.day)).getUTCDay();
}

/**
 * Vixie cron's rule: when both day-of-month and day-of-week are restricted, a
 * day matches if either does. When only one is restricted, only that one
 * decides.
 */
function dayMatches(spec: CronSpec, day: CalendarDay): boolean {
  const domOk = spec.daysOfMonth.includes(day.day);
  const dowOk = spec.daysOfWeek.includes(weekdayOf(day));
  if (spec.dayOfMonthRestricted && spec.dayOfWeekRestricted) return domOk || dowOk;
  if (spec.dayOfMonthRestricted) return domOk;
  if (spec.dayOfWeekRestricted) return dowOk;
  return true;
}

/**
 * The first instant strictly after `after` whose wall-clock reading in
 * `timezone` matches the expression.
 *
 * Two daylight-saving cases are decided, not left to chance. A wall-clock time
 * that does not exist (the hour a spring-forward skips) does not run that day;
 * the next matching day does. A wall-clock time that happens twice (fall-back)
 * runs once, at the first of the two instants.
 */
export function nextOccurrence(spec: CronSpec, options: NextRunOptions): Date {
  assertTimezone(options.timezone);
  if (Number.isNaN(options.after.getTime())) {
    throw new CronError('"after" must be a valid Date');
  }
  const start = localParts(options.after, options.timezone);
  const startDay: CalendarDay = { year: start.year, month: start.month, day: start.day };
  const months = new Set(spec.months);

  for (let offset = 0; offset <= MAX_DAYS; offset += 1) {
    const day = dayFrom(startDay, offset);
    if (!months.has(day.month)) continue;
    if (!dayMatches(spec, day)) continue;

    for (const hour of spec.hours) {
      for (const minute of spec.minutes) {
        const instants = localInstants(
          { year: day.year, month: day.month, day: day.day, hour, minute },
          options.timezone,
        );
        for (const instant of instants) {
          if (instant.getTime() > options.after.getTime()) return instant;
        }
      }
    }
  }

  throw new CronError(
    `"${spec.expression}" has no occurrence in the next ${MAX_DAYS} days, so it cannot be scheduled`,
  );
}
