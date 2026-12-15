import type { Readable } from 'node:stream'
import { setTimeout as sleep } from 'node:timers/promises'

import {
  CopyObjectCommand,
  DeleteObjectCommand,
  GetBucketVersioningCommand,
  GetObjectCommand,
  HeadObjectCommand,
  S3Client,
} from '@aws-sdk/client-s3'

import type { Config } from './config.js'

/** Delays before each retry of HeadObject (S3 can briefly 5xx or lag). */
const HEAD_RETRY_DELAYS_MS = [500, 1000, 2000]

export const createS3Client = (cfg: Config['s3']): S3Client =>
  new S3Client({
    endpoint: cfg.endpoint,
    region: cfg.region,
    forcePathStyle: true,
    credentials: {
      accessKeyId: cfg.accessKeyId,
      secretAccessKey: cfg.secretAccessKey,
    },
  })

const isNotFound = (err: unknown) => {
  const e = err as { name?: string; $metadata?: { httpStatusCode?: number } }
  return e?.name === 'NotFound' || e?.$metadata?.httpStatusCode === 404
}

export class S3Service {
  constructor(private readonly client: S3Client) {}

  /** Returns null if the object does not exist. Throws if it has no VersionId. */
  async headObject(
    bucket: string,
    key: string,
  ): Promise<{ versionId: string; contentLength: number } | null> {
    for (let attempt = 0; ; attempt++) {
      try {
        const res = await this.client.send(
          new HeadObjectCommand({ Bucket: bucket, Key: key }),
        )
        if (!res.VersionId) {
          throw new Error(
            `VersionId missing on ${bucket}/${key}; is versioning enabled?`,
          )
        }
        return { versionId: res.VersionId, contentLength: res.ContentLength ?? 0 }
      } catch (err) {
        if (isNotFound(err)) return null
        if (err instanceof Error && err.message.startsWith('VersionId missing')) {
          throw err
        }
        if (attempt >= HEAD_RETRY_DELAYS_MS.length) throw err
        await sleep(HEAD_RETRY_DELAYS_MS[attempt])
      }
    }
  }

  async getObjectStream(
    bucket: string,
    key: string,
    versionId: string,
  ): Promise<Readable> {
    const res = await this.client.send(
      new GetObjectCommand({ Bucket: bucket, Key: key, VersionId: versionId }),
    )
    if (!res.Body) throw new Error(`Empty body for ${bucket}/${key}`)
    return res.Body as Readable
  }

  /** Copies a pinned source version; returns the destination VersionId. */
  async copyObject(
    srcBucket: string,
    srcKey: string,
    srcVersionId: string,
    destBucket: string,
    destKey: string,
  ): Promise<string> {
    const res = await this.client.send(
      new CopyObjectCommand({
        Bucket: destBucket,
        Key: destKey,
        CopySource: `${srcBucket}/${srcKey}?versionId=${srcVersionId}`,
      }),
    )
    if (!res.VersionId) throw new Error('VersionId missing after copy')
    return res.VersionId
  }

  async deleteObject(
    bucket: string,
    key: string,
    versionId: string,
  ): Promise<void> {
    await this.client.send(
      new DeleteObjectCommand({ Bucket: bucket, Key: key, VersionId: versionId }),
    )
  }

  async isVersioningEnabled(bucket: string): Promise<boolean> {
    const res = await this.client.send(
      new GetBucketVersioningCommand({ Bucket: bucket }),
    )
    return res.Status === 'Enabled'
  }
}
