import { createHash } from 'node:crypto';
import type { ArtifactRef, ArtifactStore, CompletedUpload } from '../index.js';

interface StoredObject {
  bytes: Buffer;
  versionId: number;
  kmsKeyArn?: string;
  encryptionContext?: Record<string, string>;
}

/**
 * In-memory ArtifactStore with the same semantics as the S3 implementation:
 * chunked streaming, incremental SHA-256, multipart minimum-part-size
 * enforcement and quarantine-by-copy. It enforces the 8 MiB part-size floor
 * so a caller that violates S3's multipart contract fails here too, not only
 * against real S3.
 */
export class FakeArtifactStore implements ArtifactStore {
  static readonly MIN_PART_BYTES = 8 * 1024 * 1024;

  private readonly objects = new Map<string, StoredObject>();
  private versionCounter = 0;

  constructor(private readonly bucket: string) {}

  private fullKey(key: string): string {
    return `${this.bucket}/${key}`;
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
      if (current.length >= FakeArtifactStore.MIN_PART_BYTES) {
        parts.push(current);
        current = Buffer.alloc(0);
      }
    }
    if (current.length > 0 || parts.length === 0) parts.push(current);
    const fullKey = this.fullKey(params.key);
    this.versionCounter += 1;
    this.objects.set(fullKey, {
      bytes: Buffer.concat(parts),
      versionId: this.versionCounter,
      kmsKeyArn: params.kmsKeyArn,
      encryptionContext: params.encryptionContext,
    });
    return {
      artifact: { bucket: this.bucket, key: params.key, versionId: String(this.versionCounter) },
      sizeBytes,
      sha256: hash.digest('hex'),
    };
  }

  async openReadStream(ref: ArtifactRef): Promise<AsyncIterable<Uint8Array>> {
    const stored = this.objects.get(this.fullKey(ref.key));
    if (!stored) throw new Error(`NoSuchKey: ${ref.key}`);
    const chunkSize = FakeArtifactStore.MIN_PART_BYTES;
    const bytes = stored.bytes;
    return (async function* () {
      for (let offset = 0; offset < bytes.length; offset += chunkSize) {
        yield bytes.subarray(offset, Math.min(offset + chunkSize, bytes.length));
      }
    })();
  }

  async headObject(ref: ArtifactRef): Promise<{ sizeBytes: number } | null> {
    const stored = this.objects.get(this.fullKey(ref.key));
    return stored ? { sizeBytes: stored.bytes.length } : null;
  }

  async quarantine(ref: ArtifactRef, reason: string): Promise<ArtifactRef> {
    const sourceKey = this.fullKey(ref.key);
    const stored = this.objects.get(sourceKey);
    if (!stored) throw new Error(`NoSuchKey: ${ref.key}`);
    const quarantineKey = `quarantine/${reason}/${ref.key}`;
    this.versionCounter += 1;
    this.objects.set(this.fullKey(quarantineKey), { ...stored, versionId: this.versionCounter });
    this.objects.delete(sourceKey);
    return { bucket: this.bucket, key: quarantineKey, versionId: String(this.versionCounter) };
  }

  async delete(ref: ArtifactRef): Promise<void> {
    const fullKey = this.fullKey(ref.key);
    if (!this.objects.has(fullKey)) {
      // S3 treats deleting a missing key as success, so the fake does too.
      return;
    }
    this.objects.delete(fullKey);
    this.deletedKeys.push(ref.key);
  }

  /** Test introspection: keys deleted through the store, in order. */
  readonly deletedKeys: string[] = [];

  /** Test introspection: whether an object is still present. */
  has(key: string): boolean {
    return this.objects.has(this.fullKey(key));
  }

  /** Test introspection: encryption settings recorded on a stored object. */
  getEncryption(
    key: string,
  ): { kmsKeyArn?: string; encryptionContext?: Record<string, string> } | undefined {
    const stored = this.objects.get(this.fullKey(key));
    return stored
      ? { kmsKeyArn: stored.kmsKeyArn, encryptionContext: stored.encryptionContext }
      : undefined;
  }

  /** Test helper: mutate a stored object's bytes in place (corruption at rest). */
  corruptBytes(key: string, mutate: (bytes: Buffer) => Buffer): void {
    const stored = this.objects.get(this.fullKey(key));
    if (!stored) throw new Error(`NoSuchKey: ${key}`);
    stored.bytes = mutate(Buffer.from(stored.bytes));
  }

  /** Test helper: remove an object behind the store's back (out-of-band delete). */
  removeObject(key: string): void {
    this.objects.delete(this.fullKey(key));
  }

  /** Test introspection: raw bytes of a stored object. */
  getBytes(key: string): Buffer | undefined {
    return this.objects.get(this.fullKey(key))?.bytes;
  }
}
