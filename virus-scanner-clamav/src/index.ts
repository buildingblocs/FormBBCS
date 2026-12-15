import { setTimeout as sleep } from 'node:timers/promises'

import { ping, scanStream } from './clamd.js'
import { loadConfig } from './config.js'
import { createHandler } from './handler.js'
import { createLogger } from './logger.js'
import { createS3Client, S3Service } from './s3.service.js'
import { createServer } from './server.js'

const VERSIONING_CHECK_INTERVAL_MS = 10_000
const HEALTH_PING_TIMEOUT_MS = 2_000

const logger = createLogger()

let config: ReturnType<typeof loadConfig>
try {
  config = loadConfig(process.env)
} catch (err) {
  logger.fatal({ err }, 'Invalid configuration')
  process.exit(1)
}

const s3 = new S3Service(createS3Client(config.s3))

const handler = createHandler({
  s3,
  scan: (input) => scanStream(input, config.clamd),
  quarantineBucket: config.quarantineBucket,
  cleanBucket: config.cleanBucket,
  logger,
})

/**
 * The backend downloads clean files by VersionId, so both buckets must have
 * versioning enabled. Until they do, /health stays 503 so the problem shows
 * up at deploy time rather than as failed submissions.
 */
let versioningOk = false

const checkVersioning = async () => {
  while (!versioningOk) {
    const results = await Promise.all(
      [config.quarantineBucket, config.cleanBucket].map(async (bucket) => {
        try {
          const enabled = await s3.isVersioningEnabled(bucket)
          if (!enabled) {
            logger.error(`Versioning is not enabled on bucket "${bucket}"`)
          }
          return enabled
        } catch (err) {
          logger.error({ err, bucket }, `Could not check versioning on bucket "${bucket}"`)
          return false
        }
      }),
    )
    versioningOk = results.every(Boolean)
    if (versioningOk) {
      logger.info('Versioning enabled on quarantine and clean buckets')
    } else {
      await sleep(VERSIONING_CHECK_INTERVAL_MS)
    }
  }
}

const isHealthy = async () =>
  versioningOk &&
  (await ping({
    ...config.clamd,
    timeoutMs: Math.min(config.clamd.timeoutMs, HEALTH_PING_TIMEOUT_MS),
  }))

const server = createServer({ handler, isHealthy, logger })

server.listen(config.port, () => {
  logger.info({ port: config.port }, 'Virus scanner listening')
})
void checkVersioning()

const shutdown = () => {
  logger.info('Shutting down')
  server.close(() => process.exit(0))
  setTimeout(() => process.exit(0), 10_000).unref()
}
process.on('SIGTERM', shutdown)
process.on('SIGINT', shutdown)
