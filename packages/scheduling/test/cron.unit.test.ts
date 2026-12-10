/**
 * Cron parsing and next-run computation.
 *
 * The cases that matter are the ones a person would get wrong by hand: a time
 * that does not exist on the day the clocks go forward, a time that happens
 * twice when they go back, month-end rules, and the day-of-month/day-of-week
 * "either" rule that surprises everyone the first time.
 */
import { strict as assert } from 'node:assert';
import { test } from 'node:test';
import {
  assertTimezone,
  CronError,
  isTimezone,
  nextOccurrence,
  parseCron,
  TimezoneError,
} from '../src/index';

const at = (iso: string): Date => new Date(iso);

test('parses lists, ranges, steps and names', () => {
  const spec = parseCron('0,30 9-17/4 * JAN-MAR MON-FRI');
  assert.deepEqual(spec.minutes, [0, 30]);
  assert.deepEqual(spec.hours, [9, 13, 17]);
  assert.deepEqual(spec.months, [1, 2, 3]);
  assert.deepEqual(spec.daysOfWeek, [1, 2, 3, 4, 5]);
  assert.equal(spec.dayOfMonthRestricted, false);
  assert.equal(spec.dayOfWeekRestricted, true);
});

test('treats 7 as Sunday and keeps 0', () => {
  assert.deepEqual(parseCron('0 0 * * 7').daysOfWeek, [0]);
  assert.deepEqual(parseCron('0 0 * * 0,7').daysOfWeek, [0]);
  assert.deepEqual(parseCron('0 0 * * SUN').daysOfWeek, [0]);
});

test('"5/15" runs from 5 to the end of the field', () => {
  assert.deepEqual(parseCron('5/15 * * * *').minutes, [5, 20, 35, 50]);
});

test('refuses what it cannot run, with a message that says why', () => {
  assert.throws(() => parseCron(''), CronError);
  assert.throws(() => parseCron('* * * *'), /needs 5 fields/);
  assert.throws(() => parseCron('0 0 0 * * *'), /needs 5 fields/);
  assert.throws(() => parseCron('60 * * * *'), /minute: 60 is outside 0-59/);
  assert.throws(() => parseCron('* 24 * * *'), /hour: 24 is outside 0-23/);
  assert.throws(() => parseCron('* * 0 * *'), /day-of-month: 0 is outside 1-31/);
  assert.throws(() => parseCron('* * * 13 *'), /month: 13 is outside 1-12/);
  assert.throws(() => parseCron('* * * * 8'), /day-of-week: 8 is outside 0-7/);
  assert.throws(() => parseCron('5-1 * * * *'), /runs backwards/);
  assert.throws(() => parseCron('*/0 * * * *'), /step must be at least 1/);
  assert.throws(() => parseCron('@daily'), /needs 5 fields/);
  assert.throws(() => parseCron('* * * * MON#2'), /not a number or a known name/);
});

test('time zones are IANA names, not offsets', () => {
  assert.doesNotThrow(() => assertTimezone('Africa/Johannesburg'));
  assert.doesNotThrow(() => assertTimezone('UTC'));
  assert.equal(isTimezone('Europe/London'), true);
  assert.equal(isTimezone('+02:00'), false);
  assert.equal(isTimezone('Mars/Phobos'), false);
  assert.equal(isTimezone(''), false);
  assert.throws(() => assertTimezone('+02:00'), TimezoneError);
});

test('the next run respects the zone it is written in', () => {
  // 02:00 in Johannesburg is 00:00 UTC, and the zone has no daylight saving.
  const next = nextOccurrence(parseCron('0 2 * * *'), {
    after: at('2027-01-01T00:00:00.000Z'),
    timezone: 'Africa/Johannesburg',
  });
  assert.equal(next.toISOString(), '2027-01-02T00:00:00.000Z');

  // 09:00 in New York in January is 14:00 UTC.
  const nyMorning = nextOccurrence(parseCron('0 9 * * *'), {
    after: at('2027-01-10T00:00:00.000Z'),
    timezone: 'America/New_York',
  });
  assert.equal(nyMorning.toISOString(), '2027-01-10T14:00:00.000Z');
});

test('a time that does not exist on spring-forward day does not run that day', () => {
  // 2027-03-14: 02:00 EST jumps to 03:00 EDT, so 02:30 never happens.
  const next = nextOccurrence(parseCron('30 2 * * *'), {
    after: at('2027-03-13T12:00:00.000Z'),
    timezone: 'America/New_York',
  });
  assert.equal(next.toISOString(), '2027-03-15T06:30:00.000Z');
});

test('a time that happens twice on fall-back day runs once, at the first', () => {
  // 2027-11-07: 01:30 happens at 05:30Z (EDT) and again at 06:30Z (EST).
  const next = nextOccurrence(parseCron('30 1 * * *'), {
    after: at('2027-11-06T12:00:00.000Z'),
    timezone: 'America/New_York',
  });
  assert.equal(next.toISOString(), '2027-11-07T05:30:00.000Z');
});

test('a result is always strictly later than the instant asked from', () => {
  const spec = parseCron('*/15 * * * *');
  const first = nextOccurrence(spec, { after: at('2027-01-01T00:07:30.000Z'), timezone: 'UTC' });
  assert.equal(first.toISOString(), '2027-01-01T00:15:00.000Z');
  const second = nextOccurrence(spec, { after: first, timezone: 'UTC' });
  assert.equal(second.toISOString(), '2027-01-01T00:30:00.000Z');
});

test('day-of-month and day-of-week together mean either, not both', () => {
  // 2027-01-01 is a Friday, so the next "1st or Monday" is Monday the 4th.
  const next = nextOccurrence(parseCron('0 0 1 * 1'), {
    after: at('2027-01-01T00:00:01.000Z'),
    timezone: 'UTC',
  });
  assert.equal(next.toISOString(), '2027-01-04T00:00:00.000Z');
});

test('month ends and leap days are handled by the calendar, not by arithmetic', () => {
  const monthly = nextOccurrence(parseCron('0 0 31 * *'), {
    after: at('2027-01-31T00:00:01.000Z'),
    timezone: 'UTC',
  });
  // February has no 31st, so the next run is 31 March.
  assert.equal(monthly.toISOString(), '2027-03-31T00:00:00.000Z');

  const leap = nextOccurrence(parseCron('0 0 29 2 *'), {
    after: at('2027-03-01T00:00:00.000Z'),
    timezone: 'UTC',
  });
  assert.equal(leap.toISOString(), '2028-02-29T00:00:00.000Z');
});

test('an expression that can never fire is refused instead of looping forever', () => {
  assert.throws(
    () =>
      nextOccurrence(parseCron('0 0 30 2 *'), {
        after: at('2027-01-01T00:00:00.000Z'),
        timezone: 'UTC',
      }),
    /no occurrence/,
  );
});
