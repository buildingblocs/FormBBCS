/**
 * End-to-end tests against docker-compose.test.yml (SeaweedFS 4.52 + ClamAV +
 * scanner). Start it first:
 *   docker compose -f docker-compose.test.yml up -d --build --wait
 */
import { execSync } from 'node:child_process'
import { randomBytes, randomUUID } from 'node:crypto'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

import { InvokeCommand, LambdaClient } from '@aws-sdk/client-lambda'
import {
  CopyObjectCommand,
  CreateBucketCommand,
  GetObjectCommand,
  HeadObjectCommand,
  PutBucketVersioningCommand,
  PutObjectCommand,
  S3Client,
} from '@aws-sdk/client-s3'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..')
const SCANNER = 'http://localhost:9998'
const credentials = { accessKeyId: 'testkey', secretAccessKey: 'testsecret' }

const s3 = new S3Client({
  endpoint: 'http://localhost:8333',
  region: 'us-east-1',
  forcePathStyle: true,
  credentials,
})

// Same construction as the FormSG backend's guarddutyLambda client.
const lambda = new LambdaClient({
  endpoint: SCANNER,
  region: 'us-east-1',
  credentials,
})

// Built at runtime so no file on disk contains the EICAR string (Defender
// would quarantine it).
const EICAR = Buffer.from(
  ['X5O!P%@AP[4\\PZX54(P^)7CC)7}$', 'EICAR-STANDARD-ANTIVIRUS-TEST-FILE!$H+H*'].join(
    '',
  ),
)

const compose = (args: string) =>
  execSync(`docker compose -f docker-compose.test.yml ${args}`, {
    cwd: ROOT,
    stdio: 'pipe',
  })

const waitForHealth = async (expected: number, timeoutMs: number) => {
  const deadline = Date.now() + timeoutMs
  for (;;) {
    const status = await fetch(`${SCANNER}/health`)
      .then((r) => r.status)
      .catch(() => 0)
    if (status === expected) return
    if (Date.now() > deadline) {
      throw new Error(`/health did not become ${expected} (last ${status})`)
    }
    await new Promise((r) => setTimeout(r, 2000))
  }
}

const ensureBucket = async (bucket: string) => {
  await s3.send(new CreateBucketCommand({ Bucket: bucket })).catch((err) => {
    if (!/BucketAlready/.test(err.name)) throw err
  })
  await s3.send(
    new PutBucketVersioningCommand({
      Bucket: bucket,
      VersioningConfiguration: { Status: 'Enabled' },
    }),
  )
}

const upload = async (body: Buffer) => {
  const key = randomUUID()
  await s3.send(new PutObjectCommand({ Bucket: 'quarantine', Key: key, Body: body }))
  return key
}

const invoke = async (key: string) => {
  const out = await lambda.send(
    new InvokeCommand({
      FunctionName: 'function',
      Payload: JSON.stringify({ key }),
    }),
  )
  const result = JSON.parse(new TextDecoder().decode(out.Payload))
  return { statusCode: result.statusCode as number, body: JSON.parse(result.body) }
}

const getBytes = async (bucket: string, key: string, versionId: string) => {
  const res = await s3.send(
    new GetObjectCommand({ Bucket: bucket, Key: key, VersionId: versionId }),
  )
  return Buffer.from(await res.Body!.transformToByteArray())
}

const existsInQuarantine = (key: string) =>
  s3
    .send(new HeadObjectCommand({ Bucket: 'quarantine', Key: key }))
    .then(() => true)
    .catch(() => false)

beforeAll(async () => {
  await ensureBucket('quarantine')
  await ensureBucket('clean')
  // The scanner re-checks versioning every 10s; ClamAV needs time to load
  // definitions on a cold start.
  await waitForHealth(200, 300_000)
})

describe('SeaweedFS versioning (what the backend relies on)', () => {
  it('returns VersionIds on put, head and copy, and reads by version', async () => {
    const body = Buffer.from('versioning check')
    const key = randomUUID()
    const put = await s3.send(
      new PutObjectCommand({ Bucket: 'quarantine', Key: key, Body: body }),
    )
    expect(put.VersionId).toBeTruthy()

    const head = await s3.send(
      new HeadObjectCommand({ Bucket: 'quarantine', Key: key }),
    )
    expect(head.VersionId).toBe(put.VersionId)

    const copy = await s3.send(
      new CopyObjectCommand({
        Bucket: 'clean',
        Key: key,
        CopySource: `quarantine/${key}?versionId=${put.VersionId}`,
      }),
    )
    expect(copy.VersionId).toBeTruthy()

    expect((await getBytes('clean', key, copy.VersionId!)).equals(body)).toBe(true)
  })
})

describe('scanner', () => {
  it('moves a clean file to the clean bucket', async () => {
    const body = randomBytes(1024 * 1024)
    const key = await upload(body)

    const res = await invoke(key)

    expect(res.statusCode).toBe(200)
    expect(res.body.message).toBe('File scan completed')
    const clean = await getBytes(
      'clean',
      res.body.cleanFileKey,
      res.body.destinationVersionId,
    )
    expect(clean.equals(body)).toBe(true)
    expect(await existsInQuarantine(key)).toBe(false)
  })

  it('rejects and deletes the EICAR test file', async () => {
    const key = await upload(EICAR)

    const res = await invoke(key)

    expect(res.statusCode).toBe(400)
    expect(res.body.message).toBe('Malicious file detected')
    expect(await existsInQuarantine(key)).toBe(false)
  })

  it('accepts a 20 MB file (the storage-mode limit)', async () => {
    const key = await upload(randomBytes(20 * 1000 * 1000))
    const res = await invoke(key)
    expect(res.statusCode).toBe(200)
  })

  it('scans 5 attachments in parallel', async () => {
    const keys = await Promise.all(
      Array.from({ length: 5 }, () => upload(randomBytes(256 * 1024))),
    )

    const results = await Promise.all(keys.map(invoke))

    expect(results.map((r) => r.statusCode)).toEqual([200, 200, 200, 200, 200])
    expect(new Set(results.map((r) => r.body.cleanFileKey)).size).toBe(5)
  })

  it('returns 404 when the same key is scanned twice (replay)', async () => {
    const key = await upload(Buffer.from('replay'))
    expect((await invoke(key)).statusCode).toBe(200)
    expect((await invoke(key)).statusCode).toBe(404)
  })

  describe('when clamd is down', () => {
    afterAll(async () => {
      compose('start clamav')
      await waitForHealth(200, 300_000)
    })

    it('fails closed with 500 and reports unhealthy', async () => {
      compose('stop clamav')
      const key = await upload(Buffer.from('clamd is down'))

      const res = await invoke(key)

      expect(res.statusCode).toBe(500)
      expect(await existsInQuarantine(key)).toBe(true)
      await waitForHealth(503, 30_000)
    })
  })
})
