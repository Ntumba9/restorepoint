import { createHash } from 'node:crypto';
import {
  AbortMultipartUploadCommand,
  CompleteMultipartUploadCommand,
  CopyObjectCommand,
  CreateMultipartUploadCommand,
  DeleteObjectCommand,
  GetObjectCommand,
  HeadObjectCommand,
  S3Client,
  UploadPartCommand,
  type CompletedPart,
} from '@aws-sdk/client-s3';
import type { ArtifactRef, ArtifactStore, CompletedUpload } from '../index.js';

const PART_BYTES = 16 * 1024 * 1024; // 16 MiB parts per the lifecycle spec

export interface AwsClientConfig {
  region: string;
  endpoint?: string;
}

/**
 * S3 ArtifactStore: streaming multipart upload with incremental SHA-256.
 * Bytes pass through exactly once, in part-sized buffers, so a multi-GB dump
 * never sits in memory. On any failure the multipart upload is aborted so
 * orphaned parts never accumulate (and never bill).
 *
 * Encryption at rest is SSE-KMS: the organisation data key ARN is passed as
 * ServerSideEncryption aws:kms on the create-multipart call. Client-side
 * encryption is the enterprise-tier feature and is deliberately not here.
 */
export class S3ArtifactStore implements ArtifactStore {
  private readonly client: S3Client;

  constructor(
    private readonly bucket: string,
    config: AwsClientConfig,
  ) {
    this.client = new S3Client({
      region: config.region,
      ...(config.endpoint ? { endpoint: config.endpoint, forcePathStyle: true } : {}),
    });
  }

  async uploadStream(params: {
    key: string;
    organisationId: string;
    body: AsyncIterable<Uint8Array>;
    kmsKeyArn?: string;
    encryptionContext?: Record<string, string>;
  }): Promise<CompletedUpload> {
    const create = await this.client.send(
      new CreateMultipartUploadCommand({
        Bucket: this.bucket,
        Key: params.key,
        ...(params.kmsKeyArn
          ? {
              ServerSideEncryption: 'aws:kms',
              SSEKMSKeyId: params.kmsKeyArn,
              ...(params.encryptionContext
                ? {
                    SSEKMSEncryptionContext: Buffer.from(
                      JSON.stringify(params.encryptionContext),
                    ).toString('base64'),
                  }
                : {}),
            }
          : {}),
        Metadata: { organisation_id: params.organisationId },
      }),
    );
    const uploadId = create.UploadId;
    if (!uploadId) throw new Error('S3 did not return an upload id');

    const hash = createHash('sha256');
    const completedParts: CompletedPart[] = [];
    let sizeBytes = 0;
    try {
      let buffer = Buffer.alloc(0);
      let partNumber = 1;
      const flush = async (final: boolean) => {
        if (buffer.length === 0 && !final) return;
        const result = await this.client.send(
          new UploadPartCommand({
            Bucket: this.bucket,
            Key: params.key,
            UploadId: uploadId,
            PartNumber: partNumber,
            Body: buffer,
          }),
        );
        completedParts.push({ ETag: result.ETag, PartNumber: partNumber });
        partNumber += 1;
        buffer = Buffer.alloc(0);
      };
      for await (const chunk of params.body) {
        const buf = Buffer.from(chunk);
        hash.update(buf);
        sizeBytes += buf.length;
        buffer = Buffer.concat([buffer, buf]);
        while (buffer.length >= PART_BYTES) {
          const part = buffer.subarray(0, PART_BYTES);
          buffer = buffer.subarray(PART_BYTES);
          const result = await this.client.send(
            new UploadPartCommand({
              Bucket: this.bucket,
              Key: params.key,
              UploadId: uploadId,
              PartNumber: partNumber,
              Body: part,
            }),
          );
          completedParts.push({ ETag: result.ETag, PartNumber: partNumber });
          partNumber += 1;
        }
      }
      await flush(true);
      const complete = await this.client.send(
        new CompleteMultipartUploadCommand({
          Bucket: this.bucket,
          Key: params.key,
          UploadId: uploadId,
          MultipartUpload: { Parts: completedParts },
        }),
      );
      return {
        artifact: {
          bucket: this.bucket,
          key: params.key,
          versionId: complete.VersionId ?? '',
        },
        sizeBytes,
        sha256: hash.digest('hex'),
      };
    } catch (error) {
      await this.client
        .send(
          new AbortMultipartUploadCommand({
            Bucket: this.bucket,
            Key: params.key,
            UploadId: uploadId,
          }),
        )
        .catch(() => undefined); // abort is best-effort; the original error wins
      throw error;
    }
  }

  async openReadStream(ref: ArtifactRef): Promise<AsyncIterable<Uint8Array>> {
    const response = await this.client.send(
      new GetObjectCommand({
        Bucket: ref.bucket,
        Key: ref.key,
        VersionId: ref.versionId || undefined,
      }),
    );
    if (!response.Body) throw new Error(`empty body for ${ref.key}`);
    return response.Body.transformToWebStream() as unknown as AsyncIterable<Uint8Array>;
  }

  async headObject(ref: ArtifactRef): Promise<{ sizeBytes: number } | null> {
    try {
      const response = await this.client.send(
        new HeadObjectCommand({
          Bucket: ref.bucket,
          Key: ref.key,
          VersionId: ref.versionId || undefined,
        }),
      );
      return { sizeBytes: response.ContentLength ?? 0 };
    } catch (error) {
      if ((error as { name?: string }).name === 'NotFound') return null;
      throw error;
    }
  }

  async quarantine(ref: ArtifactRef, reason: string): Promise<ArtifactRef> {
    const quarantineKey = `quarantine/${reason}/${ref.key}`;
    const copy = await this.client.send(
      new CopyObjectCommand({
        Bucket: ref.bucket,
        Key: quarantineKey,
        CopySource: encodeURIComponent(`${ref.bucket}/${ref.key}`),
      }),
    );
    await this.client.send(new DeleteObjectCommand({ Bucket: ref.bucket, Key: ref.key }));
    return {
      bucket: ref.bucket,
      key: quarantineKey,
      versionId: copy.VersionId ?? '',
    };
  }

  async delete(ref: ArtifactRef): Promise<void> {
    // VersionId is passed when we have one: on a versioned bucket a plain
    // DeleteObject only writes a delete marker and the bytes stay billable.
    await this.client.send(
      new DeleteObjectCommand({
        Bucket: ref.bucket,
        Key: ref.key,
        VersionId: ref.versionId && ref.versionId !== 'unversioned' ? ref.versionId : undefined,
      }),
    );
  }
}
