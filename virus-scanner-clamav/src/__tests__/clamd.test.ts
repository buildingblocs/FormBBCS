import net from 'node:net'
import { Readable } from 'node:stream'

import { afterEach, describe, expect, it } from 'vitest'

import { ping, scanStream } from '../clamd.js'

type FakeBehaviour =
  | { reply: string; afterBytes?: 'end' }
  | { destroy: true }
  | { silent: true }

const servers: net.Server[] = []

/**
 * Starts a fake clamd. It records every byte received and, once the client
 * finishes sending (zero-length chunk or a full command), acts per `behaviour`.
 */
const startFakeClamd = async (behaviour: FakeBehaviour) => {
  const received: Buffer[] = []
  const server = net.createServer((socket) => {
    socket.on('data', (chunk) => {
      received.push(chunk)
      const all = Buffer.concat(received)
      const isPing = all.toString('latin1').startsWith('zPING\0')
      const finished =
        isPing ||
        (all.length >= 14 &&
          all.subarray(all.length - 4).equals(Buffer.alloc(4)))
      if ('destroy' in behaviour) {
        socket.destroy()
        return
      }
      if (!finished || 'silent' in behaviour) return
      socket.end(behaviour.reply)
    })
    socket.on('error', () => {})
  })
  servers.push(server)
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  const port = (server.address() as net.AddressInfo).port
  return { port, received: () => Buffer.concat(received) }
}

/** Splits an INSTREAM payload (after the command) into its data frames. */
const parseFrames = (bytes: Buffer) => {
  const header = 'zINSTREAM\0'
  expect(bytes.subarray(0, header.length).toString('latin1')).toBe(header)
  const frames: Buffer[] = []
  let offset = header.length
  for (;;) {
    const len = bytes.readUInt32BE(offset)
    offset += 4
    if (len === 0) break
    frames.push(bytes.subarray(offset, offset + len))
    offset += len
  }
  expect(offset).toBe(bytes.length)
  return frames
}

const opts = (port: number, timeoutMs = 2000) => ({
  host: '127.0.0.1',
  port,
  timeoutMs,
})

afterEach(async () => {
  await Promise.all(
    servers.splice(0).map((s) => new Promise((r) => s.close(r))),
  )
})

describe('scanStream', () => {
  it('returns clean for "stream: OK" and frames the input correctly', async () => {
    const fake = await startFakeClamd({ reply: 'stream: OK\0' })
    const input = Buffer.from('hello world')

    const result = await scanStream(Readable.from([input]), opts(fake.port))

    expect(result).toEqual({ kind: 'clean' })
    const frames = parseFrames(fake.received())
    expect(Buffer.concat(frames).equals(input)).toBe(true)
  })

  it('returns infected with the signature name', async () => {
    const fake = await startFakeClamd({
      reply: 'stream: Win.Test.EICAR_HDB-1 FOUND\0',
    })

    const result = await scanStream(
      Readable.from([Buffer.from('x')]),
      opts(fake.port),
    )

    expect(result).toEqual({
      kind: 'infected',
      signature: 'Win.Test.EICAR_HDB-1',
    })
  })

  it('rejects on a size-limit ERROR reply', async () => {
    const fake = await startFakeClamd({
      reply: 'INSTREAM size limit exceeded. ERROR\0',
    })

    await expect(
      scanStream(Readable.from([Buffer.from('x')]), opts(fake.port)),
    ).rejects.toThrow(/size limit/)
  })

  it('rejects on an unparseable reply', async () => {
    const fake = await startFakeClamd({ reply: 'something odd\0' })

    await expect(
      scanStream(Readable.from([Buffer.from('x')]), opts(fake.port)),
    ).rejects.toThrow(/unexpected/i)
  })

  it('rejects when clamd closes the connection early', async () => {
    const fake = await startFakeClamd({ destroy: true })

    await expect(
      scanStream(
        Readable.from([Buffer.alloc(1024 * 1024, 1)]),
        opts(fake.port),
      ),
    ).rejects.toThrow()
  })

  it('rejects on timeout when clamd never replies', async () => {
    const fake = await startFakeClamd({ silent: true })
    const started = Date.now()

    await expect(
      scanStream(Readable.from([Buffer.from('x')]), opts(fake.port, 200)),
    ).rejects.toThrow(/timeout/i)
    expect(Date.now() - started).toBeLessThan(1000)
  })

  it('rejects when the input stream errors', async () => {
    const fake = await startFakeClamd({ reply: 'stream: OK\0' })
    const input = new Readable({
      read() {
        this.destroy(new Error('S3 stream broke'))
      },
    })

    await expect(scanStream(input, opts(fake.port))).rejects.toThrow(
      /S3 stream broke/,
    )
  })

  it('splits large input into frames of at most 64 KiB', async () => {
    const fake = await startFakeClamd({ reply: 'stream: OK\0' })
    const input = Buffer.alloc(200 * 1024, 7)

    await scanStream(Readable.from([input]), opts(fake.port))

    const frames = parseFrames(fake.received())
    expect(frames.length).toBeGreaterThanOrEqual(4)
    for (const f of frames) expect(f.length).toBeLessThanOrEqual(65536)
    expect(Buffer.concat(frames).equals(input)).toBe(true)
  })

  it('rejects when clamd is unreachable', async () => {
    const fake = await startFakeClamd({ reply: '' })
    await new Promise((r) => servers.pop()!.close(r))

    await expect(
      scanStream(Readable.from([Buffer.from('x')]), opts(fake.port)),
    ).rejects.toThrow()
  })

  it('destroys the input stream when clamd is unreachable', async () => {
    const fake = await startFakeClamd({ reply: '' })
    await new Promise((r) => servers.pop()!.close(r))
    const input = Readable.from([Buffer.from('x')])

    await expect(scanStream(input, opts(fake.port))).rejects.toThrow()

    expect(input.destroyed).toBe(true)
  })
})

describe('ping', () => {
  it('returns true for PONG', async () => {
    const fake = await startFakeClamd({ reply: 'PONG\0' })
    await expect(ping(opts(fake.port))).resolves.toBe(true)
  })

  it('returns false for any other reply', async () => {
    const fake = await startFakeClamd({ reply: 'NOPE\0' })
    await expect(ping(opts(fake.port))).resolves.toBe(false)
  })

  it('returns false when clamd is unreachable', async () => {
    const fake = await startFakeClamd({ reply: '' })
    await new Promise((r) => servers.pop()!.close(r))
    await expect(ping(opts(fake.port))).resolves.toBe(false)
  })
})
