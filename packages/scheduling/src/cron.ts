/**
 * A five-field cron parser: minute hour day-of-month month day-of-week.
 *
 * Scope is deliberate. It accepts what the scheduler stores and what a person
 * writes by hand: lists, ranges, steps, month and weekday names, and `*`. It
 * refuses seconds fields, `@daily`-style macros and the non-standard extensions
 * (`L`, `W`, `#`), because a schedule the platform cannot run correctly is
 * worse than one it refuses at write time with a clear message.
 */
export class CronError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'CronError';
  }
}

const MONTH_NAMES: Record<string, number> = {
  JAN: 1,
  FEB: 2,
  MAR: 3,
  APR: 4,
  MAY: 5,
  JUN: 6,
  JUL: 7,
  AUG: 8,
  SEP: 9,
  OCT: 10,
  NOV: 11,
  DEC: 12,
};

const DAY_NAMES: Record<string, number> = {
  SUN: 0,
  MON: 1,
  TUE: 2,
  WED: 3,
  THU: 4,
  FRI: 5,
  SAT: 6,
};

export interface CronSpec {
  /** The expression as written, for error messages and storage. */
  expression: string;
  minutes: number[];
  hours: number[];
  daysOfMonth: number[];
  months: number[];
  /** 0 = Sunday. A 7 in the expression is normalised to 0. */
  daysOfWeek: number[];
  dayOfMonthRestricted: boolean;
  dayOfWeekRestricted: boolean;
}

function parseValue(
  raw: string,
  min: number,
  max: number,
  field: string,
  names?: Record<string, number>,
): number {
  const text = raw.trim().toUpperCase();
  const named = names?.[text];
  if (named !== undefined) return named;
  if (!/^\d+$/.test(text)) {
    throw new CronError(`${field}: "${raw}" is not a number${names ? ' or a known name' : ''}`);
  }
  const value = Number(text);
  if (value < min || value > max) {
    throw new CronError(`${field}: ${value} is outside ${min}-${max}`);
  }
  return value;
}

function parseField(
  raw: string,
  min: number,
  max: number,
  field: string,
  names?: Record<string, number>,
): { values: number[]; restricted: boolean } {
  const text = raw.trim();
  if (text === '') throw new CronError(`${field}: empty`);
  if (text === '*' || text === '?') {
    const all: number[] = [];
    for (let value = min; value <= max; value += 1) all.push(value);
    return { values: all, restricted: false };
  }

  const values = new Set<number>();
  for (const item of text.split(',')) {
    const part = item.trim();
    if (part === '') throw new CronError(`${field}: empty item in "${raw}"`);
    const pieces = part.split('/');
    if (pieces.length > 2) throw new CronError(`${field}: "${part}" has more than one "/"`);
    const rangePart = pieces[0] ?? '';
    const stepPart = pieces[1];

    let step = 1;
    if (stepPart !== undefined) {
      if (!/^\d+$/.test(stepPart))
        throw new CronError(`${field}: step "${stepPart}" is not a number`);
      step = Number(stepPart);
      if (step < 1) throw new CronError(`${field}: step must be at least 1`);
    }

    let low: number;
    let high: number;
    if (rangePart === '*' || rangePart === '') {
      low = min;
      high = max;
    } else if (rangePart.includes('-')) {
      const bounds = rangePart.split('-');
      if (bounds.length !== 2) throw new CronError(`${field}: "${rangePart}" is not a range`);
      const [lowRaw, highRaw] = bounds;
      if (lowRaw === undefined || highRaw === undefined) {
        throw new CronError(`${field}: "${rangePart}" is not a range`);
      }
      low = parseValue(lowRaw, min, max, field, names);
      high = parseValue(highRaw, min, max, field, names);
      if (low > high) throw new CronError(`${field}: range "${rangePart}" runs backwards`);
    } else {
      low = parseValue(rangePart, min, max, field, names);
      // "5/15" means "from 5, every 15, to the end of the field".
      high = stepPart === undefined ? low : max;
    }

    for (let value = low; value <= high; value += step) values.add(value);
  }

  return { values: [...values].sort((a, b) => a - b), restricted: true };
}

export function parseCron(expression: string): CronSpec {
  if (typeof expression !== 'string' || expression.trim() === '') {
    throw new CronError('cron expression is required, e.g. "0 2 * * *"');
  }
  const fields = expression.trim().split(/\s+/);
  if (fields.length !== 5) {
    throw new CronError(
      `cron expression needs 5 fields (minute hour day-of-month month day-of-week), got ${fields.length}`,
    );
  }
  const [minuteField, hourField, dayOfMonthField, monthField, dayOfWeekField] = fields;
  if (
    minuteField === undefined ||
    hourField === undefined ||
    dayOfMonthField === undefined ||
    monthField === undefined ||
    dayOfWeekField === undefined
  ) {
    throw new CronError('cron expression needs 5 fields');
  }

  const minutes = parseField(minuteField, 0, 59, 'minute');
  const hours = parseField(hourField, 0, 23, 'hour');
  const daysOfMonth = parseField(dayOfMonthField, 1, 31, 'day-of-month');
  const months = parseField(monthField, 1, 12, 'month', MONTH_NAMES);
  const rawDaysOfWeek = parseField(dayOfWeekField, 0, 7, 'day-of-week', DAY_NAMES);

  // 0 and 7 both mean Sunday.
  const daysOfWeek = [...new Set(rawDaysOfWeek.values.map((day) => (day === 7 ? 0 : day)))].sort(
    (a, b) => a - b,
  );

  return {
    expression: expression.trim(),
    minutes: minutes.values,
    hours: hours.values,
    daysOfMonth: daysOfMonth.values,
    months: months.values,
    daysOfWeek,
    dayOfMonthRestricted: daysOfMonth.restricted,
    dayOfWeekRestricted: rawDaysOfWeek.restricted,
  };
}
