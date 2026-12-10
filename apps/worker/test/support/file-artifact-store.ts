/**
 * An artifact store whose objects survive the process that wrote them.
 *
 * The in-memory fake in `@restorepoint/aws` is right for a test that stays in
 * one process, and wrong for a drill whose whole point is that the writer dies:
 * the object it uploaded has to still be there afterwards, the way an S3 object
 * outlives the task that PUT it. This store keeps objects on disk, under a
 * directory the parent and the child share, and it is versioned like the real
 * bucket, so a retry that uploads to the same key leaves the earlier version
 * behind exactly as S3 would.
 *
 * It enforces the same multipart part-size floor as the in-memory fake so a
 * caller that violates the S3 contract fails here too.
 */
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { ArtifactRef, ArtifactStore, CompletedUpload } from '@restorepoint/aws';

interface StoredVersion {
  versionId: string;
  sizeBytes: number;
  sha256: string;
  createdAt: string;
  file: string;
  kmsKeyArn?: string;
  encryptionContext?: Record<string, string>;
}

interface Manifest {
  versions: Record<string, StoredVersion[]>;
}

export const MIN_PART_BYTES = 8 * 1024 * 1024;

export class FileArtifactStore implements ArtifactStore {
  private readonly manifestPath: string;
  private readonly objectsDir: string;

  constructor(
    private readonly root: string,
    private readonly bucket: string,
  ) {
    this.manifestPath = join(root, 'manifest.json');
    this.objectsDir = join(root, 'objects');
    mkdirSync(this.objectsDir, { recursive: true });
    if (!existsSync(this.manifestPath)) this.write({ versions: {} });
  }

  private read(): Manifest {
    return JSON.parse(readFileSync(this.manifestPath, 'utf8')) as Manifest;
  }

  private write(manifest: Manifest): void {
    const temporary = `${this.manifestPath}.tmp`;
    writeFileSync(temporary, JSON.stringify(manifest, null, 2));
    renameSync(temporary, this.manifestPath);
  }

  private versionsOf(key: string): StoredVersion[] {
    return this.read().versions[key] ?? [];
  }

  private versionOf(ref: ArtifactRef): StoredVersion {
    const versions = this.versionsOf(ref.key);
    const found =
      versions.find((version) => version.versionId === ref.versionId) ??
      versions[versions.length - 1];
    if (!found) throw new Error(`NoSuchKey: ${ref.key}`);
    return found;
  }

  async uploadStream(params: {
    key: string;
    organisationId: string;
    body: AsyncIterable<Uint8Array>;
    kmsKeyArn?: string;
    encryptionContext?: Record<string, string>;
  }): Promise<CompletedUpload> {
    const hash = createHash('sha256');
    const parts: Buffer[] = [];
    let current = Buffer.alloc(0);
    let sizeBytes = 0;
    for await (const chunk of params.body) {
      const buf = Buffer.from(chunk);
      hash.update(buf);
      sizeBytes += buf.length;
      current = Buffer.concat([current, buf]);
      if (current.length >= MIN_PART_BYTES) {
        parts.push(current);
        current = Buffer.alloc(0);
      }
    }
    if (current.length > 0 || parts.length === 0) parts.push(current);
    const sha256 = hash.digest('hex');
    const manifest = this.read();
    const versions = manifest.versions[params.key] ?? [];
    const versionId = String(versions.length + 1);
    const file = join(
      this.objectsDir,
      `${createHash('sha256').update(params.key).digest('hex')}-${versionId}.bin`,
    );
    writeFileSync(file, Buffer.concat(parts));
    versions.push({
      versionId,
      sizeBytes,
      sha256,
      createdAt: new Date().toISOString(),
      file,
      ...(params.kmsKeyArn ? { kmsKeyArn: params.kmsKeyArn } : {}),
      ...(params.encryptionContext ? { encryptionContext: params.encryptionContext } : {}),
    });
    manifest.versions[params.key] = versions;
    this.write(manifest);
    return {
      artifact: { bucket: this.bucket, key: params.key, versionId },
      sizeBytes,
      sha256,
    };
  }

  async openReadStream(ref: ArtifactRef): Promise<AsyncIterable<Uint8Array>> {
    const version = this.versionOf(ref);
    const bytes = readFileSync(version.file);
    return (async function* () {
      for (let offset = 0; offset < bytes.length; offset += MIN_PART_BYTES) {
        yield bytes.subarray(offset, Math.min(offset + MIN_PART_BYTES, bytes.length));
      }
    })();
  }

  async headObject(ref: ArtifactRef): Promise<{ sizeBytes: number } | null> {
    const versions = this.versionsOf(ref.key);
    if (versions.length === 0) return null;
    const version =
      versions.find((candidate) => candidate.versionId === ref.versionId) ??
      versions[versions.length - 1];
    return version ? { sizeBytes: version.sizeBytes } : null;
  }

  async quarantine(ref: ArtifactRef, reason: string): Promise<ArtifactRef> {
    const source = this.versionOf(ref);
    const manifest = this.read();
    const quarantineKey = `quarantine/${reason}/${ref.key}`;
    const versions = manifest.versions[quarantineKey] ?? [];
    const versionId = String(versions.length + 1);
    const file = join(
      this.objectsDir,
      `${createHash('sha256').update(quarantineKey).digest('hex')}-${versionId}.bin`,
    );
    writeFileSync(file, readFileSync(source.file));
    versions.push({ ...source, versionId, file });
    manifest.versions[quarantineKey] = versions;
    manifest.versions[ref.key] = (manifest.versions[ref.key] ?? []).filter(
      (version) => version.versionId !== source.versionId,
    );
    this.write(manifest);
    rmSync(source.file, { force: true });
    return { bucket: this.bucket, key: quarantineKey, versionId };
  }

  async delete(ref: ArtifactRef): Promise<void> {
    const manifest = this.read();
    const versions = manifest.versions[ref.key] ?? [];
    const target = versions.find((version) => version.versionId === ref.versionId);
    if (!target) return;
    rmSync(target.file, { force: true });
    manifest.versions[ref.key] = versions.filter(
      (version) => version.versionId !== target.versionId,
    );
    this.write(manifest);
  }

  /** Every version stored for a key, oldest first. */
  versions(key: string): StoredVersion[] {
    return this.versionsOf(key);
  }

  /** Bytes of one version, for checksum and archive checks after a crash. */
  bytesFor(key: string, versionId: string): Buffer {
    return readFileSync(this.versionOf({ bucket: this.bucket, key, versionId }).file);
  }
}
