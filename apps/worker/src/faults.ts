/**
 * Failure injection for the backup path.
 *
 * Drills need the worker to fail at one named place, at one named moment, and
 * nowhere else. Ad-hoc patches inside a test cannot do that without changing the
 * code under test, so the production path carries optional, named checkpoints
 * that do nothing unless an injector is supplied. A worker built by
 * `main.ts` never supplies one.
 *
 * Rules that keep this honest:
 *   - the checkpoints are part of the real code path, so a drill that fires at
 *     "artifact.commit" has really reached the commit, with everything before it
 *     already done;
 *   - an injector refuses to be created when NODE_ENV is production, so a
 *     misconfigured deployment cannot arm one;
 *   - the plan is deterministic: each point fires a fixed number of times, in
 *     order, and the injector records what it fired so a test can assert the
 *     failure happened where it said it did.
 */

export const FAULT_POINTS = [
  /** Before the worker opens a connection to the source database. */
  'source.connect',
  /** Before pg_dump is started. */
  'dump.exec',
  /** After the first bytes arrive from pg_dump. */
  'dump.stream',
  /** Before the artifact upload starts. */
  's3.upload',
  /** Before the artifact, status, audit and outbox rows are committed. */
  'artifact.commit',
  /** Before a job status transition is written. */
  'job.transition',
  /** Before an outbox row is published to its queue. */
  'outbox.publish',
  /** After the commit and before the queue message is acknowledged. */
  'queue.ack',
  /** Before the verification request is dispatched. */
  'verification.dispatch',
] as const;

export type FaultPoint = (typeof FAULT_POINTS)[number];

export type FaultAction = 'throw' | 'hang';

export interface FaultPlan {
  point: FaultPoint;
  /** How many times the point fires before it is spent. Defaults to one. */
  times?: number;
  /**
   * `throw` fails the operation with a FaultInjected error; `hang` never
   * returns, which models a process that has to be killed rather than one that
   * reports a failure.
   */
  action?: FaultAction;
}

export class FaultInjectionRefused extends Error {
  override name = 'FaultInjectionRefused';
}

export class FaultInjected extends Error {
  override name = 'FaultInjected';
  constructor(
    public readonly point: FaultPoint,
    public readonly context: Record<string, unknown>,
  ) {
    super(`fault injected at ${point}`);
  }
}

export interface FaultInjectionEnvironment {
  nodeEnv: string;
}

/** Failure injection is a test facility; production refuses to arm it. */
export function assertFaultInjectionAllowed(environment: FaultInjectionEnvironment): void {
  if (environment.nodeEnv === 'production') {
    throw new FaultInjectionRefused('failure injection is refused when NODE_ENV is production');
  }
}

export class FaultInjector {
  private readonly remaining = new Map<FaultPoint, number>();
  private readonly actions = new Map<FaultPoint, FaultAction>();
  private readonly firedPoints: FaultPoint[] = [];
  private readonly seen = new Map<FaultPoint, number>();

  constructor(plans: readonly FaultPlan[], environment: FaultInjectionEnvironment) {
    assertFaultInjectionAllowed(environment);
    for (const plan of plans) {
      this.remaining.set(plan.point, (this.remaining.get(plan.point) ?? 0) + (plan.times ?? 1));
      this.actions.set(plan.point, plan.action ?? 'throw');
    }
  }

  /** Points this injector fired, in order, for assertions and evidence. */
  fired(): readonly FaultPoint[] {
    return [...this.firedPoints];
  }

  /**
   * Reaches a checkpoint. With nothing armed for this point it returns at once,
   * so the production path pays one map lookup. With a plan armed it either
   * throws FaultInjected or never returns.
   */
  async trip(point: FaultPoint, context: Record<string, unknown> = {}): Promise<void> {
    const left = this.remaining.get(point) ?? 0;
    if (left <= 0) return;
    this.remaining.set(point, left - 1);
    this.seen.set(point, (this.seen.get(point) ?? 0) + 1);
    this.firedPoints.push(point);
    if ((this.actions.get(point) ?? 'throw') === 'hang') {
      // Never resolves: the process has to be killed, which is what a drill
      // wants when it models an abrupt death rather than a reported failure.
      await new Promise<never>(() => undefined);
    }
    throw new FaultInjected(point, context);
  }
}

export function createFaultInjector(
  plans: readonly FaultPlan[],
  environment: FaultInjectionEnvironment,
): FaultInjector {
  return new FaultInjector(plans, environment);
}

/**
 * Passes a dump stream through unchanged, firing a checkpoint after the first
 * chunk. Used to fail a dump part-way through streaming rather than before it
 * starts.
 */
export async function* tripAfterFirstChunk(
  body: AsyncIterable<Uint8Array>,
  faults: FaultInjector | undefined,
  point: FaultPoint,
  context: Record<string, unknown> = {},
): AsyncIterable<Uint8Array> {
  let seen = 0;
  for await (const chunk of body) {
    yield chunk;
    seen += 1;
    if (seen === 1) await faults?.trip(point, { ...context, bytes: chunk.length });
  }
}
