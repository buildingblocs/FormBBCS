export type Config = {
  s3: {
    endpoint: string
    region: string
    accessKeyId: string
    secretAccessKey: string
  }
  quarantineBucket: string
  cleanBucket: string
  clamd: { host: string; port: number; timeoutMs: number }
  port: number
}

const REQUIRED = [
  'S3_ENDPOINT',
  'S3_ACCESS_KEY_ID',
  'S3_SECRET_ACCESS_KEY',
  'QUARANTINE_BUCKET',
  'CLEAN_BUCKET',
] as const

const readInt = (env: NodeJS.ProcessEnv, name: string, fallback: number) => {
  const raw = env[name]
  if (raw === undefined || raw === '') return fallback
  const value = Number(raw)
  if (!Number.isInteger(value) || value <= 0) {
    throw new Error(`${name} must be a positive integer, got "${raw}"`)
  }
  return value
}

/** Reads and validates scanner configuration from environment variables. */
export const loadConfig = (env: NodeJS.ProcessEnv): Config => {
  const missing = REQUIRED.filter((name) => !env[name])
  if (missing.length > 0) {
    throw new Error(
      `Missing required environment variables: ${missing.join(', ')}`,
    )
  }

  return {
    s3: {
      endpoint: env.S3_ENDPOINT as string,
      region: env.S3_REGION || 'us-east-1',
      accessKeyId: env.S3_ACCESS_KEY_ID as string,
      secretAccessKey: env.S3_SECRET_ACCESS_KEY as string,
    },
    quarantineBucket: env.QUARANTINE_BUCKET as string,
    cleanBucket: env.CLEAN_BUCKET as string,
    clamd: {
      host: env.CLAMD_HOST || '127.0.0.1',
      port: readInt(env, 'CLAMD_PORT', 3310),
      timeoutMs: readInt(env, 'CLAMD_TIMEOUT_MS', 30000),
    },
    port: readInt(env, 'PORT', 8080),
  }
}
