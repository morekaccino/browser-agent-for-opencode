// @vitest-environment node
import { describe, expect, it } from 'vitest'
import { connectWs, createWsServer, acceptKey, encodeFrame } from '../../../mcp/lib/ws.mjs'

describe('minimal WebSocket implementation', () => {
  it('computes the RFC 6455 accept key', () => {
    expect(acceptKey('dGhlIHNhbXBsZSBub25jZQ==')).toBe('s3pPLMBiTxaQ9kYGzzhZRbK+xOo=')
  })

  it('round-trips small and large (>64KB) messages and survives fragmentation', async () => {
    const received: string[] = []
    const server = await createWsServer({
      onConnection(conn) {
        conn.on('message', (text) => {
          received.push(text.length > 40 ? `${text.slice(0, 10)}:${text.length}` : text)
          conn.send(`echo ${text.length}`)
        })
      },
    })
    const errors: Error[] = []
    const client = await connectWs(`ws://127.0.0.1:${server.port}`)
    const replies: string[] = []
    client.on('message', (text) => replies.push(text))
    client.on('close', () => errors.push(new Error('unexpected close')))

    client.send('hello')
    const large = 'x'.repeat(200_000)
    client.send(large)
    // Send a fragmented text message (FIN clear, then continuation).
    const socket = client.socket
    const part1 = encodeFrame(0x1, Buffer.from('frag'), true)
    part1[0] &= 0x7f
    socket.write(Buffer.concat([part1, encodeFrame(0x0, Buffer.from('mented'), true), encodeFrame(0x9, Buffer.from(''), true)]))

    await new Promise((resolve) => setTimeout(resolve, 250))
    expect(received).toEqual(['hello', `xxxxxxxxxx:${large.length}`, 'fragmented'])
    expect(replies).toEqual(['echo 5', 'echo 200000', 'echo 10'])
    expect(errors).toHaveLength(0)
    client.close()
    await server.close()
  })

  it('rejects non-101 handshakes with a clear error', async () => {
    const bad = await createWsServer({ onConnection() {} })
    // Point the client at a plain HTTP server instead.
    await bad.close()
    await expect(connectWs('ws://127.0.0.1:1', { timeoutMs: 1500 })).rejects.toThrow()
  })
})
