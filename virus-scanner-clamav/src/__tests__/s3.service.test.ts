import { Readable } from 'node:stream'

import {
  CopyObjectCommand,
  DeleteObjectCommand,
  GetBucketVersioningCommand,
  GetObjectCommand,
  HeadObjectCommand,
  NotFound,
  S3Client,
  S3ServiceException,
} from '@aws-sdk/client-s3'
import { mockClient } from 'aws-sdk-client-mock'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { createS3Client, S3Service } from '../s3.service.js'

const s3Mock = mockClient(S3Client)
let service: S3Service

beforeEach(() => {
  s3Mock.reset()
  service = new S3Service(new S3Client({ region: 'us-east-1' }))
})

afterEach(() => {
  vi.useRealTimers()
})

const serverError = () =>
  new S3ServiceException({
    name: 'InternalError',
    $fault: 'server',
    $metadata: { httpStatusCode: 500 },
  })

describe('createS3Client', () => {
  it('uses path-style addressing against the given endpoint', async () => {
    const client = createS3Client({
      endpoint: 'http://seaweed:8333',
      region: 'us-east-1',
      accessKeyId: 'k',
      secretAccessKey: 's',
    })
    expect(client.config.forcePathStyle).toBe(true)
    const endpoint = await client.config.endpoint!()
    expect(endpoint.hostname).toBe('seaweed')
    expect(endpoint.port).toBe(8333)
  })
})

describe('headObject', () => {
  it('returns version and length', async () => {
    s3Mock
      .on(HeadObjectCommand, { Bucket: 'q', Key: 'k' })
      .resolves({ VersionId: 'v1', ContentLength: 5 })
    await expect(service.headObject('q', 'k')).resolves.toEqual({
      versionId: 'v1',
      contentLength: 5,
    })
  })

  it('returns null when the object does not exist', async () => {
    s3Mock
      .on(HeadObjectCommand)
      .rejects(new NotFound({ message: 'nf', $metadata: { httpStatusCode: 404 } }))
    await expect(service.headObject('q', 'k')).resolves.toBeNull()
  })

  it('throws when the object has no VersionId', async () => {
    s3Mock.on(HeadObjectCommand).resolves({ ContentLength: 5 })
    await expect(service.headObject('q', 'k')).rejects.toThrow(/VersionId/)
  })

  it('retries transient errors and then succeeds', async () => {
    vi.useFakeTimers()
    s3Mock
      .on(HeadObjectCommand)
      .rejectsOnce(serverError())
      .rejectsOnce(serverError())
      .resolves({ VersionId: 'v1', ContentLength: 5 })

    const result = service.headObject('q', 'k')
    await vi.runAllTimersAsync()

    await expect(result).resolves.toEqual({ versionId: 'v1', contentLength: 5 })
    expect(s3Mock.commandCalls(HeadObjectCommand)).toHaveLength(3)
  })

  it('gives up after 3 retries', async () => {
    vi.useFakeTimers()
    s3Mock.on(HeadObjectCommand).rejects(serverError())

    const result = service.headObject('q', 'k')
    const assertion = expect(result).rejects.toThrow()
    await vi.runAllTimersAsync()

    await assertion
    expect(s3Mock.commandCalls(HeadObjectCommand)).toHaveLength(4)
  })
})

describe('getObjectStream', () => {
  it('requests the exact version and returns the body stream', async () => {
    const body = Readable.from([Buffer.from('data')])
    s3Mock
      .on(GetObjectCommand, { Bucket: 'q', Key: 'k', VersionId: 'v1' })
      .resolves({ Body: body as never })
    await expect(service.getObjectStream('q', 'k', 'v1')).resolves.toBe(body)
  })

  it('throws when there is no body', async () => {
    s3Mock.on(GetObjectCommand).resolves({})
    await expect(service.getObjectStream('q', 'k', 'v1')).rejects.toThrow(
      /body/i,
    )
  })
})

describe('copyObject', () => {
  it('copies the pinned version and returns the destination VersionId', async () => {
    s3Mock.on(CopyObjectCommand).resolves({ VersionId: 'v2' })

    await expect(
      service.copyObject('q', 'k', 'v1', 'c', 'new'),
    ).resolves.toBe('v2')
    expect(s3Mock.commandCalls(CopyObjectCommand)[0].args[0].input).toEqual({
      Bucket: 'c',
      Key: 'new',
      CopySource: 'q/k?versionId=v1',
    })
  })

  it('throws when the copy returns no VersionId', async () => {
    s3Mock.on(CopyObjectCommand).resolves({})
    await expect(
      service.copyObject('q', 'k', 'v1', 'c', 'new'),
    ).rejects.toThrow('VersionId missing after copy')
  })
})

describe('deleteObject', () => {
  it('deletes the exact version', async () => {
    s3Mock.on(DeleteObjectCommand).resolves({})
    await service.deleteObject('q', 'k', 'v1')
    expect(s3Mock.commandCalls(DeleteObjectCommand)[0].args[0].input).toEqual({
      Bucket: 'q',
      Key: 'k',
      VersionId: 'v1',
    })
  })
})

describe('isVersioningEnabled', () => {
  it.each([
    ['Enabled', true],
    ['Suspended', false],
    [undefined, false],
  ] as const)('status %s → %s', async (status, expected) => {
    s3Mock.on(GetBucketVersioningCommand).resolves({ Status: status })
    await expect(service.isVersioningEnabled('q')).resolves.toBe(expected)
  })
})
