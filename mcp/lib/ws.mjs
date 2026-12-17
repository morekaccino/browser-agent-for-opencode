/**
 * Tiny dependency-free WebSocket (RFC 6455) client + server for ws:// only.
 * Used by the MCP stdio shim (Node 20+) and by the test bridge.
 */
import net from 'node:net'
import http from 'node:http'
import { createHash, randomBytes } from 'node:crypto'

const GUID = '258EAFA5-E914-47DA-95CA-C5AB0DC85B11'
const MAX_PAYLOAD = 16 * 1024 * 1024

export function acceptKey(key) {
  return createHash('sha1').update(String(key) + GUID).digest('base64')
}

export function encodeFrame(opcode, payload, mask) {
  const data = Buffer.isBuffer(payload) ? payload : Buffer.from(payload ?? '')
  const length = data.length
  let header
  if (length < 126) {
    header = Buffer.alloc(2)
    header[1] = length
  } else if (length < 65536) {
    header = Buffer.alloc(4)
    header[1] = 126
    header.writeUInt16BE(length, 2)
  } else {
    header = Buffer.alloc(10)
    header[1] = 127
    header.writeUInt32BE(Math.floor(length / 0x100000000), 2)
    header.writeUInt32BE(length >>> 0, 6)
  }
  header[0] = 0x80 | (opcode & 0x0f)
  if (!mask) return Buffer.concat([header, data])
  header[1] |= 0x80
  const key = randomBytes(4)
  const masked = Buffer.alloc(length)
  for (let index = 0; index < length; index++) masked[index] = data[index] ^ key[index & 3]
  return Buffer.concat([header, key, masked])
}

export class WsConnection {
  constructor(socket, { isClient = false, autoAttach = true } = {}) {
    this.socket = socket
    this.isClient = isClient
    this.open = true
    this.closeSent = false
    this.closeEmitted = false
    this.buffer = Buffer.alloc(0)
    this.fragments = null
    this.fragmentOpcode = 0
    this.listeners = new Map()
    if (autoAttach) this.attach()
  }

  attach() {
    this.socket.on('data', (chunk) => this._feed(chunk))
    this.socket.on('error', () => {
      try {
        this.socket.destroy()
      } catch {
        /* ignore */
      }
    })
    this.socket.on('close', () => this._emitClose())
    this.socket.setNoDelay?.(true)
    return this
  }

  on(event, listener) {
    if (!this.listeners.has(event)) this.listeners.set(event, [])
    this.listeners.get(event).push(listener)
    return this
  }

  _emit(event, ...args) {
    for (const listener of this.listeners.get(event) ?? []) {
      try {
        listener(...args)
      } catch {
        /* listener errors must not break the socket */
      }
    }
  }

  _emitClose() {
    if (this.closeEmitted) return
    this.closeEmitted = true
    this.open = false
    this._emit('close')
  }

  send(text) {
    if (!this.open || this.socket.destroyed) return false
    try {
      this.socket.write(encodeFrame(0x1, Buffer.from(String(text), 'utf8'), this.isClient))
      return true
    } catch {
      return false
    }
  }

  close(code = 1000) {
    if (this.closeSent) return
    this.closeSent = true
    try {
      const payload = Buffer.alloc(2)
      payload.writeUInt16BE(code, 0)
      this.socket.write(encodeFrame(0x8, payload, this.isClient))
      this.socket.end()
    } catch {
      try {
        this.socket.destroy()
      } catch {
        /* ignore */
      }
    }
  }

  _feed(chunk) {
    if (!this.open) return
    this.buffer = this.buffer.length === 0 ? chunk : Buffer.concat([this.buffer, chunk])
    try {
      while (this.open) {
        if (this.buffer.length < 2) break
        const b0 = this.buffer[0]
        const b1 = this.buffer[1]
        const fin = (b0 & 0x80) !== 0
        const opcode = b0 & 0x0f
        const masked = (b1 & 0x80) !== 0
        let length = b1 & 0x7f
        let offset = 2
        if (length === 126) {
          if (this.buffer.length < 4) break
          length = this.buffer.readUInt16BE(2)
          offset = 4
        } else if (length === 127) {
          if (this.buffer.length < 10) break
          const high = this.buffer.readUInt32BE(2)
          const low = this.buffer.readUInt32BE(6)
          length = high * 0x100000000 + low
          offset = 10
        }
        if (length > MAX_PAYLOAD) {
          this.close(1009)
          return
        }
        const maskOffset = offset
        if (masked) offset += 4
        if (this.buffer.length < offset + length) break
        const payload = Buffer.from(this.buffer.subarray(offset, offset + length))
        if (masked) {
          const key = this.buffer.subarray(maskOffset, maskOffset + 4)
          for (let index = 0; index < length; index++) payload[index] ^= key[index & 3]
        }
        this.buffer = this.buffer.subarray(offset + length)

        if (opcode === 0x8) {
          if (!this.closeSent) {
            this.closeSent = true
            try {
              this.socket.write(encodeFrame(0x8, payload.subarray(0, 2), this.isClient))
              this.socket.end()
            } catch {
              /* ignore */
            }
          }
          continue
        }
        if (opcode === 0x9) {
          try {
            this.socket.write(encodeFrame(0xa, payload, this.isClient))
          } catch {
            /* ignore */
          }
          continue
        }
        if (opcode === 0xa) continue
        if (opcode === 0x0) {
          if (!this.fragments) continue
          this.fragments.push(payload)
          if (fin) {
            const full = Buffer.concat(this.fragments)
            this.fragments = null
            if (this.fragmentOpcode === 0x1) this._emit('message', full.toString('utf8'))
          }
          continue
        }
        if (opcode === 0x1 || opcode === 0x2) {
          if (!fin) {
            this.fragments = [payload]
            this.fragmentOpcode = opcode
            continue
          }
          if (opcode === 0x1) this._emit('message', payload.toString('utf8'))
          continue
        }
        /* unknown opcodes are ignored */
      }
    } catch {
      try {
        this.socket.destroy()
      } catch {
        /* ignore */
      }
    }
  }
}

