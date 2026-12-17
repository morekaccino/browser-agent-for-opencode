#!/usr/bin/env node
/**
 * MCP stdio shim for the opencode browser bridge.
 *
 * Exposes the same browser_* / workflow_* tools to Claude Code, Codex, Cursor
 * or any MCP client. Tool execution runs inside the live opencode plugin, so
 * screenshot/PDF saving, browser_js helpers and tab ownership behave the same.
 */
import { readFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { join, resolve } from 'node:path'
import { randomUUID } from 'node:crypto'
import { fileURLToPath } from 'node:url'
import { createMcpHandler, startStdioServer } from './lib/mcp-server.mjs'
import { createBridgeClient } from './lib/bridge-client.mjs'

const VERSION = '0.3.0'

function configDir() {
  return process.env.XDG_CONFIG_HOME ? join(process.env.XDG_CONFIG_HOME, 'opencode') : join(homedir(), '.config', 'opencode')
}

function loadConfig() {
  const path = process.env.BROWSER_BRIDGE_CONFIG || join(configDir(), 'browser-bridge.json')
  let parsed
  try {
    parsed = JSON.parse(readFileSync(path, 'utf8'))
  } catch {
    throw new Error(`browser bridge config not found at ${path}. Install the opencode browser bridge plugin first (npm run install-plugin).`)
  }
  if (typeof parsed?.token !== 'string' || !parsed.token) {
    throw new Error(`browser bridge config at ${path} has no token`)
  }
  const port = Number.isInteger(parsed.port) && parsed.port > 0 && parsed.port < 65536 ? parsed.port : 8767
  const host = typeof parsed.host === 'string' && parsed.host ? parsed.host : '127.0.0.1'
  return { host, port, token: parsed.token }
}

export function main({ input = process.stdin, output = process.stdout } = {}) {
  const tools = JSON.parse(readFileSync(new URL('./tools.generated.json', import.meta.url), 'utf8'))
  const sessionId = process.env.BROWSER_BRIDGE_SESSION || `mcp-${randomUUID()}`
  let client = null
  const getClient = () => {
    if (!client) client = createBridgeClient({ ...loadConfig(), sessionId })
    return client
  }
  const handler = createMcpHandler({
    tools,
    version: VERSION,
    callTool: (name, args) => getClient().callTool(name, args),
  })
  const server = startStdioServer({
    handler,
    input,
    output,
    onClose: () => {
      try {
        client?.close()
      } catch {
        /* ignore */
      }
    },
  })
  let shuttingDown = false
  const shutdown = () => {
    if (shuttingDown) return
    shuttingDown = true
    try {
      client?.close()
    } catch {
      /* ignore */
    }
    server.close()
    setTimeout(() => process.exit(0), 150).unref?.()
  }
  process.on('SIGINT', shutdown)
  process.on('SIGTERM', shutdown)
  return { server, shutdown }
}

const entryPath = process.argv[1] ? resolve(process.argv[1]) : ''
if (entryPath && entryPath === resolve(fileURLToPath(import.meta.url))) main()
