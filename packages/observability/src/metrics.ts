/**
 * CloudWatch Embedded Metric Format.
 *
 * The deployment already alarms through CloudWatch, and the platform pays for
 * no metrics backend. EMF is the shape that turns a log line into a metric with
 * no agent, no sidecar and no extra service: CloudWatch extracts it, every
 * other log sink keeps reading it as JSON.
 *
 * Dimensions are a closed list on purpose. A metric dimensioned on an
 * organisation id, an instance id or a job id is one custom metric per row,
 * which is how a metrics bill grows without anyone noticing. Anything that
 * varies per customer belongs in the log line next to the metric, not in its
 * dimensions.
 */
export type MetricUnit = 'Count' | 'None' | 'Seconds' | 'Milliseconds' | 'Bytes' | 'Percent';

export interface MetricDatum {
  name: string;
  value: number;
  unit?: MetricUnit;
}

/** The only dimension names a metric may carry. */
export const ALLOWED_DIMENSIONS = ['service', 'role', 'queue', 'eventType', 'outcome'] as const;
export type DimensionName = (typeof ALLOWED_DIMENSIONS)[number];
export type Dimensions = Partial<Record<DimensionName, string>>;

export interface EmfDocument {
  _aws: {
    Timestamp: number;
    CloudWatchMetrics: {
      Namespace: string;
      Dimensions: string[][];
      Metrics: { Name: string; Unit: MetricUnit }[];
    }[];
  };
  [key: string]: unknown;
}

export class MetricDimensionError extends Error {}

/**
 * Builds the EMF body for one log line: the dimensions and the metric values as
 * top-level fields, with the declaration under `_aws`. Extra fields travel
 * alongside and are not turned into dimensions.
 */
export function createEmfDocument(options: {
  namespace: string;
  metrics: MetricDatum[];
  dimensions: Dimensions;
  timestamp?: Date;
  fields?: Record<string, unknown>;
}): EmfDocument {
  const { namespace, metrics, dimensions, timestamp, fields } = options;
  if (metrics.length === 0) {
    throw new MetricDimensionError('an EMF document needs at least one metric');
  }
  const names = Object.keys(dimensions).sort();
  for (const name of names) {
    if (!(ALLOWED_DIMENSIONS as readonly string[]).includes(name)) {
      throw new MetricDimensionError(
        `dimension "${name}" is not in the allowed list (${ALLOWED_DIMENSIONS.join(', ')}); ` +
          'a per-customer value belongs in the log fields, not the dimensions',
      );
    }
  }
  const document: EmfDocument = {
    _aws: {
      Timestamp: (timestamp ?? new Date()).getTime(),
      CloudWatchMetrics: [
        {
          Namespace: namespace,
          Dimensions: names.length > 0 ? [names] : [],
          Metrics: metrics.map((metric) => ({ Name: metric.name, Unit: metric.unit ?? 'None' })),
        },
      ],
    },
    ...(fields ?? {}),
  };
  for (const name of names) document[name] = dimensions[name as DimensionName];
  for (const metric of metrics) {
    if (typeof metric.value !== 'number' || !Number.isFinite(metric.value)) {
      throw new MetricDimensionError(`metric "${metric.name}" is not a finite number`);
    }
    document[metric.name] = metric.value;
  }
  return document;
}
