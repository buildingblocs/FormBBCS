import pino from 'pino'

/** JSON logs to stdout; Container Apps ships stdout to Log Analytics. */
export const createLogger = (): pino.Logger =>
  pino({
    level: process.env.LOG_LEVEL || 'info',
    base: { service: 'virus-scanner-clamav' },
    timestamp: pino.stdTimeFunctions.isoTime,
  })
