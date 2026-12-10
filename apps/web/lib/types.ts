/**
 * The shapes the API returns. Kept in one file so a field the API stops sending
 * is a type error here rather than a blank cell on a page.
 */
export interface DatabaseInstance {
  id: string;
  name: string;
  engine: string;
  host: string;
  port: number;
  databaseName: string;
  username: string;
  sslMode: string;
  environmentTag: string;
  status: string;
  lastConnectionCheckAt: string | null;
  lastConnectionError: string | null;
  createdAt: string;
}

export interface RecoveryPointStatus {
  databaseInstanceId: string;
  name: string;
  lastVerifiedBackupAt: string | null;
  lastVerifiedBackupId: string | null;
  ageSeconds: number | null;
  verifiedBackups: number;
  expiredBackups: number;
  unverifiedOrFailedBackups: number;
}

export interface RestoreJob {
  id: string;
  status: string;
  requestedAt: string;
  approvedAt: string | null;
  readyAt: string | null;
  rtoTargetMinutes: number | null;
  rtoActualMinutes: number | null;
  targetDescription: string;
  backupArtifactId: string;
}
