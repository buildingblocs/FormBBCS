import http from 'node:http'

import type pino from 'pino'

import type { LambdaResult } from './handler.js'

const MAX_BODY_BYTES = 64 * 1024

/** Path the AWS SDK's Lambda `Invoke` posts to; `[^/]+` is the function name. */
const INVOKE_PATH = /^\/2015-03-31\/functions\/[^/]+\/invocations\/?$/

const INTERNAL_ERROR: LambdaResult = {
  statusCode: 500,
  body: JSON.stringify({ message: 'Internal scanner error' }),
}

export type ServerDeps = {
  handler: (event: unknown) => Promise<LambdaResult>
  isHealthy: () => Promise<boolean>
  logger: pino.Logger
}

class BodyTooLargeError extends Error {}

const readBody = (req: http.IncomingMessage) =>
  new Promise<string>((resolve, reject) => {
    const chunks: Buffer[] = []
    let size = 0
    req.on('data', (chunk: Buffer) => {
      size += chunk.length
      if (size > MAX_BODY_BYTES) {
        req.removeAllListeners('data')
        req.resume()
        reject(new BodyTooLargeError())
        return
      }
      chunks.push(chunk)
    })
    req.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')))
    req.on('error', reject)
  })

const parseJson = (text: string): unknown => {
  try {
    return JSON.parse(text)
  } catch {
    return undefined
  }
}

/**
 * HTTP server that speaks the AWS Lambda Invoke API for one function, in
 * place of the single-request Lambda Runtime Interface Emulator. Always
 * answers invocations with HTTP 200 and the handler's result as the payload.
 */
export const createServer = ({ handler, isHealthy, logger }: ServerDeps) =>
  http.createServer(async (req, res) => {
    const path = (req.url ?? '').split('?')[0]

    if (req.method === 'GET' && path === '/health') {
      const healthy = await isHealthy().catch(() => false)
      res.writeHead(healthy ? 200 : 503, { 'content-type': 'text/plain' })
      res.end(healthy ? 'ok' : 'unhealthy')
      return
    }

    if (req.method !== 'POST' || !INVOKE_PATH.test(path)) {
      res.writeHead(404).end()
      return
    }

    let text: string
    try {
      text = await readBody(req)
    } catch (err) {
      if (err instanceof BodyTooLargeError) {
        res.writeHead(413, { connection: 'close' }).end()
      } else {
        res.writeHead(400).end()
      }
      return
    }

    let result: LambdaResult
    try {
      result = await handler(parseJson(text))
    } catch (err) {
      logger.error({ err }, 'Handler threw unexpectedly')
      result = INTERNAL_ERROR
    }

    res.writeHead(200, { 'content-type': 'application/json' })
    res.end(JSON.stringify(result))
  })
