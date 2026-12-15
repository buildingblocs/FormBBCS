import { Readable } from 'node:stream'

import pino from 'pino'
import { beforeEach, describe, expect, it, vi } from 'vitest'

import type { ScanResult } from '../clamd.js'
import { createHandler } from '../handler.js'

const KEY = '2f1c0b7e-8f5d-4d3a-9c41-6a2b9d0e1f22'
const CLEAN_KEY = 'c1e4a7b2-0d3f-4e5a-8b6c-9d0e1f2a3b4c'

const makeDeps = () => {
  const s3 = {
    headObject: vi.fn(async () => ({ versionId: 'v1', contentLength: 5 }) as
      | { versionId: string; contentLength: number }
      | null),
    getObjectStream: vi.fn(async () => Readable.from([Buffer.from('hello')])),
    copyObject: vi.fn(async () => 'v2'),
    deleteObject: vi.fn(async () => {}),
  }
  const scan = vi.fn(async (): Promise<ScanResult> => ({ kind: 'clean' }))
  return {
    s3,
    scan,
    handler: createHandler({
      s3,
      scan,
      quarantineBucket: 'q',
      cleanBucket: 'c',
      logger: pino({ level: 'silent' }),
      newKey: () => CLEAN_KEY,
    }),
  }
}

let deps: ReturnType<typeof makeDeps>
beforeEach(() => {
  deps = makeDeps()
})

const body = (result: { body: string }) => JSON.parse(result.body)

describe('handler', () => {
  it.each([undefined, null, 'str', {}, { key: 5 }])(
    'returns 400 "Missing key in body" for %j',
    async (event) => {
      const result = await deps.handler(event)
      expect(result.statusCode).toBe(400)
      expect(body(result)).toEqual({ message: 'Missing key in body' })
    },
  )

  it('returns 400 "Invalid key" for a non-UUID key', async () => {
    const result = await deps.handler({ key: '../etc/passwd' })
    expect(result.statusCode).toBe(400)
    expect(body(result)).toEqual({ message: 'Invalid key' })
    expect(deps.s3.headObject).not.toHaveBeenCalled()
  })

  it('returns 404 when the object is not in quarantine (replay)', async () => {
    deps.s3.headObject.mockResolvedValueOnce(null)
    const result = await deps.handler({ key: KEY })
    expect(result.statusCode).toBe(404)
    expect(body(result)).toEqual({
      message: 'File not found or its content is empty',
      fileKey: KEY,
    })
    expect(deps.scan).not.toHaveBeenCalled()
  })

  it('returns 404 when the object is empty', async () => {
    deps.s3.headObject.mockResolvedValueOnce({ versionId: 'v1', contentLength: 0 })
    const result = await deps.handler({ key: KEY })
    expect(result.statusCode).toBe(404)
    expect(deps.scan).not.toHaveBeenCalled()
  })

  it('returns 500 when headObject throws (e.g. no VersionId)', async () => {
    deps.s3.headObject.mockRejectedValueOnce(new Error('VersionId missing'))
    const result = await deps.handler({ key: KEY })
    expect(result.statusCode).toBe(500)
    expect(body(result)).toEqual({ message: 'Failed to scan file', key: KEY })
  })

  it('returns 500 when getObjectStream throws', async () => {
    deps.s3.getObjectStream.mockRejectedValueOnce(new Error('boom'))
    const result = await deps.handler({ key: KEY })
    expect(result.statusCode).toBe(500)
    expect(body(result)).toEqual({ message: 'Failed to scan file', key: KEY })
  })

  it('destroys the S3 stream when the scan fails before reading it', async () => {
    const stream = Readable.from([Buffer.from('hello')])
    deps.s3.getObjectStream.mockResolvedValueOnce(stream)
    deps.scan.mockRejectedValueOnce(new Error('connect ECONNREFUSED'))

    const result = await deps.handler({ key: KEY })

    expect(result.statusCode).toBe(500)
    expect(stream.destroyed).toBe(true)
  })

  it('returns 500 and does not copy when the scan fails mid-stream', async () => {
    deps.scan.mockRejectedValueOnce(new Error('clamd error: size limit'))
    const result = await deps.handler({ key: KEY })
    expect(result.statusCode).toBe(500)
    expect(body(result)).toEqual({ message: 'Failed to scan file', key: KEY })
    expect(deps.s3.copyObject).not.toHaveBeenCalled()
    expect(deps.s3.deleteObject).not.toHaveBeenCalled()
  })

  it('returns 400 and deletes the quarantine version when infected', async () => {
    deps.scan.mockResolvedValueOnce({ kind: 'infected', signature: 'Eicar' })
    const result = await deps.handler({ key: KEY })
    expect(result.statusCode).toBe(400)
    expect(body(result)).toEqual({ message: 'Malicious file detected', key: KEY })
    expect(deps.s3.deleteObject).toHaveBeenCalledWith('q', KEY, 'v1')
    expect(deps.s3.copyObject).not.toHaveBeenCalled()
  })

  it('still returns 400 when deleting an infected file fails', async () => {
    deps.scan.mockResolvedValueOnce({ kind: 'infected', signature: 'Eicar' })
    deps.s3.deleteObject.mockRejectedValueOnce(new Error('delete failed'))
    const result = await deps.handler({ key: KEY })
    expect(result.statusCode).toBe(400)
  })

  it('moves a clean file and returns 200 with the clean key and version', async () => {
    const result = await deps.handler({ key: KEY })
    expect(result.statusCode).toBe(200)
    expect(body(result)).toEqual({
      message: 'File scan completed',
      cleanFileKey: CLEAN_KEY,
      destinationVersionId: 'v2',
    })
    expect(deps.s3.getObjectStream).toHaveBeenCalledWith('q', KEY, 'v1')
    expect(deps.s3.copyObject).toHaveBeenCalledWith('q', KEY, 'v1', 'c', CLEAN_KEY)
    expect(deps.s3.deleteObject).toHaveBeenCalledWith('q', KEY, 'v1')
    expect(deps.s3.copyObject.mock.invocationCallOrder[0]).toBeLessThan(
      deps.s3.deleteObject.mock.invocationCallOrder[0],
    )
  })

  it('returns 500 when the copy has no VersionId', async () => {
    deps.s3.copyObject.mockRejectedValueOnce(
      new Error('VersionId missing after copy'),
    )
    const result = await deps.handler({ key: KEY })
    expect(result.statusCode).toBe(500)
    expect(body(result)).toEqual({
      message: 'Failed to move file to clean bucket',
      key: KEY,
    })
  })

  it('returns 500 when deleting the quarantine copy fails after a clean scan', async () => {
    deps.s3.deleteObject.mockRejectedValueOnce(new Error('delete failed'))
    const result = await deps.handler({ key: KEY })
    expect(result.statusCode).toBe(500)
    expect(body(result)).toEqual({
      message: 'Failed to move file to clean bucket',
      key: KEY,
    })
  })

  it('defaults to random UUID clean keys', async () => {
    const handler = createHandler({
      s3: deps.s3,
      scan: deps.scan,
      quarantineBucket: 'q',
      cleanBucket: 'c',
      logger: pino({ level: 'silent' }),
    })
    const a = body(await handler({ key: KEY })).cleanFileKey
    const b = body(await handler({ key: KEY })).cleanFileKey
    expect(a).toMatch(/^[0-9a-f-]{36}$/)
    expect(a).not.toBe(b)
  })
})
