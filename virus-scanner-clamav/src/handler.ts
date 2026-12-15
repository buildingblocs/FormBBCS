import { randomUUID } from 'node:crypto'
import type { Readable } from 'node:stream'

import type pino from 'pino'

import type { ScanResult } from './clamd.js'
import type { S3Service } from './s3.service.js'

/** The value a Lambda function returns; the backend parses exactly this shape. */
export type LambdaResult = { statusCode: number; body: string }

export type HandlerDeps = {
  s3: Pick<
    S3Service,
    'headObject' | 'getObjectStream' | 'copyObject' | 'deleteObject'
  >
  scan: (input: Readable) => Promise<ScanResult>
  quarantineBucket: string
  cleanBucket: string
  logger: pino.Logger
  newKey?: () => string
}

/** Same acceptance rule as the `uuid` package's `validate` used by the backend. */
const UUID =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i

const result = (statusCode: number, body: object): LambdaResult => ({
  statusCode,
  body: JSON.stringify(body),
})

const hasStringKey = (event: unknown): event is { key: string } =>
  typeof event === 'object' &&
  event !== null &&
  typeof (event as { key?: unknown }).key === 'string'

/**
 * Builds the scan handler. Contract mirrors upstream FormSG's virus scanner
 * Lambda: 200 clean (moved to clean bucket), 400 malicious or bad key,
 * 404 not in quarantine, 500 anything else. Never throws.
 */
export const createHandler = (deps: HandlerDeps) => {
  const { s3, scan, quarantineBucket, cleanBucket, logger } = deps
  const newKey = deps.newKey ?? randomUUID

  return async (event: unknown): Promise<LambdaResult> => {
    if (!hasStringKey(event)) {
      logger.warn('Missing key in body')
      return result(400, { message: 'Missing key in body' })
    }
    const key = event.key
    if (!UUID.test(key)) {
      logger.warn({ key }, 'Invalid key')
      return result(400, { message: 'Invalid key' })
    }

    const started = Date.now()
    const log = logger.child({ key })

    let versionId: string
    let size: number
    let verdict: ScanResult
    try {
      const head = await s3.headObject(quarantineBucket, key)
      if (!head || head.contentLength === 0) {
        log.warn('File not found or its content is empty')
        return result(404, {
          message: 'File not found or its content is empty',
          fileKey: key,
        })
      }
      ;({ versionId, contentLength: size } = head)
      const stream = await s3.getObjectStream(quarantineBucket, key, versionId)
      try {
        verdict = await scan(stream)
      } finally {
        // Unread S3 bodies hold a socket from the client's pool; never leak one.
        stream.destroy()
      }
    } catch (err) {
      log.error({ err, durationMs: Date.now() - started }, 'Failed to scan file')
      return result(500, { message: 'Failed to scan file', key })
    }

    const durationMs = Date.now() - started

    if (verdict.kind === 'infected') {
      log.error(
        { signature: verdict.signature, size, durationMs, outcome: 'infected' },
        'Malicious file detected',
      )
      try {
        await s3.deleteObject(quarantineBucket, key, versionId)
      } catch (err) {
        log.error({ err }, 'Failed to delete malicious file from quarantine')
      }
      return result(400, { message: 'Malicious file detected', key })
    }

    const cleanFileKey = newKey()
    try {
      const destinationVersionId = await s3.copyObject(
        quarantineBucket,
        key,
        versionId,
        cleanBucket,
        cleanFileKey,
      )
      await s3.deleteObject(quarantineBucket, key, versionId)
      log.info(
        { cleanFileKey, destinationVersionId, size, durationMs, outcome: 'clean' },
        'File scan completed',
      )
      return result(200, {
        message: 'File scan completed',
        cleanFileKey,
        destinationVersionId,
      })
    } catch (err) {
      log.error({ err, cleanFileKey }, 'Failed to move file to clean bucket')
      return result(500, { message: 'Failed to move file to clean bucket', key })
    }
  }
}
