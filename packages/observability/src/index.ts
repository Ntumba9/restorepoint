/**
 * The logging, metric and trace-context primitives shared by the API and the
 * workers.
 *
 * What this is not: an OpenTelemetry SDK. There is no collector to send spans
 * to, and a tracing library with nowhere to export is a dependency that
 * pretends. What it is: structured lines with a level that is actually
 * enforced, redaction by field name, CloudWatch EMF metrics that need no agent,
 * and the W3C trace context that makes one request's work findable across the
 * API, the outbox row, the queue message and the worker that runs it.
 */
export { currentTrace, currentTraceparent, runWithTrace } from './context';
export { createLogger, redactFields } from './logger';
export type { Logger, LoggerOptions, LogFields, LogLevel } from './logger';
export { ALLOWED_DIMENSIONS, MetricDimensionError, createEmfDocument } from './metrics';
export type { Dimensions, DimensionName, EmfDocument, MetricDatum, MetricUnit } from './metrics';
export {
  childTrace,
  formatTraceparent,
  newSpanId,
  newTraceId,
  parseTraceparent,
  startTrace,
} from './trace';
export type { TraceContext } from './trace';
