// @vitest-environment node
import { describe, expect, it } from 'vitest'
import { spawn } from 'node:child_process'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, dirname } from 'node:path'
import { fileURLToPath } from 'node:url'
import { createMcpHandler } from '../../../mcp/lib/mcp-server.mjs'
import { createBridgeClient } from '../../../mcp/lib/bridge-client.mjs'
import { createWsServer } from '../../../mcp/lib/ws.mjs'
import { generateManifest } from '../../../scripts/build-mcp-manifest.mjs'

const root = join(dirname(fileURLToPath(import.meta.url)), '..', '..', '..')
const manifestPath = join(root, 'mcp', 'tools.generated.json')
const entry = join(root, 'mcp', 'browser-bridge-mcp.mjs')

const sampleTools = [
  { name: 'browser_tabs', description: 'Tabs', inputSchema: { type: 'object', properties: {} } },
  { name: 'browser_click', description: 'Click', inputSchema: { type: 'object', properties: { ref: { type: 'string' } } } },
]

describe('MCP protocol handler', () => {
  it('handles initialize, notifications, tools/list and tools/call', async () => {
    const calls: unknown[] = []
    const handler = createMcpHandler({
      tools: sampleTools,
      callTool: async (name, args) => {
        calls.push([name, args])
        if (name === 'browser_click' && !args.ref) throw new Error('ref is required')
        return `${name} ok`
      },
      version: '9.9.9',
    })
    const init = await handler({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-06-18' } })
    expect(init).toMatchObject({ jsonrpc: '2.0', id: 1, result: { protocolVersion: '2025-06-18', serverInfo: { name: 'browser-bridge', version: '9.9.9' } } })
    expect(init.result.capabilities.tools).toEqual({ listChanged: false })
    expect(await handler({ jsonrpc: '2.0', method: 'notifications/initialized' })).toBeNull()
    expect(await handler({ jsonrpc: '2.0', id: 2, method: 'ping' })).toEqual({ jsonrpc: '2.0', id: 2, result: {} })
    const list = await handler({ jsonrpc: '2.0', id: 3, method: 'tools/list' })
    expect(list.result.tools.map((tool: any) => tool.name)).toEqual(['browser_tabs', 'browser_click'])
    expect(list.result.tools[1].inputSchema.properties.ref.type).toBe('string')

    const ok = await handler({ jsonrpc: '2.0', id: 4, method: 'tools/call', params: { name: 'browser_click', arguments: { ref: 'e1' } } })
    expect(ok.result.isError).toBeUndefined()
    expect(ok.result.content[0]).toEqual({ type: 'text', text: 'browser_click ok' })
    expect(calls).toEqual([['browser_click', { ref: 'e1' }]])

    const failed = await handler({ jsonrpc: '2.0', id: 5, method: 'tools/call', params: { name: 'browser_click', arguments: {} } })
    expect(failed.result.isError).toBe(true)
    expect(failed.result.content[0].text).toContain('ref is required')

    const unknownTool = await handler({ jsonrpc: '2.0', id: 6, method: 'tools/call', params: { name: 'nope' } })
    expect(unknownTool.error.code).toBe(-32602)
    const unknownMethod = await handler({ jsonrpc: '2.0', id: 7, method: 'no/such/method' })
    expect(unknownMethod.error.code).toBe(-32601)
    expect(await handler({ jsonrpc: '2.0', id: 8, method: 'resources/list' })).toMatchObject({ result: { resources: [] } })
    expect(await handler({ jsonrpc: '2.0', id: 9, method: 'prompts/list' })).toMatchObject({ result: { prompts: [] } })
  })
})

describe('generated MCP tool manifest', () => {
  it('is in sync with the plugin tool definitions', async () => {
    const generated = await generateManifest()
    const onDisk = JSON.parse((await import('node:fs')).readFileSync(manifestPath, 'utf8'))
    expect(onDisk).toEqual(generated)
    expect(generated.length).toBe(24)
    const names = generated.map((tool: any) => tool.name)
    expect(new Set(names).size).toBe(names.length)
    for (const name of ['browser_js', 'browser_find', 'browser_network', 'browser_drag', 'browser_storage', 'browser_pdf', 'browser_device']) {
      expect(names).toContain(name)
    }
    for (const tool of generated) {
      expect(typeof tool.description).toBe('string')
      expect(tool.description.length).toBeGreaterThan(20)
      expect(tool.inputSchema?.type).toBe('object')
      expect(tool.inputSchema.additionalProperties).toBe(false)
    }
  })
})

describe('bridge client + MCP stdio entry', () => {
  it('routes tool calls through the producer tool protocol', async () => {
    const seen: any[] = []
    const server = await createWsServer({
      onConnection(conn) {
        conn.on('message', (raw) => {
          const msg = JSON.parse(raw)
          if (msg.type === 'hello') {
            expect(msg.role).toBe('producer')
            expect(msg.token).toBe('secret-token')
            conn.send(JSON.stringify({ type: 'welcome', server: 'test' }))
          } else if (msg.type === 'tool') {
            seen.push(msg)
            if (msg.name === 'browser_tabs') {
              conn.send(JSON.stringify({ type: 'tool-response', id: msg.id, ok: true, result: { content: `tabs:${JSON.stringify(msg.arguments)} session:${msg.sessionID}` } }))
            } else {
              conn.send(JSON.stringify({ type: 'tool-response', id: msg.id, ok: false, error: 'boom' }))
            }
          }
        })
      },
    })
    const client = createBridgeClient({ host: '127.0.0.1', port: server.port, token: 'secret-token', sessionId: 'mcp-test-1' })
    const tabs = await client.callTool('browser_tabs', { action: 'list' })
    expect(tabs).toBe('tabs:{"action":"list"} session:mcp-test-1')
    await expect(client.callTool('browser_click', {})).rejects.toThrow('boom')
    expect(seen.map((m) => m.type)).toEqual(['tool', 'tool'])
    client.close()
    await server.close()
  })

  it('runs the real stdio entry as an MCP server subprocess', async () => {
    const tmp = mkdtempSync(join(tmpdir(), 'ocb-mcp-test-'))
    const bridge = await createWsServer({
      onConnection(conn) {
        conn.on('message', (raw) => {
          const msg = JSON.parse(raw)
          if (msg.type === 'hello') conn.send(JSON.stringify({ type: 'welcome', server: 'test', token: 'secret-token' }))
          else if (msg.type === 'tool') {
            conn.send(JSON.stringify({ type: 'tool-response', id: msg.id, ok: true, result: { content: `ran ${msg.name} ${JSON.stringify(msg.arguments)}` } }))
          } else if (msg.type === 'agent-state') seenIdle.push(msg)
        })
      },
    })
    const seenIdle: any[] = []
    const configFile = join(tmp, 'browser-bridge.json')
    writeFileSync(configFile, JSON.stringify({ token: 'secret-token', port: bridge.port }))
    const child = spawn(process.execPath, [entry], {
      env: { ...process.env, BROWSER_BRIDGE_CONFIG: configFile, BROWSER_BRIDGE_SESSION: 'mcp-sub-1' },
      stdio: ['pipe', 'pipe', 'pipe'],
    })
    let buffer = ''
    const responses: any[] = []
    let waiter: (() => void) | null = null
    child.stdout.on('data', (chunk) => {
      buffer += String(chunk)
      let index
      while ((index = buffer.indexOf('\n')) >= 0) {
        const line = buffer.slice(0, index).trim()
        buffer = buffer.slice(index + 1)
        if (line) responses.push(JSON.parse(line))
        waiter?.()
      }
    })
    const send = (obj: unknown) => child.stdin.write(`${JSON.stringify(obj)}\n`)
    const waitFor = async (count: number) => {
      const started = Date.now()
      while (responses.length < count) {
        if (Date.now() - started > 8000) throw new Error(`timed out waiting for ${count} MCP responses (got ${responses.length})`)
        await new Promise<void>((resolve) => {
          waiter = () => resolve()
          setTimeout(resolve, 50)
        })
      }
    }
    try {
      send({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'vitest', version: '1' } } })
      send({ jsonrpc: '2.0', method: 'notifications/initialized' })
      send({ jsonrpc: '2.0', id: 2, method: 'tools/list' })
      send({ jsonrpc: '2.0', id: 3, method: 'tools/call', params: { name: 'browser_find', arguments: { query: 'Save' } } })
      await waitFor(3)
      expect(responses[0].result.serverInfo.name).toBe('browser-bridge')
      expect(responses[1].result.tools.length).toBe(24)
      expect(responses[2].result.content[0].text).toBe('ran browser_find {"query":"Save"}')
      child.stdin.end()
      await new Promise((resolve) => setTimeout(resolve, 300))
      expect(seenIdle.length).toBeGreaterThanOrEqual(0)
    } finally {
      child.kill()
      await bridge.close()
      rmSync(tmp, { recursive: true, force: true })
    }
  })

  it('reports a clear error when the bridge is unreachable', async () => {
    const tmp = mkdtempSync(join(tmpdir(), 'ocb-mcp-test-'))
    const configFile = join(tmp, 'browser-bridge.json')
    writeFileSync(configFile, JSON.stringify({ token: 'x', port: 1 }))
    const client = createBridgeClient({ host: '127.0.0.1', port: 1, token: 'x', sessionId: 's' })
    await expect(client.callTool('browser_tabs', {})).rejects.toThrow(/browser bridge is not reachable/)
    rmSync(tmp, { recursive: true, force: true })
  })
})
