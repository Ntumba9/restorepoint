/**
 * Time zone arithmetic on top of Intl, with no dependency.
 *
 * A cron expression names a wall-clock time ("02:00"), and a schedule stores
 * the zone it means ("Africa/Johannesburg"). Turning that into an instant
 * needs two things: the offset in force at a given moment, and the inverse,
 * which local wall-clock times a moment has (none in a spring-forward gap, two
 * in a fall-back overlap). Both come from Intl.DateTimeFormat, which carries
 * the IANA database through the runtime's ICU data.
 */
export class TimezoneError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'TimezoneError';
  }
}

export interface LocalParts {
  year: number;
  month: number;
  day: number;
  hour: number;
  minute: number;
  second: number;
}

const formatters = new Map<string, Intl.DateTimeFormat>();

function formatterFor(timezone: string): Intl.DateTimeFormat {
  const existing = formatters.get(timezone);
  if (existing) return existing;
  const formatter = new Intl.DateTimeFormat('en-US', {
    timeZone: timezone,
    hourCycle: 'h23',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
  });
  formatters.set(timezone, formatter);
  return formatter;
}

/**
 * Rejects anything that is not an IANA zone name. Offsets such as "+02:00" are
 * refused on purpose: a schedule that stores an offset silently changes its
 * firing time when daylight saving shifts, which is the bug explicit zones are
 * meant to prevent.
 */
export function assertTimezone(timezone: unknown): asserts timezone is string {
  if (typeof timezone !== 'string' || timezone.trim() === '') {
    throw new TimezoneError('timezone is required, e.g. Europe/London');
  }
  if (timezone === 'UTC') return;
  if (!/^[A-Za-z][A-Za-z0-9_+-]*(\/[A-Za-z0-9_+-]+)+$/.test(timezone)) {
    throw new TimezoneError(
      `"${timezone}" is not an IANA time zone name (expected something like Europe/London or America/New_York)`,
    );
  }
  try {
    formatterFor(timezone);
  } catch {
    throw new TimezoneError(`"${timezone}" is not a time zone this runtime knows`);
  }
}

export function isTimezone(timezone: unknown): boolean {
  try {
    assertTimezone(timezone);
    return true;
  } catch {
    return false;
  }
}

/** The wall-clock reading in `timezone` at the instant `instant`. */
export function localParts(instant: Date, timezone: string): LocalParts {
  const parts = formatterFor(timezone).formatToParts(instant);
  const pick = (type: Intl.DateTimeFormatPartTypes): number => {
    const found = parts.find((part) => part.type === type);
    if (!found) throw new TimezoneError(`could not read ${type} for ${timezone}`);
    return Number(found.value);
  };
  return {
    year: pick('year'),
    month: pick('month'),
    day: pick('day'),
    hour: pick('hour'),
    minute: pick('minute'),
    second: pick('second'),
  };
}

/**
 * Offset in milliseconds such that `localWallClock = instant + offset`. Read at
 * whole seconds, because that is the resolution the formatter returns.
 */
export function offsetMs(instant: Date, timezone: string): number {
  const parts = localParts(instant, timezone);
  const asIfUtc = Date.UTC(
    parts.year,
    parts.month - 1,
    parts.day,
    parts.hour,
    parts.minute,
    parts.second,
  );
  return asIfUtc - Math.floor(instant.getTime() / 1000) * 1000;
}

/**
 * Every instant whose wall-clock reading in `timezone` equals `wanted`.
 * Empty in a spring-forward gap, one normally, two in a fall-back overlap.
 */
export function localInstants(wanted: Omit<LocalParts, 'second'>, timezone: string): Date[] {
  const naive = Date.UTC(wanted.year, wanted.month - 1, wanted.day, wanted.hour, wanted.minute, 0);
  const offsets = new Set<number>();
  // Probe a day either side so both offsets around a transition are seen.
  for (const hours of [-36, -12, 0, 12, 36]) {
    offsets.add(offsetMs(new Date(naive + hours * 3_600_000), timezone));
  }
  const found: Date[] = [];
  for (const offset of offsets) {
    const instant = new Date(naive - offset);
    const parts = localParts(instant, timezone);
    const matches =
      parts.year === wanted.year &&
      parts.month === wanted.month &&
      parts.day === wanted.day &&
      parts.hour === wanted.hour &&
      parts.minute === wanted.minute;
    if (!matches) continue;
    if (!found.some((other) => other.getTime() === instant.getTime())) found.push(instant);
  }
  found.sort((a, b) => a.getTime() - b.getTime());
  return found;
}
