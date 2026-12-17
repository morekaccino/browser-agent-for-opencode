import { browser } from 'wxt/browser'
import { closeAutomationWindow, markAutomationWindow } from './automation-windows'
import { clearAgentActivity, handleRequest } from './handlers'
import type { BridgeStatus, InboundMessage, OpencodeEndpoint } from './protocol'
import { bindSessionWindow, forgetWindow, windowForSession } from './routing'
import { disconnectRemoteCdp, handleRemoteRequest } from './remote/index'
import { bridgeStatusItem, settings } from './settings'
import { releaseSessionTabs } from './tab-ownership'
import { notifyAgentIdle } from './workflows/runner'
import { getWorkflowSessionPolicy } from './workflows/store'

const PING_INTERVAL = 20000
const BACKOFF = [1000, 2000, 5000, 10000]
const BRIDGE_HOST = 'localhost'

let socket: WebSocket | null = null
let pingTimer: ReturnType<typeof setInterval> | null = null
let reconnectTimer: ReturnType<typeof setTimeout> | null = null
let attempt = 0
let stopped = true
let connecting = false
let generation = 0
let lastMessageAt = 0
let applyingToken = false
let lastStatusKey = ''

async function setStatus(status: BridgeStatus): Promise<void> {
  // Status is persisted to chrome.storage. Writing an identical value on every
  // reconnect attempt is pure churn, so only write when something changed.
  const key = JSON.stringify(status)
  if (key === lastStatusKey) return
  lastStatusKey = key
  await bridgeStatusItem.setValue(status).catch(() => {})
}

export async function startBridge(): Promise<void> {
  if (!stopped) return
  stopped = false
  try {
    await connect()
  } catch {
    /* retries are scheduled internally */
  }
}

export function stopBridge(): void {
  stopped = true
  generation++
  if (pingTimer) clearInterval(pingTimer)
  pingTimer = null
  if (reconnectTimer) clearTimeout(reconnectTimer)
  reconnectTimer = null
  try {
    socket?.close()
  } catch {
    /* ignore */
  }
  socket = null
}

async function connect(): Promise<void> {
  if (stopped || connecting || socket) return
  connecting = true
  const gen = generation
  let retry = true
  try {
    const port = await settings.bridgePort.getValue()
    const token = await settings.bridgeToken.getValue()
    if (gen !== generation || stopped) return
    if (!Number.isInteger(port) || port < 1 || port > 65535) {
      retry = false
      await setStatus({ state: 'error', detail: `invalid bridge port: ${port}` })
      return
    }
    await setStatus({ state: 'connecting', port, detail: `connecting to ws://${BRIDGE_HOST}:${port}` })
    if (gen !== generation || stopped) return

    let ws: WebSocket
    try {
      ws = new WebSocket(`ws://${BRIDGE_HOST}:${port}`)
    } catch (error) {
      await setStatus({
        state: 'error',
        detail: `could not open the bridge socket: ${error instanceof Error ? error.message : String(error)}`,
      })
      return
    }
    socket = ws

    const opened = await new Promise<boolean>((resolve) => {
      const timer = setTimeout(() => resolve(false), 4000)
      ws.onopen = () => {
        clearTimeout(timer)
        resolve(true)
      }
      ws.onerror = () => {
        clearTimeout(timer)
        resolve(false)
      }
      ws.onclose = () => {
        clearTimeout(timer)
        resolve(false)
      }
    })

    if (gen !== generation || stopped) {
      try {
        ws.close()
      } catch {
        /* ignore */
      }
      if (socket === ws) socket = null
      return
    }

    if (!opened) {
      try {
        ws.close()
      } catch {
        /* ignore */
      }
      if (socket === ws) socket = null
      await setStatus({ state: 'disconnected', detail: 'could not reach the plugin bridge' })
      scheduleReconnect()
      return
    }

    ws.onmessage = (event) => {
      if (gen !== generation) return
      lastMessageAt = Date.now()
      void onMessage(String(event.data))
    }

    ws.onclose = () => {
      if (gen !== generation) return
      if (socket === ws) socket = null
      if (pingTimer) clearInterval(pingTimer)
      pingTimer = null
      if (!stopped) {
        void setStatus({ state: 'disconnected', detail: 'bridge connection closed' })
        scheduleReconnect()
      }
    }

    ws.onerror = () => {
      /* onclose will follow */
    }

    ws.send(
      JSON.stringify({
        type: 'hello',
        role: 'extension',
        token,
        version: browser.runtime.getManifest().version,
        extensionId: browser.runtime.id,
      }),
    )
    lastMessageAt = Date.now()

    pingTimer = setInterval(() => {
      if (!socket) return
      if (Date.now() - lastMessageAt > 60_000) {
        // half-dead socket: no pong/request for a minute — force a clean reconnect
        try {
          socket.close()
        } catch {
          /* ignore */
        }
        return
      }
      try {
        socket.send(JSON.stringify({ type: 'ping' }))
      } catch {
        /* ignore */
      }
    }, PING_INTERVAL)
  } catch (error) {
    await setStatus({
      state: 'error',
      detail: error instanceof Error ? error.message : String(error),
    }).catch(() => {})
  } finally {
    connecting = false
    if (!stopped && !socket) {
      if (gen !== generation) {
        // A restart was requested while this attempt was in flight.
        void connect()
      } else if (retry && !reconnectTimer) {
        scheduleReconnect()
      }
    }
  }
}

