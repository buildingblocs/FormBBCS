import { describe, expect, it } from 'vitest'

import { loadConfig } from '../config.js'

const valid = {
  S3_ENDPOINT: 'http://s3:8333',
  S3_ACCESS_KEY_ID: 'k',
  S3_SECRET_ACCESS_KEY: 's',
  QUARANTINE_BUCKET: 'q',
  CLEAN_BUCKET: 'c',
}

describe('loadConfig', () => {
  it('applies defaults', () => {
    expect(loadConfig(valid)).toEqual({
      s3: {
        endpoint: 'http://s3:8333',
        region: 'us-east-1',
        accessKeyId: 'k',
        secretAccessKey: 's',
      },
      quarantineBucket: 'q',
      cleanBucket: 'c',
      clamd: { host: '127.0.0.1', port: 3310, timeoutMs: 30000 },
      port: 8080,
    })
  })

  it('reads overrides', () => {
    const c = loadConfig({
      ...valid,
      S3_REGION: 'ap-southeast-1',
      CLAMD_HOST: 'clamav',
      CLAMD_PORT: '3311',
      CLAMD_TIMEOUT_MS: '5000',
      PORT: '9000',
    })
    expect(c.s3.region).toBe('ap-southeast-1')
    expect(c.clamd).toEqual({ host: 'clamav', port: 3311, timeoutMs: 5000 })
    expect(c.port).toBe(9000)
  })

  it('lists all missing required vars', () => {
    expect(() => loadConfig({})).toThrow(
      /S3_ENDPOINT.*S3_ACCESS_KEY_ID.*S3_SECRET_ACCESS_KEY.*QUARANTINE_BUCKET.*CLEAN_BUCKET/,
    )
  })

  it('treats empty strings as missing', () => {
    expect(() => loadConfig({ ...valid, CLEAN_BUCKET: '' })).toThrow(
      /CLEAN_BUCKET/,
    )
  })

  it('rejects non-numeric CLAMD_PORT', () => {
    expect(() => loadConfig({ ...valid, CLAMD_PORT: 'abc' })).toThrow(
      /CLAMD_PORT/,
    )
  })
})
