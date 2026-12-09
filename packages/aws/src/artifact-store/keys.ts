/**
 * Artifact key layout (ADR 0006): org/<org_id>/db/<instance_id>/<job_id>.dump
 * on a shared bucket. One builder, used by the backup writer and the
 * verification/restore readers, so nobody constructs a cross-org key by hand.
 */
export function buildArtifactKey(params: {
  organisationId: string;
  databaseInstanceId: string;
  backupJobId: string;
}): string {
  return `org/${params.organisationId}/db/${params.databaseInstanceId}/${params.backupJobId}.dump`;
}

export const QUARANTINE_PREFIX = 'quarantine/';
