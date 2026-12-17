/** Minimal bridge server standing in for the opencode plugin during e2e tests. */
import { createWsServer } from '../../mcp/lib/ws.mjs'

export async function startMockBridge() {
  let extension = null
  let extensionResolve = null
  let nextId = 1
  const pending = new Map()

  const server = await createWsServer({
    onConnection(conn) {
      let helloSent = false
      conn.on('message', (raw) => {
        let msg
        try {
          msg = JSON.parse(raw)
        } catch {
          return
        }
        if (!helloSent) {
          if (msg?.type === 'hello' && msg.role === 'extension') {
            helloSent = true
            conn.send(JSON.stringify({ type: 'welcome', server: 'e2e-bridge', token: 'e2e-token' }))
            extension = conn
            extensionResolve?.()
            extensionResolve = null
          }
          return
        }
        if (msg?.type === 'response') {
          const entry = pending.get(msg.id)
          if (!entry) return
          pending.delete(msg.id)
          clearTimeout(entry.timer)
          if (msg.ok) entry.resolve(msg.result)
          else entry.reject(new Error(msg.error || 'request failed'))
        } else if (msg?.type === 'ping') {
          conn.send(JSON.stringify({ type: 'pong' }))
        }
      })
      conn.on('close', () => {
        if (extension === conn) extension = null
        for (const [id, entry] of pending) {
          clearTimeout(entry.timer)
          entry.reject(new Error('extension disconnected from the test bridge'))
          pending.delete(id)
        }
      })
    },
  })

  function waitForExtension(timeoutMs = 15000) {
    if (extension) return Promise.resolve()
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error('the extension did not connect to the test bridge')), timeoutMs)
      extensionResolve = () => {
        clearTimeout(timer)
        resolve()
      }
    })
  }

  function request(method, params = {}, options = {}) {
    const sessionID = options.sessionID ?? 'e2e-session'
    const timeoutMs = options.timeoutMs ?? 90_000
    return new Promise((resolve, reject) => {
      if (!extension) {
        reject(new Error('extension is not connected to the test bridge'))
        return
      }
      const id = `e2e_${nextId++}`
      const timer = setTimeout(() => {
        pending.delete(id)
        reject(new Error(`request ${method} timed out after ${timeoutMs}ms`))
      }, timeoutMs)
      pending.set(id, { resolve, reject, timer })
      extension.send(JSON.stringify({ type: 'request', id, method, params: { ...params, __sessionID: sessionID } }))
    })
  }

  function notify(message) {
    if (extension) extension.send(JSON.stringify(message))
  }

  return {
    port: server.port,
    waitForExtension,
    request,
    notify,
    close: () => server.close(),
    get connected() {
      return !!extension
    },
  }
}
