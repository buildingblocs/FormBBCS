import type http from 'node:http'
import type { AddressInfo } from 'node:net'

import { InvokeCommand, LambdaClient } from '@aws-sdk/client-lambda'
import pino from 'pino'
import { afterEach, describe, expect, it, vi } from 'vitest'

import type { LambdaResult } from '../handler.js'
import { createServer } from '../server.js'

let server: http.Server | undefined

afterEach(async () => {
  if (server) await new Promise((r) => server!.close(r))
  server = undefined
})

const start = async (
  handler: (event: unknown) => Promise<LambdaResult>,
  isHealthy: () => Promise<boolean> = async () => true,
) => {
  server = createServer({
    handler,
    isHealthy,
    logger: pino({ level: 'silent' }),
  })
  await new Promise<void>((r) => server!.listen(0, '127.0.0.1', r))
  return `http://127.0.0.1:${(server.address() as AddressInfo).port}`
}

const INVOKE_PATH = '/2015-03-31/functions/function/invocations'

// Mirrors how the FormSG backend builds its client (apps/backend/src/app/config/config.ts).
const lambdaClient = (endpoint: string) =>
  new LambdaClient({
    endpoint,
    region: 'us-east-1',
    credentials: { accessKeyId: 'x', secretAccessKey: 'y' },
  })

const decode = (payload?: Uint8Array) =>
  JSON.parse(new TextDecoder().decode(payload))

describe('server', () => {
  it('is invokable by the real AWS SDK Lambda client, as the backend does', async () => {
    const lambdaResult = {
      statusCode: 200,
      body: '{"cleanFileKey":"k2","destinationVersionId":"v2"}',
    }
    const handler = vi.fn(async () => lambdaResult)
    const endpoint = await start(handler)

    const out = await lambdaClient(endpoint).send(
      new InvokeCommand({
        FunctionName: 'function',
        Payload: JSON.stringify({ key: 'abc' }),
      }),
    )

    expect(out.FunctionError).toBeUndefined()
    expect(out.StatusCode).toBe(200)
    expect(decode(out.Payload)).toEqual(lambdaResult)
    expect(handler).toHaveBeenCalledWith({ key: 'abc' })
  })

  it('handles concurrent invocations in parallel', async () => {
    const handler = vi.fn(async (event: unknown) => {
      await new Promise((r) => setTimeout(r, 100))
      return { statusCode: 200, body: JSON.stringify(event) }
    })
    const endpoint = await start(handler)
    const client = lambdaClient(endpoint)
    const started = Date.now()

    const outs = await Promise.all(
      Array.from({ length: 10 }, (_, i) =>
        client.send(
          new InvokeCommand({
            FunctionName: 'function',
            Payload: JSON.stringify({ key: `k${i}` }),
          }),
        ),
      ),
    )

    expect(Date.now() - started).toBeLessThan(500)
    expect(outs.map((o) => JSON.parse(decode(o.Payload).body).key)).toEqual(
      Array.from({ length: 10 }, (_, i) => `k${i}`),
    )
  })

  it('passes undefined to the handler for an invalid JSON body', async () => {
    const handler = vi.fn(async () => ({ statusCode: 400, body: '{}' }))
    const endpoint = await start(handler)

    const res = await fetch(endpoint + INVOKE_PATH, {
      method: 'POST',
      body: '{not json',
    })

    expect(res.status).toBe(200)
    expect(handler).toHaveBeenCalledWith(undefined)
  })

  it('returns statusCode 500 in the payload if the handler rejects', async () => {
    const endpoint = await start(async () => {
      throw new Error('unexpected')
    })

    const res = await fetch(endpoint + INVOKE_PATH, {
      method: 'POST',
      body: '{"key":"a"}',
    })

    expect(res.status).toBe(200)
    expect(res.headers.get('content-type')).toBe('application/json')
    expect(await res.json()).toEqual({
      statusCode: 500,
      body: '{"message":"Internal scanner error"}',
    })
  })

  it('rejects bodies over 64 KiB with 413', async () => {
    const handler = vi.fn()
    const endpoint = await start(handler)

    const res = await fetch(endpoint + INVOKE_PATH, {
      method: 'POST',
      body: 'x'.repeat(70 * 1024),
    })

    expect(res.status).toBe(413)
    expect(handler).not.toHaveBeenCalled()
  })

  it('reports health from isHealthy', async () => {
    let healthy = false
    const endpoint = await start(vi.fn(), async () => healthy)

    expect((await fetch(endpoint + '/health')).status).toBe(503)
    healthy = true
    const res = await fetch(endpoint + '/health')
    expect(res.status).toBe(200)
    expect(await res.text()).toBe('ok')
  })

  it('reports 503 if isHealthy throws', async () => {
    const endpoint = await start(vi.fn(), async () => {
      throw new Error('x')
    })
    expect((await fetch(endpoint + '/health')).status).toBe(503)
  })

  it('returns 404 for unknown routes', async () => {
    const endpoint = await start(vi.fn())
    expect((await fetch(endpoint + '/nope')).status).toBe(404)
    expect((await fetch(endpoint + INVOKE_PATH)).status).toBe(404)
  })
})
