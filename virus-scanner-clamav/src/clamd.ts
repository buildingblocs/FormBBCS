import net from 'node:net'
import type { Readable } from 'node:stream'

export type ScanResult = { kind: 'clean' } | { kind: 'infected'; signature: string }

export type ClamdOptions = { host: string; port: number; timeoutMs: number }

/** clamd rejects INSTREAM chunks larger than its StreamMaxLength; keep frames small. */
const MAX_FRAME = 64 * 1024

const FOUND = /^stream: (.+) FOUND$/

const parseReply = (reply: string): ScanResult => {
  if (reply === 'stream: OK') return { kind: 'clean' }
  const found = FOUND.exec(reply)
  if (found) return { kind: 'infected', signature: found[1] }
  if (reply.endsWith('ERROR')) throw new Error(`clamd error: ${reply}`)
  throw new Error(`Unexpected clamd reply: "${reply}"`)
}

const frameHeader = (length: number) => {
  const header = Buffer.alloc(4)
  header.writeUInt32BE(length)
  return header
}

/**
 * Opens a socket to clamd, sends `command`, then lets `send` write any further
 * bytes. Resolves with clamd's null-terminated reply. Rejects on socket error,
 * early close, timeout, or a rejection from `send`.
 */
const exchange = (
  opts: ClamdOptions,
  command: string,
  send: (socket: net.Socket) => Promise<void>,
): Promise<string> =>
  new Promise((resolve, reject) => {
    const socket = net.connect({ host: opts.host, port: opts.port })
    const chunks: Buffer[] = []
    let settled = false

    const finish = (err: Error | null, reply?: string) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      socket.destroy()
      if (err) reject(err)
      else resolve(reply as string)
    }

    const timer = setTimeout(
      () => finish(new Error(`clamd timeout after ${opts.timeoutMs}ms`)),
      opts.timeoutMs,
    )

    const tryReply = () => {
      const all = Buffer.concat(chunks)
      const end = all.indexOf(0)
      if (end !== -1) finish(null, all.subarray(0, end).toString('utf8').trim())
    }

    socket.on('data', (chunk) => {
      chunks.push(chunk)
      tryReply()
    })
    socket.on('end', () => {
      tryReply()
      if (!settled) {
        const partial = Buffer.concat(chunks).toString('utf8').trim()
        if (partial) finish(null, partial)
        else finish(new Error('clamd closed the connection without a reply'))
      }
    })
    socket.on('close', () =>
      finish(new Error('clamd closed the connection without a reply')),
    )
    socket.on('error', (err) => finish(err))

    socket.once('connect', () => {
      socket.write(command)
      send(socket).catch((err: Error) => finish(err))
    })
  })

const write = (socket: net.Socket, data: Buffer) =>
  new Promise<void>((resolve, reject) => {
    if (socket.destroyed) return reject(new Error('clamd socket closed'))
    if (socket.write(data)) return resolve()
    const onDrain = () => {
      socket.off('close', onClose)
      resolve()
    }
    const onClose = () => {
      socket.off('drain', onDrain)
      reject(new Error('clamd socket closed'))
    }
    socket.once('drain', onDrain)
    socket.once('close', onClose)
  })

/** Streams `input` to clamd with INSTREAM and returns the verdict. */
export const scanStream = async (
  input: Readable,
  opts: ClamdOptions,
): Promise<ScanResult> => {
  try {
    const reply = await exchange(opts, 'zINSTREAM\0', async (socket) => {
      for await (const chunk of input) {
        const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)
        for (let offset = 0; offset < buf.length; offset += MAX_FRAME) {
          const part = buf.subarray(offset, offset + MAX_FRAME)
          await write(socket, Buffer.concat([frameHeader(part.length), part]))
        }
      }
      await write(socket, frameHeader(0))
    })
    return parseReply(reply)
  } finally {
    // Always release the source (e.g. an S3 response holding a pooled socket),
    // including when clamd was never reached or timed out mid-read.
    input.destroy()
  }
}

/** True only if clamd answers PING with PONG. Never rejects. */
export const ping = async (opts: ClamdOptions): Promise<boolean> => {
  try {
    return (await exchange(opts, 'zPING\0', async () => {})) === 'PONG'
  } catch {
    return false
  }
}