export function connectWs(url, { timeoutMs = 8000 } = {}) {
  return new Promise((resolve, reject) => {
    let parsed
    try {
      parsed = new URL(url)
    } catch {
      reject(new Error(`invalid WebSocket URL: ${url}`))
      return
    }
    if (parsed.protocol !== 'ws:') {
      reject(new Error('only ws:// URLs are supported'))
      return
    }
    const host = parsed.hostname
    const port = Number(parsed.port || 80)
    const path = `${parsed.pathname || '/'}${parsed.search || ''}`
    const key = randomBytes(16).toString('base64')
    const socket = net.connect(port, host)
    let settled = false
    let upgraded = false
    let headerBuffer = Buffer.alloc(0)
    const timer = setTimeout(() => fail(new Error(`WebSocket connection to ${url} timed out after ${timeoutMs}ms`)), timeoutMs)
    const fail = (error) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      try {
        socket.destroy()
      } catch {
        /* ignore */
      }
      reject(error)
    }
    const onError = (error) => fail(error)
    const onClose = () => fail(new Error(`WebSocket connection to ${url} closed before handshake`))
    const onData = (chunk) => {
      if (upgraded) return
      headerBuffer = Buffer.concat([headerBuffer, chunk])
      if (headerBuffer.length > 65536) {
        fail(new Error('invalid WebSocket handshake response'))
        return
      }
      const end = headerBuffer.indexOf('\r\n\r\n')
      if (end < 0) return
      const head = headerBuffer.subarray(0, end).toString('utf8')
      const rest = Buffer.from(headerBuffer.subarray(end + 4))
      headerBuffer = Buffer.alloc(0)
      const lines = head.split('\r\n')
      const status = lines[0] ?? ''
      if (!/^HTTP\/1\.[01]\s+101\b/.test(status)) {
        fail(new Error(`WebSocket handshake failed: ${status || 'no HTTP status'}`))
        return
      }
      let accept = ''
      for (const line of lines.slice(1)) {
        const index = line.indexOf(':')
        if (index > 0 && line.slice(0, index).trim().toLowerCase() === 'sec-websocket-accept') {
          accept = line.slice(index + 1).trim()
        }
      }
      if (accept !== acceptKey(key)) {
        fail(new Error('WebSocket handshake failed: bad Sec-WebSocket-Accept'))
        return
      }
      upgraded = true
      settled = true
      clearTimeout(timer)
      socket.removeListener('data', onData)
      socket.removeListener('error', onError)
      socket.removeListener('close', onClose)
      const conn = new WsConnection(socket, { isClient: true, autoAttach: true })
      if (rest.length > 0) conn._feed(rest)
      resolve(conn)
    }
    socket.on('connect', () => {
      socket.write(
        `GET ${path} HTTP/1.1\r\n` +
          `Host: ${host}:${port}\r\n` +
          'Upgrade: websocket\r\n' +
          'Connection: Upgrade\r\n' +
          `Sec-WebSocket-Key: ${key}\r\n` +
          'Sec-WebSocket-Version: 13\r\n\r\n',
      )
    })
    socket.on('error', onError)
    socket.on('close', onClose)
    socket.on('data', onData)
  })
}

export function createWsServer({ host = '127.0.0.1', port = 0, onConnection } = {}) {
  return new Promise((resolve, reject) => {
    const rawSockets = new Set()
    const server = http.createServer((req, res) => {
      res.writeHead(426, { 'Content-Type': 'text/plain' })
      res.end('WebSocket only')
    })
    server.on('upgrade', (req, socket) => {
      const key = req.headers['sec-websocket-key']
      if (!key) {
        socket.destroy()
        return
      }
      rawSockets.add(socket)
      socket.on('close', () => rawSockets.delete(socket))
      socket.write(
        'HTTP/1.1 101 Switching Protocols\r\n' +
          'Upgrade: websocket\r\n' +
          'Connection: Upgrade\r\n' +
          `Sec-WebSocket-Accept: ${acceptKey(key)}\r\n\r\n`,
      )
      const conn = new WsConnection(socket, { isClient: false, autoAttach: true })
      try {
        onConnection?.(conn, req)
      } catch {
        /* ignore handler errors */
      }
    })
    server.on('error', reject)
    server.listen(port, host, () => {
      const address = server.address()
      resolve({
        server,
        host,
        port: typeof address === 'object' && address ? address.port : port,
        close: () =>
          new Promise((done) => {
            for (const socket of rawSockets) {
              try {
                socket.destroy()
              } catch {
                /* ignore */
              }
            }
            try {
              server.close(() => done())
            } catch {
              done()
            }
          }),
      })
    })
  })
}
