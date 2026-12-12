/**
 * Structured evidence for the failure drills.
 *
 * Every drill emits one JSON line per phase, with the identifiers an incident
 * review needs: which job, which worker process, which attempt, which queue
 * delivery, what the job state was before and after, what artifact exists, and
 * how the failure was classified. The lines are also the redaction check: a
 * drill fails if any line it emitted contains a secret it was given.
 */

export interface DrillPhase {
  phase: string;
  jobId: string;
  workerId?: string;
  pid?: number;
  attempt?: number;
  correlationId?: string;
  queueReceiveCount?: number;
  jobStatus?: string;
  previousJobStatus?: string;
  failureCategory?: string | null;
  recoveryAt?: string;
  artifact?: { key: string; versionId: string; sha256: string; sizeBytes: number };
  detail?: Record<string, unknown>;
}

export class DrillRecorder {
  private readonly lines: string[] = [];

  constructor(
    private readonly scenario: string,
    private readonly sink: (line: string) => void = (line) => console.log(line),
  ) {}

  record(phase: DrillPhase): void {
    const line = `DRILL ${this.scenario} ${JSON.stringify({ at: new Date().toISOString(), ...phase })}`;
    this.lines.push(line);
    this.sink(line);
  }

  /** Everything this drill emitted, for assertions. */
  emitted(): readonly string[] {
    return [...this.lines];
  }

  /**
   * Fails when a value that must never be logged appears in the evidence: the
   * source password, a connection string, a receipt handle. Called by each drill
   * before it reports success.
   */
  assertNoSecrets(secrets: readonly string[]): void {
    const leaked = secrets.filter(
      (secret) => secret.length > 0 && this.lines.some((line) => line.includes(secret)),
    );
    if (leaked.length > 0) {
      throw new Error(
        `drill evidence contains ${leaked.length} value(s) that must never be logged`,
      );
    }
  }
}
