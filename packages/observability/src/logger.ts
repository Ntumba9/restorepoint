import { createEmfDocument, type Dimensions, type MetricDatum } from './metrics';

export type LogLevel = 'debug' | 'info' | 'warn' | 'error';

export interface LogFields {
  [key: string]: unknown;
}

export interface Logger {
  debug(event: string, fields?: LogFields): void;
  info(event: string, fields?: LogFields): void;
  warn(event: string, fields?: LogFields): void;
  error(event: string, fields?: LogFields): void;
  /** A copy of this logger with fields on every line, such as a trace id. */
  child(bindings: LogFields): Logger;
  /** Emits a CloudWatch EMF line. */
  metric(metrics: MetricDatum[], dimensions?: Dimensions, fields?: LogFields): void;
  level(): LogLevel;
}

export interface LoggerOptions {
  service: string;
  role?: string;
  level?: LogLevel;
  format?: 'json' | 'pretty';
  namespace?: string;
  base?: LogFields;
  /** Where a rendered line goes. Defaults to stdout. */
  sink?: (line: string) => void;
  now?: () => Date;
}

const LEVEL_WEIGHT: Record<LogLevel, number> = { debug: 10, info: 20, warn: 30, error: 40 };

/**
 * Field names whose values never reach a log line. The match is by name, not by
 * value, because a value-shaped filter misses the case that matters: a
 * connection string built at runtime with the password in it.
 */
const REDACTED_KEY =
  /pass(word|phrase)?|secret|token|authorization|cookie|api[-_]?key|private[-_]?key|connection[-_]?string|credentials?/i;
const REDACTED = '[redacted]';
const MAX_DEPTH = 6;

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return (
    typeof value === 'object' &&
    value !== null &&
    !Array.isArray(value) &&
    !(value instanceof Error)
  );
}

/**
 * Copies fields, replacing the value of any sensitive key. Errors become a
 * name, message and stack, because `JSON.stringify(new Error(...))` is `{}` and
 * a log line that loses the failure is worse than no line.
 */
export function redactFields(fields: LogFields, depth = 0): LogFields {
  const output: LogFields = {};
  for (const [key, value] of Object.entries(fields)) {
    if (REDACTED_KEY.test(key)) {
      output[key] = REDACTED;
      continue;
    }
    if (value instanceof Error) {
      output[key] = { name: value.name, message: value.message, stack: value.stack };
      continue;
    }
    if (Array.isArray(value)) {
      output[key] =
        depth >= MAX_DEPTH
          ? '[truncated]'
          : value.map((item) => (isPlainObject(item) ? redactFields(item, depth + 1) : item));
      continue;
    }
    if (isPlainObject(value)) {
      output[key] = depth >= MAX_DEPTH ? '[truncated]' : redactFields(value, depth + 1);
      continue;
    }
    output[key] = value;
  }
  return output;
}

function renderPretty(level: LogLevel, event: string, fields: LogFields, time: string): string {
  const rest = Object.entries(fields)
    .map(([key, value]) => `${key}=${typeof value === 'string' ? value : JSON.stringify(value)}`)
    .join(' ');
  return `${time} ${level.toUpperCase().padEnd(5)} ${event}${rest ? ` ${rest}` : ''}`;
}

export function createLogger(options: LoggerOptions): Logger {
  const level = options.level ?? 'info';
  const format = options.format ?? 'json';
  const sink = options.sink ?? ((line: string) => console.log(line));
  const now = options.now ?? (() => new Date());
  const namespace = options.namespace ?? 'RestorePoint';
  const base: LogFields = {
    service: options.service,
    ...(options.role ? { role: options.role } : {}),
    ...(options.base ?? {}),
  };

  const emit = (lineLevel: LogLevel, event: string, fields: LogFields): void => {
    if (LEVEL_WEIGHT[lineLevel] < LEVEL_WEIGHT[level]) return;
    const time = now().toISOString();
    const merged = { ...base, ...fields };
    if (format === 'pretty') {
      sink(renderPretty(lineLevel, event, redactFields(merged), time));
      return;
    }
    sink(JSON.stringify({ time, level: lineLevel, event, ...redactFields(merged) }));
  };

  return {
    debug: (event, fields) => emit('debug', event, fields ?? {}),
    info: (event, fields) => emit('info', event, fields ?? {}),
    warn: (event, fields) => emit('warn', event, fields ?? {}),
    error: (event, fields) => emit('error', event, fields ?? {}),
    child: (bindings) =>
      createLogger({
        ...options,
        base: { ...base, ...bindings },
        level,
        format,
        sink,
        now,
        namespace,
      }),
    metric: (metrics, dimensions, fields) => {
      if (LEVEL_WEIGHT.info < LEVEL_WEIGHT[level]) return;
      const document = createEmfDocument({
        namespace,
        metrics,
        dimensions: dimensions ?? {},
        timestamp: now(),
        fields: redactFields({ ...base, ...(fields ?? {}) }),
      });
      sink(
        JSON.stringify({ time: now().toISOString(), level: 'info', event: 'metric', ...document }),
      );
    },
    level: () => level,
  };
}
