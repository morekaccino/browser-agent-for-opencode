/** Producer connection to the opencode browser bridge for tool calls. */
import { connectWs } from './ws.mjs'

export function createBridgeClient({ host = '127.0.0.1', port = 8767, token, sessionId, timeoutMs = 180_000 }) {
  let ws = null
  let connecting = null
  let nextId = 1
  const pending = new Map()

  async function open() {
    let socket
    try {
      socket = await connectWs(`ws://${host}:${port}`, { timeoutMs: 6000 })
    } catch (error) {
      throw new Error(
        `browser bridge is not reachable at ws://${host}:${port} (${error instanceof Error ? error.message : String(error)}). ` +
          'Start opencode with the browser bridge plugin installed and try again.',
      )
    }
    let welcomed = false
    let settleWelcome
    const welcome = new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error('browser bridge did not answer hello within 6 seconds')), 6000)
      settleWelcome = {
        resolve: () => {
          clearTimeout(timer)
          resolve()
        },
        reject: (error) => {
          clearTimeout(timer)
          reject(error)
        },
      }
    })
    socket.on('message', (text) => {
      let message
      try {
        message = JSON.parse(text)
      } catch {
        return
      }
      if (!welcomed) {
        if (message.type === 'welcome') {
          welcomed = true
          settleWelcome.resolve()
        } else if (message.type === 'error') {
          settleWelcome.reject(new Error(`browser bridge rejected the connection: ${message.message ?? 'unknown error'}`))
        }
        return
      }
      if (message.type === 'tool-response' && pending.has(message.id)) {
        const entry = pending.get(message.id)
        pending.delete(message.id)
        clearTimeout(entry.timer)
        if (message.ok) entry.resolve(message.result?.content ?? '')
        else entry.reject(new Error(message.error || 'browser tool failed'))
      }
    })
    socket.on('close', () => {
      if (ws === socket) ws = null
      if (!welcomed) settleWelcome.reject(new Error('browser bridge closed the connection during hello'))
      for (const [id, entry] of pending) {
        clearTimeout(entry.timer)
        entry.reject(new Error('browser bridge connection closed'))
        pending.delete(id)
      }
    })
    socket.send(JSON.stringify({ type: 'hello', role: 'producer', token, version: '2.0.0-mcp' }))
    await welcome
    return socket
  }

  async function ensure() {
    if (ws && ws.open) return ws
    if (!connecting) {
      connecting = open()
        .then((socket) => {
          ws = socket
          return socket
        })
        .finally(() => {
          connecting = null
        })
    }
    return connecting
  }

  async function callTool(name, args) {
    const socket = await ensure()
    const id = `mcp_${nextId++}`
    return await new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        if (pending.delete(id)) reject(new Error(`browser bridge timed out after ${Math.round(timeoutMs / 1000)}s waiting for ${name}`))
      }, timeoutMs)
      pending.set(id, { resolve, reject, timer })
      const sent = socket.send(JSON.stringify({ type: 'tool', id, name, arguments: args ?? {}, sessionID: sessionId }))
      if (!sent) {
        clearTimeout(timer)
        pending.delete(id)
        reject(new Error('browser bridge connection is closed'))
      }
    })
  }

  function close() {
    const socket = ws
    ws = null
    if (!socket || !socket.open) return
    try {
      socket.send(JSON.stringify({ type: 'agent-state', state: 'idle', sessionID: sessionId }))
    } catch {
      /* ignore */
    }
    socket.close(1000)
  }

  return { callTool, close, sessionId }
}