function scheduleReconnect(): void {
  if (stopped || reconnectTimer) return
  const delay = BACKOFF[Math.min(attempt, BACKOFF.length - 1)]
  attempt++
  reconnectTimer = setTimeout(() => {
    reconnectTimer = null
    if (stopped) return
    void connect()
  }, delay)
}

function normalizeLoopback(url: string): string {
  return url.replace(/^(https?:\/\/)127\.0\.0\.1(?=[:/]|$)/, '$1localhost').replace(/\/$/, '')
}

/** Store the discovered service and (in auto mode) point the panel at it. */
async function applyOpencodeEndpoint(endpoint: OpencodeEndpoint): Promise<void> {
  const normalized: OpencodeEndpoint & { at: number } = {
    ...endpoint,
    url: normalizeLoopback(endpoint.url),
    at: Date.now(),
  }
  await settings.opencodeEndpoint.setValue(normalized).catch(() => {})
  if (!(await settings.opencodeAutoDiscover.getValue().catch(() => true))) return
  await Promise.all([
    settings.opencodeUrl.setValue(normalized.url).catch(() => {}),
    settings.opencodeUsername.setValue(normalized.username || '').catch(() => {}),
    settings.opencodePassword.setValue(normalized.password || '').catch(() => {}),
  ])
}

async function syncPairedToken(token: string | undefined): Promise<void> {
  if (!token) return
  const current = await settings.bridgeToken.getValue().catch(() => '')
  if (current === token) return
  applyingToken = true
  try {
    await settings.bridgeToken.setValue(token)
  } catch {
    /* storage unavailable */
  } finally {
    applyingToken = false
  }
}

async function onMessage(raw: string): Promise<void> {
  let msg: InboundMessage
  try {
    msg = JSON.parse(raw) as InboundMessage
  } catch {
    return
  }

  switch (msg.type) {
    case 'welcome': {
      attempt = 0
      const port = socket ? portFromSocket(socket) : undefined
      const discovered = msg.opencode ? ` · opencode ${msg.opencode.version ?? 'local'}` : ''
      await syncPairedToken(msg.token)
      await setStatus({ state: 'connected', port, detail: msg.server + discovered })
      if (msg.opencode) void applyOpencodeEndpoint(msg.opencode)
      if (typeof msg.cdpUrl === 'string') {
        void settings.remoteCdpUrl.setValue(msg.cdpUrl).catch(() => {})
      }
      break
    }
    case 'remote-config': {
      void settings.remoteCdpUrl.setValue(msg.cdpUrl ?? '').catch(() => {})
      break
    }
    case 'opencode-endpoint': {
      void applyOpencodeEndpoint(msg.opencode)
      break
    }
    case 'error': {
      await setStatus({ state: 'error', detail: msg.message })
      // Never clear the stored token on a mismatch. A bridge with
      // requireToken:true would become unrecoverable, and tokenless pairing
      // does not depend on the old token anyway: the welcome message syncs
      // the current one.
      try {
        socket?.close()
      } catch {
        /* ignore */
      }
      socket = null
      scheduleReconnect()
      break
    }
    case 'request': {
      void handleIncomingRequest(msg.id, msg.method, msg.params ?? {})
      break
    }
    case 'agent-state': {
      if (msg.state === 'idle') {
        void (async () => {
          if (msg.sessionID) {
            const windowId = await windowForSession(msg.sessionID)
            // A session that only used non-browser tools has no window; do
            // not clear another window's halo for it.
            if (windowId != null) await clearAgentActivity(windowId)
            // Tabs the session opened stay open for the user, but stop being
            // owned by the finished run so other sessions can use them.
            await releaseSessionTabs(msg.sessionID)
            // Workflow and desktop-app sessions get a dedicated window. Close
            // it when the agent goes idle; side-panel windows are never in
            // this registry, so they are left alone.
            await closeAutomationWindow(msg.sessionID)
          } else {
            await clearAgentActivity()
          }
          notifyAgentIdle(msg.sessionID)
        })()
      }
      break
    }
    case 'pong':
      break
  }
}

