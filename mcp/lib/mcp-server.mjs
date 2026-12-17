/** Minimal MCP (Model Context Protocol) stdio server: initialize, ping, tools. */
import readline from 'node:readline'

const KNOWN_PROTOCOLS = ['2025-06-18', '2025-03-26', '2024-11-05']

export function createMcpHandler({ tools, callTool, version = '0.2.0', protocolVersion = '2025-06-18' }) {
  const toolMap = new Map(tools.map((tool) => [tool.name, tool]))

  return async function handleMessage(message) {
    if (!message || typeof message !== 'object' || Array.isArray(message)) {
      return { jsonrpc: '2.0', id: null, error: { code: -32600, message: 'Invalid Request' } }
    }
    const id = message.id
    const hasId = id !== undefined && id !== null
    const method = typeof message.method === 'string' ? message.method : ''
    if (!method) {
      if (!hasId) return null
      return { jsonrpc: '2.0', id, error: { code: -32600, message: 'Invalid Request' } }
    }
    // Notifications never get a response.
    if (method.startsWith('notifications/')) return null
    if (!hasId) return null

    try {
      if (method === 'initialize') {
        const requested = message.params?.protocolVersion
        const negotiated = typeof requested === 'string' && KNOWN_PROTOCOLS.includes(requested) ? requested : protocolVersion
        return {
          jsonrpc: '2.0',
          id,
          result: {
            protocolVersion: negotiated,
            capabilities: { tools: { listChanged: false } },
            serverInfo: { name: 'browser-bridge', version },
          },
        }
      }
      if (method === 'ping') return { jsonrpc: '2.0', id, result: {} }
      if (method === 'tools/list') {
        return {
          jsonrpc: '2.0',
          id,
          result: {
            tools: tools.map((tool) => ({ name: tool.name, description: tool.description, inputSchema: tool.inputSchema })),
          },
        }
      }
      if (method === 'tools/call') {
        const name = message.params?.name
        if (typeof name !== 'string' || !toolMap.has(name)) {
          return { jsonrpc: '2.0', id, error: { code: -32602, message: `Unknown tool: ${String(name)}` } }
        }
        const args =
          message.params?.arguments && typeof message.params.arguments === 'object' && !Array.isArray(message.params.arguments)
            ? message.params.arguments
            : {}
        try {
          const text = await callTool(name, args)
          return {
            jsonrpc: '2.0',
            id,
            result: { content: [{ type: 'text', text: typeof text === 'string' ? text : JSON.stringify(text ?? null) }] },
          }
        } catch (error) {
          return {
            jsonrpc: '2.0',
            id,
            result: {
              content: [{ type: 'text', text: `Error: ${error instanceof Error ? error.message : String(error)}` }],
              isError: true,
            },
          }
        }
      }
      if (method === 'resources/list') return { jsonrpc: '2.0', id, result: { resources: [] } }
      if (method === 'prompts/list') return { jsonrpc: '2.0', id, result: { prompts: [] } }
      if (method === 'shutdown') return { jsonrpc: '2.0', id, result: {} }
      return { jsonrpc: '2.0', id, error: { code: -32601, message: `Method not found: ${method}` } }
    } catch (error) {
      return {
        jsonrpc: '2.0',
        id,
        error: { code: -32603, message: error instanceof Error ? error.message : String(error) },
      }
    }
  }
}

export function startStdioServer({ handler, input = process.stdin, output = process.stdout, onClose } = {}) {
  const rl = readline.createInterface({ input, crlfDelay: Infinity })
  let queue = Promise.resolve()
  const write = (object) => {
    try {
      output.write(`${JSON.stringify(object)}\n`)
    } catch {
      /* stream closed */
    }
  }
  rl.on('line', (line) => {
    const text = line.trim()
    if (!text) return
    queue = queue.then(async () => {
      let message
      try {
        message = JSON.parse(text)
      } catch {
        write({ jsonrpc: '2.0', id: null, error: { code: -32700, message: 'Parse error' } })
        return
      }
      try {
        const response = await handler(message)
        if (response) write(response)
      } catch (error) {
        write({
          jsonrpc: '2.0',
          id: message?.id ?? null,
          error: { code: -32603, message: error instanceof Error ? error.message : String(error) },
        })
      }
    })
  })
  rl.on('close', () => {
    queue.finally(() => {
      try {
        onClose?.()
      } catch {
        /* ignore */
      }
    })
  })
  return {
    close: () => {
      try {
        rl.close()
      } catch {
        /* ignore */
      }
    },
  }
}