const pendingAutomationWindows = new Map<string, Promise<number | undefined>>()

async function automationWindowFor(sessionID?: string): Promise<number | undefined> {
  if (!sessionID) return undefined
  const bound = await windowForSession(sessionID)
  if (bound != null) {
    const existing = await browser.windows.get(bound).catch(() => null)
    if (existing?.id != null) return existing.id
    await forgetWindow(bound)
  }
  // Parallel first tool calls from one run must share one automation window.
  const pending = pendingAutomationWindows.get(sessionID)
  if (pending) return pending
  const task = (async () => {
    // This session is not owned by a side panel (a scheduled workflow or a
    // desktop-app session). Give it its own window instead of driving whichever
    // Chrome window the user happens to have focused.
    const created = await browser.windows.create({ url: 'about:blank', focused: false }).catch(() => null)
    if (created?.id == null) {
      throw new Error('could not create a dedicated Chrome window for this session')
    }
    await markAutomationWindow(sessionID, created.id)
    await bindSessionWindow(sessionID, created.id)
    const owner = await windowForSession(sessionID)
    if (owner !== created.id) {
      await closeAutomationWindow(sessionID)
      if (owner != null) return owner
      throw new Error('could not bind the dedicated Chrome window to this session')
    }
    return created.id
  })()
  pendingAutomationWindows.set(sessionID, task)
  try {
    return await task
  } finally {
    pendingAutomationWindows.delete(sessionID)
  }
}

async function handleIncomingRequest(id: string, method: string, params: Record<string, unknown>): Promise<void> {
  try {
    const sessionID = typeof params.__sessionID === 'string' ? params.__sessionID : undefined
    const policy = sessionID ? await getWorkflowSessionPolicy(sessionID) : null
    const readOnly = policy != null && !policy.allowSubmissions
    const isWorkflow = method.startsWith('workflows.')
    const remoteCdpUrl = isWorkflow || method === 'ping' ? '' : await settings.remoteCdpUrl.getValue().catch(() => '')
    const result = remoteCdpUrl
      ? await handleRemoteRequest(remoteCdpUrl, method, params, { sessionID, readOnly })
      : await handleLocalRequest(method, params, { sessionID, readOnly })
    send({ type: 'response', id, ok: true, result })
  } catch (error) {
    send({ type: 'response', id, ok: false, error: error instanceof Error ? error.message : String(error) })
  }
}

async function handleLocalRequest(
  method: string,
  params: Record<string, unknown>,
  context: { sessionID?: string; readOnly: boolean },
): Promise<unknown> {
  const { sessionID, readOnly } = context
  const needsWindow =
    !method.startsWith('workflows.') && method !== 'ping' && method !== 'downloads.list'
  const windowId = needsWindow
    ? await automationWindowFor(sessionID)
    : sessionID
      ? await windowForSession(sessionID)
      : undefined
  return handleRequest(method, params, { sessionID, windowId, readOnly })
}

function send(message: unknown): void {
  try {
    socket?.send(JSON.stringify(message))
  } catch {
    /* ignore */
  }
}

function portFromSocket(ws: WebSocket): number | undefined {
  const match = /:(\d+)$/.exec(ws.url)
  return match ? Number(match[1]) : undefined
}

export function restartBridge(): void {
  stopBridge()
  stopped = false
  attempt = 0
  void connect()
}

/** Called by the periodic alarm — keeps retrying even after the SW was suspended. */
export function ensureBridgeConnected(): void {
  if (stopped) {
    stopped = false
    attempt = 0
  }
  if (!socket && !connecting) {
    if (reconnectTimer) {
      clearTimeout(reconnectTimer)
      reconnectTimer = null
    }
    void connect()
  }
}

export function initBridge(): void {
  settings.bridgePort.watch(() => restartBridge())
  settings.bridgeToken.watch(() => {
    if (!applyingToken) restartBridge()
  })
  settings.opencodeAutoDiscover.watch((enabled) => {
    if (!enabled) return
    void settings.opencodeEndpoint.getValue().then((endpoint) => {
      if (endpoint) void applyOpencodeEndpoint(endpoint)
    })
  })
  settings.remoteCdpUrl.watch((url) => {
    if (!url) disconnectRemoteCdp()
  })
  void startBridge()
}
