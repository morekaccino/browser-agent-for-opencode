/**
 * Optional remote-browser backend.
 *
 * When browser-bridge.json sets `cdpUrl`, every browser_* tool call is served
 * by that Chrome DevTools endpoint instead of the local extension tab APIs.
 * Page interactions run a small self-contained page runtime (page-agent.ts)
 * over Runtime.evaluate; input that needs native browser behavior (modified
 * clicks, drags, coordinates) uses Input.dispatch* on the same session.
 */
import { clearConsole, formatConsole, pushConsole, readConsole } from '../console-buffer'
import { clearDialogs, formatDialogEntry, pushDialog, readDialogs } from '../dialog-buffer'
import { clearActiveDialogPolicy, getActiveDialogPolicy, setActiveDialogPolicy } from '../dialog-policy'
import { evaluateSmart, type EvalResult } from '../eval-format'
import { parseKeyCombo, parseModifierList } from '../key-combo'
import {
  clearNetwork,
  formatNetworkBody,
  formatNetworkList,
  getNetworkEntry,
  patchNetwork,
  pushNetwork,
  readNetwork,
} from '../network-buffer'
import { formatSnapshotDiff } from '../page/diff'
import type { TabInfo } from '../protocol'
import {
  claimTab,
  forgetOwnedTab,
  ownerOfTab,
  releaseSessionTabs,
  releaseTab,
  tabOwners,
} from '../tab-ownership'
import { pageAgentMain } from './page-agent'

const CONSOLE_TAIL = 25
const CDP_TIMEOUT_MS = 60_000
const NETWORK_BODY_CHARS = 16000

interface RemoteTarget {
  targetId: string
  tabId: number
  url: string
  title: string
}

interface PendingCall {
  resolve: (value: any) => void
  reject: (error: Error) => void
  timer: ReturnType<typeof setTimeout>
}

interface NetTrack {
  tabId: number
  id: number
  kind: 'fetch' | 'xhr'
  started: number
  monoStart: number
  mime: string
  textual: boolean
}

interface SnapshotBaseline {
  url: string
  ts: number
  texts: { full?: string; roles?: string }
  lastMode: 'full' | 'roles'
}

const remote = {
  url: '',
  ws: null as WebSocket | null,
  open: false,
  nextId: 1,
  pending: new Map<number, PendingCall>(),
  targets: new Map<string, RemoteTarget>(),
  targetByTab: new Map<number, string>(),
  sessionsByTarget: new Map<string, string>(),
  targetBySession: new Map<string, number>(),
  attaching: new Map<string, Promise<string>>(),
  nextTabId: 900001,
  activeTabId: null as number | null,
  connectPromise: null as Promise<void> | null,
  connectingUrl: '',
  netSeq: 0,
  netRequests: new Map<string, NetTrack>(),
  snapshotBaselines: new Map<number, SnapshotBaseline>(),
}

export interface RemoteContext {
  sessionID?: string
  readOnly?: boolean
}

function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms))
}

function failPending(reason: string): void {
  for (const [, entry] of remote.pending) {
    clearTimeout(entry.timer)
    entry.reject(new Error(reason))
  }
  remote.pending.clear()
}

function clearRemoteBuffers(): void {
  for (const target of remote.targets.values()) {
    clearConsole(target.tabId)
    clearNetwork(target.tabId)
    clearDialogs(target.tabId)
    remote.snapshotBaselines.delete(target.tabId)
  }
  remote.targets.clear()
  remote.targetByTab.clear()
  remote.sessionsByTarget.clear()
  remote.targetBySession.clear()
  remote.attaching.clear()
  remote.netRequests.clear()
  remote.activeTabId = null
}

/** Drop the connection and all remote tab state. The next request reconnects. */
export function disconnectRemoteCdp(): void {
  const ws = remote.ws
  remote.ws = null
  remote.open = false
  remote.url = ''
  failPending('remote browser connection closed')
  clearRemoteBuffers()
  if (ws) {
    try {
      ws.close()
    } catch {
      /* ignore */
    }
  }
}

function handleDisconnect(reason: string): void {
  if (!remote.ws && !remote.open) return
  remote.ws = null
  remote.open = false
  remote.url = ''
  failPending(reason)
  clearRemoteBuffers()
}

function sendCdp<T = any>(method: string, params: Record<string, unknown> = {}, sessionId?: string): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const ws = remote.ws
    if (!ws || ws.readyState !== WebSocket.OPEN) {
      reject(new Error('remote browser is not connected'))
      return
    }
    const id = remote.nextId++
    const timer = setTimeout(() => {
      if (remote.pending.delete(id)) reject(new Error(`remote browser timed out after ${CDP_TIMEOUT_MS}ms (${method})`))
    }, CDP_TIMEOUT_MS)
    remote.pending.set(id, { resolve, reject, timer })
    try {
      ws.send(JSON.stringify({ id, method, params, ...(sessionId ? { sessionId } : {}) }))
    } catch (error) {
      clearTimeout(timer)
      remote.pending.delete(id)
      reject(error instanceof Error ? error : new Error(String(error)))
    }
  })
}

async function resolveDevToolsWsUrl(target: string): Promise<string> {
  if (/^wss?:\/\//i.test(target)) return target
  const base = (/^https?:\/\//i.test(target) ? target : `http://${target}`).replace(/\/+$/, '')
  let response: Response
  try {
    response = await fetch(`${base}/json/version`, { signal: AbortSignal.timeout(6000) })
  } catch (error) {
    throw new Error(`could not reach remote Chrome at ${target} (${errorText(error)})`)
  }
  if (!response.ok) throw new Error(`remote Chrome at ${target} answered HTTP ${response.status} for /json/version`)
  let info: any
  try {
    info = await response.json()
  } catch {
    throw new Error(`remote Chrome at ${target} returned invalid JSON for /json/version`)
  }
  if (typeof info?.webSocketDebuggerUrl !== 'string' || !info.webSocketDebuggerUrl) {
    throw new Error(
      `remote Chrome at ${target} did not report a webSocketDebuggerUrl. ` +
        'Start Chrome with --remote-debugging-port=<port> and use http://host:port or its ws:// DevTools URL.',
    )
  }
  return info.webSocketDebuggerUrl
}

function upsertTarget(info: any): void {
  if (!info || info.type !== 'page') return
  const targetId = String(info.targetId ?? '')
  if (!targetId) return
  const url = String(info.url ?? 'about:blank')
  if (/^(devtools|chrome-extension):\/\//i.test(url)) return
  const existing = remote.targets.get(targetId)
  if (existing) {
    if (info.url) existing.url = String(info.url)
    if (info.title) existing.title = String(info.title)
    return
  }
  const tabId = remote.nextTabId++
  const target: RemoteTarget = { targetId, tabId, url, title: String(info.title ?? '') }
  remote.targets.set(targetId, target)
  remote.targetByTab.set(tabId, targetId)
  if (remote.activeTabId == null) remote.activeTabId = tabId
  // Attach early so console and network events are recorded from now on.
  void ensureSession(targetId).catch(() => {})
}

function removeTarget(targetId: string): void {
  const target = remote.targets.get(targetId)
  if (!target) return
  remote.targets.delete(targetId)
  remote.targetByTab.delete(target.tabId)
  const sessionId = remote.sessionsByTarget.get(targetId)
  if (sessionId) {
    remote.sessionsByTarget.delete(targetId)
    remote.targetBySession.delete(sessionId)
  }
  clearConsole(target.tabId)
  clearNetwork(target.tabId)
  clearDialogs(target.tabId)
  remote.snapshotBaselines.delete(target.tabId)
  for (const [requestId, track] of remote.netRequests) {
    if (track.tabId === target.tabId) remote.netRequests.delete(requestId)
  }
  void forgetOwnedTab(target.tabId)
  if (remote.activeTabId === target.tabId) {
    const next = [...remote.targets.values()].sort((a, b) => a.tabId - b.tabId)[0]
    remote.activeTabId = next ? next.tabId : null
  }
}

function remoteObjectToString(obj: any): string {
  if (!obj) return 'undefined'
  try {
    if ('value' in obj && obj.value !== undefined) {
      if (typeof obj.value === 'string') return obj.value
      return JSON.stringify(obj.value)
    }
    if (obj.preview) {
      const props = (obj.preview.properties ?? []).map((p: any) => `${p.name}: ${p.value}`)
      if (props.length) return `${obj.description ?? obj.preview.description ?? obj.preview.subtype ?? obj.type} {${props.join(', ')}}`
    }
    if (obj.unserializableValue) return String(obj.unserializableValue)
    return obj.description ?? obj.type ?? 'unknown'
  } catch {
    return obj?.description ?? 'unknown'
  }
}

function handleNetworkEvent(method: string, params: any, tabId: number | undefined, sessionId: string | undefined): void {
  if (tabId == null || !params) return
  const requestId = String(params.requestId ?? '')
  if (!requestId) return

  if (method === 'Network.requestWillBeSent') {
    const type = String(params.type ?? '')
    if (type !== 'Fetch' && type !== 'XHR') return
    const existing = remote.netRequests.get(requestId)
    if (existing && params.redirectResponse) {
      const status = Number(params.redirectResponse.status ?? 0)
      patchNetwork(existing.tabId, existing.id, {
        state: 'done',
        status,
        ok: status >= 200 && status < 400,
        durationMs: Math.max(0, Math.round(((Number(params.timestamp) || existing.monoStart) - existing.monoStart) * 1000)),
      })
    }
    const request = params.request ?? {}
    const id = ++remote.netSeq
    const track: NetTrack = {
      tabId,
      id,
      kind: type === 'XHR' ? 'xhr' : 'fetch',
      started: Date.now(),
      monoStart: Number(params.timestamp) || 0,
      mime: '',
      textual: false,
    }
    remote.netRequests.set(requestId, track)
    pushNetwork(tabId, {
      id,
      kind: track.kind,
      method: String(request.method ?? 'GET').toUpperCase().slice(0, 20),
      url: String(request.url ?? ''),
      state: 'pending',
      ts: track.started,
    })
    return
  }

  const track = remote.netRequests.get(requestId)
  if (!track) return

  if (method === 'Network.responseReceived') {
    const response = params.response ?? {}
    const status = Number(response.status ?? 0)
    const mime = String(response.mimeType ?? '').toLowerCase()
    track.mime = mime
    track.textual = !/event-stream/.test(mime) && /json|text|xml|javascript|graphql|html|css|x-www-form-urlencoded/.test(mime)
    patchNetwork(track.tabId, track.id, {
      status,
      ok: status >= 200 && status < 400,
      ...(mime ? { responseType: /json/.test(mime) ? 'json' : 'text' } : {}),
    })
    return
  }

  if (method === 'Network.loadingFinished') {
    remote.netRequests.delete(requestId)
    const durationMs =
      track.monoStart > 0 && typeof params.timestamp === 'number'
        ? Math.max(0, Math.round((params.timestamp - track.monoStart) * 1000))
        : Date.now() - track.started
    patchNetwork(track.tabId, track.id, { state: 'done', durationMs })
    if (!track.textual || !sessionId) return
    void sendCdp<{ body: string; base64Encoded: boolean }>('Network.getResponseBody', { requestId }, sessionId)
      .then((body) => {
        let text: string | undefined
        try {
          if (!body?.base64Encoded) text = String(body?.body ?? '').slice(0, NETWORK_BODY_CHARS)
          else if (/json|text|xml|javascript|graphql|html|css/.test(track.mime) && body.body.length <= 40000) {
            const binary = atob(body.body)
            const bytes = new Uint8Array(binary.length)
            for (let index = 0; index < binary.length; index++) bytes[index] = binary.charCodeAt(index)
            text = new TextDecoder().decode(bytes).slice(0, NETWORK_BODY_CHARS)
          }
        } catch {
          text = undefined
        }
        if (text != null) patchNetwork(track.tabId, track.id, { responseText: text })
      })
      .catch(() => {})
    return
  }

  if (method === 'Network.loadingFailed') {
    remote.netRequests.delete(requestId)
    patchNetwork(track.tabId, track.id, {
      state: 'error',
      error: String(params.errorText ?? 'request failed').slice(0, 300),
      durationMs: Math.max(0, Date.now() - track.started),
    })
  }
}

function onCdpMessage(msg: any): void {
  if (!msg || typeof msg !== 'object') return
  if (msg.id != null) {
    const entry = remote.pending.get(msg.id)
    if (!entry) return
    remote.pending.delete(msg.id)
    clearTimeout(entry.timer)
    if (msg.error) entry.reject(new Error(`remote Chrome error (${msg.error.code ?? '?'}): ${msg.error.message ?? 'unknown'}`))
    else entry.resolve(msg.result ?? {})
    return
  }
  const method = String(msg.method ?? '')
  const params = msg.params ?? {}
  const sessionId: string | undefined = typeof msg.sessionId === 'string' ? msg.sessionId : undefined
  const tabId = sessionId ? remote.targetBySession.get(sessionId) : undefined

  try {
    if (method === 'Target.targetCreated' || method === 'Target.targetInfoChanged') {
      upsertTarget(params.targetInfo)
    } else if (method === 'Target.targetDestroyed') {
      const targetId = String(params.targetId ?? '')
      if (targetId) removeTarget(targetId)
    } else if (method === 'Target.detachedFromTarget') {
      const detached = String(params.sessionId ?? '')
      if (detached) {
        remote.targetBySession.delete(detached)
        for (const [tid, sid] of remote.sessionsByTarget) {
          if (sid === detached) {
            remote.sessionsByTarget.delete(tid)
            break
          }
        }
      }
    } else if (method === 'Runtime.consoleAPICalled' && tabId != null) {
      const type = String(params.type ?? 'log')
      const level = type === 'warning' ? 'warn' : type === 'log' || type === 'info' || type === 'warn' || type === 'error' || type === 'debug' ? type : 'log'
      pushConsole(tabId, {
        level,
        text: (params.args ?? []).map(remoteObjectToString).join(' ').slice(0, 4000),
        ts: params.timestamp ?? Date.now(),
        source: 'console',
      })
    } else if (method === 'Runtime.exceptionThrown' && tabId != null) {
      const details = params.exceptionDetails ?? {}
      const description = details.exception?.description ?? details.text ?? 'Uncaught error'
      const loc = details.url ? ` at ${details.url}:${(details.lineNumber ?? 0) + 1}` : ''
      pushConsole(tabId, {
        level: 'error',
        text: `${description}${loc}`.slice(0, 4000),
        ts: Date.now(),
        source: 'exception',
        url: details.url,
        line: details.lineNumber,
      })
    } else if (method === 'Log.entryAdded' && tabId != null) {
      const entry = params.entry ?? {}
      const level = entry.level === 'warning' ? 'warn' : entry.level === 'verbose' ? 'debug' : entry.level === 'info' || entry.level === 'error' ? entry.level : 'log'
      pushConsole(tabId, {
        level,
        text: String(entry.text ?? '').slice(0, 3000),
        ts: entry.timestamp ?? Date.now(),
        source: 'browser',
        url: entry.url,
        line: entry.lineNumber,
      })
    } else if (method === 'Page.javascriptDialogOpening' && tabId != null) {
      const type = params.type === 'beforeunload' ? 'beforeunload' : params.type === 'alert' || params.type === 'confirm' || params.type === 'prompt' ? params.type : 'other'
      const active = getActiveDialogPolicy(tabId)
      const accepted = type === 'beforeunload' ? true : active.policy === 'accept'
      const promptText = type === 'prompt' && accepted ? active.text || String(params.defaultPrompt ?? '') : undefined
      pushDialog(tabId, {
        ts: Date.now(),
        type,
        message: String(params.message ?? ''),
        accepted,
        ...(promptText != null ? { promptText } : {}),
        url: params.url,
        via: 'debugger',
      })
      if (sessionId) {
        void sendCdp(
          'Page.handleJavaScriptDialog',
          { accept: accepted, ...(type === 'prompt' && accepted ? { promptText: promptText ?? '' } : {}) },
          sessionId,
        ).catch(() => {})
      }
    } else if (method === 'Page.frameNavigated' && tabId != null) {
      const frame = params.frame ?? {}
      if (!frame.parentId) {
        clearConsole(tabId)
        clearNetwork(tabId)
        clearDialogs(tabId)
        remote.snapshotBaselines.delete(tabId)
        const targetId = remote.targetByTab.get(tabId)
        const target = targetId ? remote.targets.get(targetId) : undefined
        if (target && frame.url) target.url = String(frame.url)
      }
    } else if (method.startsWith('Network.')) {
      handleNetworkEvent(method, params, tabId, sessionId)
    }
  } catch {
    /* never crash on a malformed event */
  }
}

async function ensureSession(targetId: string): Promise<string> {
  const existing = remote.sessionsByTarget.get(targetId)
  if (existing) return existing
  const inflight = remote.attaching.get(targetId)
  if (inflight) return inflight
  const task = (async () => {
    const response = await sendCdp<{ sessionId: string }>('Target.attachToTarget', { targetId, flatten: true })
    const sessionId = response.sessionId
    const target = remote.targets.get(targetId)
    if (!target) throw new Error('remote tab no longer exists')
    remote.sessionsByTarget.set(targetId, sessionId)
    remote.targetBySession.set(sessionId, target.tabId)
    await Promise.all([
      sendCdp('Runtime.enable', {}, sessionId).catch(() => {}),
      sendCdp('Log.enable', {}, sessionId).catch(() => {}),
      sendCdp('Page.enable', {}, sessionId).catch(() => {}),
      sendCdp('Network.enable', {}, sessionId).catch(() => {}),
      sendCdp('Emulation.setFocusEmulationEnabled', { enabled: true }, sessionId).catch(() => {}),
    ])
    return sessionId
  })()
  remote.attaching.set(targetId, task)
  try {
    return await task
  } finally {
    remote.attaching.delete(targetId)
  }
}

async function openConnection(target: string): Promise<void> {
  const wsUrl = await resolveDevToolsWsUrl(target)
  let ws: WebSocket
  try {
    ws = new WebSocket(wsUrl)
  } catch (error) {
    throw new Error(`could not open the remote DevTools WebSocket: ${errorText(error)}`)
  }
  remote.ws = ws
  await new Promise<void>((resolve, reject) => {
    const timer = setTimeout(() => {
      reject(new Error('timed out opening the remote DevTools WebSocket'))
    }, 8000)
    ws.onopen = () => {
      clearTimeout(timer)
      resolve()
    }
    ws.onerror = () => {
      clearTimeout(timer)
      reject(new Error('remote DevTools WebSocket error'))
    }
    ws.onclose = () => {
      clearTimeout(timer)
      reject(new Error('remote DevTools WebSocket closed before opening'))
    }
  })
  remote.open = true
  ws.onmessage = (event) => {
    if (remote.ws !== ws) return
    try {
      onCdpMessage(JSON.parse(String(event.data)))
    } catch {
      /* ignore invalid frames */
    }
  }
  ws.onclose = () => {
    if (remote.ws === ws) handleDisconnect('remote browser connection closed')
  }
  ws.onerror = () => {}
  await sendCdp('Target.setDiscoverTargets', { discover: true })
  const { targetInfos = [] } = await sendCdp<{ targetInfos: any[] }>('Target.getTargets')
  for (const info of targetInfos) upsertTarget(info)
}

async function ensureConnected(target: string): Promise<void> {
  const url = String(target ?? '').trim()
  if (!url) throw new Error('remote cdpUrl is empty')
  if (remote.open && remote.ws && remote.url === url) return
  if (remote.connectPromise && remote.connectingUrl === url) return remote.connectPromise
  disconnectRemoteCdp()
  remote.url = url
  remote.connectingUrl = url
  remote.connectPromise = (async () => {
    try {
      await openConnection(url)
    } catch (error) {
      disconnectRemoteCdp()
      throw new Error(`could not connect to the remote browser at ${url}: ${errorText(error)}`)
    } finally {
      remote.connectPromise = null
      remote.connectingUrl = ''
    }
  })()
  return remote.connectPromise
}

/* ------------------------------------------------------------------ tabs */

function sortedTargets(): RemoteTarget[] {
  return [...remote.targets.values()].sort((a, b) => a.tabId - b.tabId)
}

function targetTabInfo(target: RemoteTarget): TabInfo {
  return {
    id: target.tabId,
    title: target.title,
    url: target.url,
    active: remote.activeTabId === target.tabId,
    // A remote CDP browser is one logical window shared by sessions using the
    // remote backend. It is not mapped to local Chrome windows.
    windowId: 1,
  }
}

async function checkOwnership(tabId: number, sessionID?: string): Promise<void> {
  if (!sessionID) return
  const owner = await ownerOfTab(tabId)
  if (owner && owner !== sessionID) {
    throw new Error(
      `tab ${tabId} was opened by another opencode session (${owner}) and is busy. ` +
        'Pick another tab from browser_tabs action=list, open a new tab, or wait for that session to finish.',
    )
  }
}

async function resolveRemoteTab(tabId: number | undefined, sessionID?: string): Promise<RemoteTarget> {
  if (tabId != null) {
    const targetId = remote.targetByTab.get(tabId)
    const target = targetId ? remote.targets.get(targetId) : undefined
    if (!target) throw new Error(`tab ${tabId} does not exist in the remote browser`)
    await checkOwnership(target.tabId, sessionID)
    return target
  }
  const sorted = sortedTargets()
  const active = sorted.find((target) => target.tabId === remote.activeTabId) ?? sorted[0]
  if (!active) throw new Error('the remote browser has no open pages — open one with browser_tabs action=new')
  await checkOwnership(active.tabId, sessionID)
  return active
}

async function sessionForTarget(target: RemoteTarget): Promise<string> {
  return ensureSession(target.targetId)
}

/* ------------------------------------------------------------- page agent */

let agentSource = ''
function getAgentSource(): string {
  if (!agentSource) agentSource = pageAgentMain.toString()
  return agentSource
}

interface AgentPayload {
  ok: boolean
  value?: any
  error?: string
  dialogs?: any[]
}

function dialogsNote(tabId: number, dialogs: any[] | undefined): string {
  if (!Array.isArray(dialogs) || dialogs.length === 0) return ''
  for (const entry of dialogs) {
    try {
      pushDialog(tabId, entry)
    } catch {
      /* ignore malformed dialog */
    }
  }
  return `\n[dialogs]\n${dialogs.map((entry) => `- ${formatDialogEntry(entry)}`).join('\n')}`
}

async function evaluateRaw(sessionId: string, expression: string, awaitPromise: boolean, replMode = false): Promise<any> {
  return sendCdp<any>(
    'Runtime.evaluate',
    { expression, awaitPromise, returnByValue: true, userGesture: true, ...(replMode ? { replMode: true } : {}) },
    sessionId,
  )
}

async function installAgent(sessionId: string): Promise<void> {
  const response = await evaluateRaw(sessionId, `(${getAgentSource()})()`, false)
  if (response?.exceptionDetails) {
    throw new Error(`could not install the page runtime: ${response.exceptionDetails.exception?.description ?? response.exceptionDetails.text ?? 'unknown error'}`)
  }
}

async function callAgent(tabId: number, method: string, args: Record<string, unknown> = {}): Promise<{ value: any; note: string }> {
  const targetId = remote.targetByTab.get(tabId)
  const target = targetId ? remote.targets.get(targetId) : undefined
  if (!target) throw new Error(`tab ${tabId} does not exist in the remote browser`)
  const sessionId = await sessionForTarget(target)
  const expression = `(async () => { if (!window.__ocbAgent) return null; return await window.__ocbAgent.call(${JSON.stringify(method)}, ${JSON.stringify(args ?? {})}) })()`
  let response = await evaluateRaw(sessionId, expression, true)
  if (response?.exceptionDetails) {
    throw new Error(String(response.exceptionDetails.exception?.description ?? response.exceptionDetails.text ?? 'page evaluation failed'))
  }
  let payload = response?.result?.value as AgentPayload | null | undefined
  if (payload == null) {
    await installAgent(sessionId)
    response = await evaluateRaw(sessionId, expression, true)
    if (response?.exceptionDetails) {
      throw new Error(String(response.exceptionDetails.exception?.description ?? response.exceptionDetails.text ?? 'page evaluation failed'))
    }
    payload = response?.result?.value as AgentPayload | null | undefined
  }
  if (!payload || typeof payload !== 'object') {
    throw new Error(`the remote page returned no result for ${method} — reload the page or try again`)
  }
  const note = dialogsNote(tabId, payload.dialogs)
  if (!payload.ok) throw new Error(`${String(payload.error ?? 'page action failed')}${note}`)
  return { value: payload.value, note }
}

async function evaluateRemote(sessionId: string, code: string, maxChars: number): Promise<EvalResult> {
  const raw = async (expression: string, replMode: boolean) => evaluateRaw(sessionId, expression, true, replMode)
  return evaluateSmart(raw, code, maxChars)
}

function remoteBytesToBase64(bytes: Uint8Array): string {
  let binary = ''
  const chunk = 0x8000
  for (let index = 0; index < bytes.length; index += chunk) {
    binary += String.fromCharCode(...bytes.subarray(index, index + chunk))
  }
  return btoa(binary)
}

/**
 * Page.captureScreenshot with captureBeyondViewport is reliable on Windows even
 * for occluded/unfocused windows; viewport captures are cropped in the service
 * worker, mirroring the local debugger screenshot path.
 */
async function captureRemoteScreenshot(sessionId: string, fullPage: boolean): Promise<string> {
  await sendCdp('Page.bringToFront', {}, sessionId).catch(() => {})
  let metrics: any = null
  if (!fullPage) {
    try {
      metrics = await sendCdp('Page.getLayoutMetrics', {}, sessionId)
    } catch {
      metrics = null
    }
  }
  const shot = await sendCdp<{ data?: string }>(
    'Page.captureScreenshot',
    { format: 'png', fromSurface: true, captureBeyondViewport: true },
    sessionId,
  )
  if (!shot?.data) throw new Error('Page.captureScreenshot returned no data')
  if (fullPage || !metrics) return shot.data
  try {
    const viewport = metrics.cssVisualViewport ?? metrics.cssLayoutViewport
    const content = metrics.cssContentSize ?? metrics.contentSize
    const blob = await (await fetch(`data:image/png;base64,${shot.data}`)).blob()
    const bitmap = await createImageBitmap(blob)
    const scaleX = content?.width ? bitmap.width / content.width : 1
    const scaleY = content?.height ? bitmap.height / content.height : 1
    const sx = Math.max(0, Math.round((viewport?.pageX ?? 0) * scaleX))
    const sy = Math.max(0, Math.round((viewport?.pageY ?? 0) * scaleY))
    const sw = Math.max(1, Math.min(bitmap.width - sx, Math.round((viewport?.clientWidth ?? bitmap.width) * scaleX)))
    const sh = Math.max(1, Math.min(bitmap.height - sy, Math.round((viewport?.clientHeight ?? bitmap.height) * scaleY)))
    const canvas = new OffscreenCanvas(sw, sh)
    const context = canvas.getContext('2d')
    if (!context) return shot.data
    context.drawImage(bitmap, sx, sy, sw, sh, 0, 0, sw, sh)
    const out = await canvas.convertToBlob({ type: 'image/png' })
    return remoteBytesToBase64(new Uint8Array(await out.arrayBuffer()))
  } catch {
    return shot.data
  }
}

async function waitForReady(sessionId: string, timeoutMs = 15000): Promise<boolean> {
  const started = Date.now()
  while (Date.now() - started < timeoutMs) {
    try {
      const response = await sendCdp<any>('Runtime.evaluate', { expression: 'document.readyState', returnByValue: true }, sessionId)
      if (response?.result?.value === 'complete') return true
    } catch {
      /* context switching during navigation */
    }
    await sleep(200)
  }
  return false
}

async function refreshTargetInfo(target: RemoteTarget): Promise<{ title: string; url: string }> {
  try {
    const info = await callAgent(target.tabId, 'page_info')
    if (info.value && typeof info.value === 'object') {
      if (typeof info.value.url === 'string') target.url = info.value.url
      if (typeof info.value.title === 'string') target.title = info.value.title
    }
  } catch {
    /* keep the last known values */
  }
  return { title: target.title, url: target.url }
}

/* -------------------------------------------------------------- helpers */

function formatRemoteTabs(owners: Map<number, string>, sessionID?: string): string {
  const tabs = sortedTargets()
  if (tabs.length === 0) return '(no tabs)'
  return tabs
    .map((target) => {
      const tags: string[] = []
      if (remote.activeTabId === target.tabId) tags.push('active')
      const owner = owners.get(target.tabId)
      if (owner) tags.push(owner === sessionID ? 'opened by this session' : 'in use by another session')
      return `- tab ${target.tabId}${tags.length ? ` (${tags.join(', ')})` : ''}: ${target.title} — ${target.url}`
    })
    .join('\n')
}

function debuggerDialogNoteRemote(tabId: number, sinceTs: number): string {
  const entries = readDialogs(tabId, sinceTs, 10).filter((entry) => entry.via === 'debugger')
  return entries.length > 0 ? `\n[dialogs]\n${entries.map((entry) => `- ${formatDialogEntry(entry)}`).join('\n')}` : ''
}

async function runRemoteWithDialogs<T>(
  target: RemoteTarget,
  params: Record<string, any>,
  run: () => Promise<T>,
): Promise<{ result: T; note: string }> {
  const started = Date.now()
  setActiveDialogPolicy(
    target.tabId,
    params.dialog_policy === 'accept' ? 'accept' : 'dismiss',
    typeof params.dialog_text === 'string' ? params.dialog_text : undefined,
  )
  await callAgent(target.tabId, 'dialog_policy', {
    dialog_policy: params.dialog_policy,
    dialog_text: params.dialog_text,
  }).catch(() => {})
  let result: T | undefined
  let failed = false
  let thrown: unknown
  try {
    result = await run()
  } catch (error) {
    failed = true
    thrown = error
  }
  let note = ''
  const innerNote = result && typeof (result as any).note === 'string' ? (result as any).note : ''
  note += innerNote
  try {
    const end = await callAgent(target.tabId, 'dialog_end', {})
    note += end.note
  } catch {
    /* page may have navigated */
  }
  clearActiveDialogPolicy(target.tabId)
  note += debuggerDialogNoteRemote(target.tabId, started)
  if (failed) throw thrown
  return { result: result as T, note }
}

function cdpKeyInfo(key: string): { code: string; vk: number; text?: string } {
  const named: Record<string, { code: string; vk: number; text?: string }> = {
    Enter: { code: 'Enter', vk: 13, text: '\r' },
    Tab: { code: 'Tab', vk: 9 },
    Escape: { code: 'Escape', vk: 27 },
    Backspace: { code: 'Backspace', vk: 8 },
    Delete: { code: 'Delete', vk: 46 },
    ArrowUp: { code: 'ArrowUp', vk: 38 },
    ArrowDown: { code: 'ArrowDown', vk: 40 },
    ArrowLeft: { code: 'ArrowLeft', vk: 37 },
    ArrowRight: { code: 'ArrowRight', vk: 39 },
    Home: { code: 'Home', vk: 36 },
    End: { code: 'End', vk: 35 },
    PageUp: { code: 'PageUp', vk: 33 },
    PageDown: { code: 'PageDown', vk: 34 },
    ' ': { code: 'Space', vk: 32, text: ' ' },
    Control: { code: 'ControlLeft', vk: 17 },
    Shift: { code: 'ShiftLeft', vk: 16 },
    Alt: { code: 'AltLeft', vk: 18 },
    Meta: { code: 'MetaLeft', vk: 91 },
  }
  const found = named[key]
  if (found) return found
  if (key.length !== 1) throw new Error(`unsupported key: ${key}`)
  const upper = key.toUpperCase()
  const code = /[A-Z]/.test(upper) ? `Key${upper}` : /[0-9]/.test(upper) ? `Digit${upper}` : key
  return { code, vk: key.charCodeAt(0), text: key }
}

const REMOTE_MODIFIER_KEYS: Record<string, { key: string; code: string; vk: number; bit: number }> = {
  Control: { key: 'Control', code: 'ControlLeft', vk: 17, bit: 2 },
  Alt: { key: 'Alt', code: 'AltLeft', vk: 18, bit: 1 },
  Shift: { key: 'Shift', code: 'ShiftLeft', vk: 16, bit: 8 },
  Meta: { key: 'Meta', code: 'MetaLeft', vk: 91, bit: 4 },
}

const NAMED_CDP_KEYS = new Set([
  'Control', 'Shift', 'Alt', 'Meta', 'Enter', 'Tab', 'Escape', 'Backspace', 'Delete', 'ArrowUp', 'ArrowDown',
  'ArrowLeft', 'ArrowRight', 'Home', 'End', 'PageUp', 'PageDown', ' ',
])

async function remotePressKey(sessionId: string, key: string, modifiers: number, modifierNames: string[] = []): Promise<void> {
  await sendCdp('Page.bringToFront', {}, sessionId).catch(() => {})
  await sendCdp('Emulation.setFocusEmulationEnabled', { enabled: true }, sessionId).catch(() => {})
  const info = cdpKeyInfo(key)
  const ordered = modifierNames.filter((name) => REMOTE_MODIFIER_KEYS[name])
  const isNamed = NAMED_CDP_KEYS.has(key)
  if (ordered.length > 0) {
    let running = 0
    for (const name of ordered) {
      const mod = REMOTE_MODIFIER_KEYS[name] as { key: string; code: string; vk: number; bit: number }
      running |= mod.bit
      await sendCdp(
        'Input.dispatchKeyEvent',
        { type: 'rawKeyDown', key: mod.key, code: mod.code, windowsVirtualKeyCode: mod.vk, nativeVirtualKeyCode: mod.vk, modifiers: running },
        sessionId,
      )
    }
    const mask = running || modifiers
    const shortcut = (mask & (1 | 2 | 4)) !== 0 && !isNamed
    const eventKey = shortcut && key.length === 1 && !(mask & 8) && key !== key.toLowerCase() ? key.toLowerCase() : key
    const base = { key: eventKey, code: info.code, windowsVirtualKeyCode: info.vk, nativeVirtualKeyCode: info.vk, modifiers: mask }
    await sendCdp(
      'Input.dispatchKeyEvent',
      { type: 'keyDown', ...base, ...(info.text && !shortcut ? { text: info.text, unmodifiedText: info.text } : {}) },
      sessionId,
    )
    await sendCdp('Input.dispatchKeyEvent', { type: 'keyUp', ...base }, sessionId)
    let remaining = mask
    for (const name of [...ordered].reverse()) {
      const mod = REMOTE_MODIFIER_KEYS[name] as { key: string; code: string; vk: number; bit: number }
      remaining &= ~mod.bit
      await sendCdp(
        'Input.dispatchKeyEvent',
        { type: 'keyUp', key: mod.key, code: mod.code, windowsVirtualKeyCode: mod.vk, nativeVirtualKeyCode: mod.vk, modifiers: remaining },
        sessionId,
      )
    }
    return
  }
  const base = { key, code: info.code, windowsVirtualKeyCode: info.vk, nativeVirtualKeyCode: info.vk, modifiers }
  await sendCdp('Input.dispatchKeyEvent', { type: 'rawKeyDown', ...base }, sessionId)
  const shortcut = (modifiers & (1 | 2 | 4)) !== 0 && !isNamed
  if (info.text && !shortcut) {
    await sendCdp('Input.dispatchKeyEvent', { type: 'char', ...base, text: info.text, unmodifiedText: info.text }, sessionId)
  }
  await sendCdp('Input.dispatchKeyEvent', { type: 'keyUp', ...base }, sessionId)
}

async function remoteClickPoint(sessionId: string, x: number, y: number, modifiers: number): Promise<void> {
  await sendCdp('Page.bringToFront', {}, sessionId).catch(() => {})
  await sendCdp('Emulation.setFocusEmulationEnabled', { enabled: true }, sessionId).catch(() => {})
  const base = { x: Math.round(x), y: Math.round(y), button: 'left', clickCount: 1, modifiers }
  await sendCdp('Input.dispatchMouseEvent', { type: 'mouseMoved', ...base }, sessionId)
  await sendCdp('Input.dispatchMouseEvent', { type: 'mousePressed', ...base, buttons: 1 }, sessionId)
  await sendCdp('Input.dispatchMouseEvent', { type: 'mouseReleased', ...base, buttons: 0 }, sessionId)
}

function isScriptUrl(value: string): boolean {
  return /^\s*(?:javascript|data|vbscript):/i.test(value)
}

function readOnlyBlocked(action: string): never {
  throw new Error(
    `Read-only workflow: ${action} is blocked. Report what you would do instead, ` +
      'or ask the user to enable "Allow submissions and messages" for this workflow.',
  )
}

function cookieMatchesUrl(cookie: any, url: string): boolean {
  try {
    const parsed = new URL(url)
    const host = parsed.hostname.toLowerCase()
    const domain = String(cookie.domain ?? '').replace(/^\./, '').toLowerCase()
    const domainOk = String(cookie.domain ?? '').startsWith('.') ? host === domain || host.endsWith(`.${domain}`) : host === domain
    const path = String(cookie.path ?? '/')
    const pathOk = parsed.pathname === path || parsed.pathname.startsWith(path.endsWith('/') ? path : `${path}/`)
    const schemeOk = !cookie.secure || parsed.protocol === 'https:'
    return domainOk && pathOk && schemeOk
  } catch {
    return false
  }
}

function formatRemoteCookie(cookie: any, includeValues: boolean): string {
  const value = String(cookie.value ?? '')
  const shown = includeValues ? `${value.slice(0, 160)}${value.length > 160 ? '…' : ''}` : `[hidden, ${value.length} chars]`
  const bits = [`${cookie.name}=${shown}`, `${cookie.domain}${cookie.path || '/'}`]
  const expires = typeof cookie.expires === 'number' && cookie.expires > 0 ? new Date(cookie.expires * 1000).toISOString() : 'session'
  bits.push(expires === 'session' ? 'session' : `expires ${expires}`)
  if (cookie.httpOnly) bits.push('HttpOnly')
  if (cookie.secure) bits.push('Secure')
  const sameSite = String(cookie.sameSite ?? '')
  if (sameSite && sameSite !== 'unspecified' && sameSite !== 'None') {
    bits.push(`SameSite=${sameSite.charAt(0).toUpperCase()}${sameSite.slice(1).toLowerCase()}`)
  }
  return `- ${bits.join('; ')}`
}

function composeRemoteSnapshot(
  title: string,
  url: string,
  tabId: number,
  pageText: string,
  truncated: boolean,
  includeConsole: boolean,
  rolesMode: boolean,
  dialogSection: string,
): string {
  const sections: string[] = [`# ${title || '(untitled)'}`, `URL: ${url}`, `Tab id: ${tabId}`]
  if (includeConsole) {
    const entries = readConsole(tabId, CONSOLE_TAIL)
    if (entries.length > 0) {
      sections.push('', `[console — last ${entries.length} of ${readConsole(tabId, 0).length} entries]`)
      sections.push(formatConsole(entries, 12000))
    } else {
      sections.push('', '[console is empty]')
    }
  }
  sections.push('', rolesMode ? '[page snapshot — roles mode]' : '[page snapshot]')
  sections.push(pageText || '(empty page)')
  if (truncated) sections.push('\n(snapshot truncated — page is very large)')
  return sections.join('\n') + dialogSection
}

/* ------------------------------------------------------------- requests */

export async function handleRemoteRequest(
  cdpUrl: string,
  method: string,
  params: Record<string, any> = {},
  context: RemoteContext = {},
): Promise<unknown> {
  await ensureConnected(cdpUrl)
  const tabIdParam: number | undefined = typeof params.tab_id === 'number' ? params.tab_id : undefined
  const sessionID = context.sessionID
  const readOnly = context.readOnly === true

  switch (method) {
    case 'ping':
      return 'pong'

    case 'tabs.list':
      return formatRemoteTabs(await tabOwners(), sessionID)

    case 'tabs.new': {
      const url = typeof params.url === 'string' && params.url ? params.url : 'about:blank'
      if (readOnly && isScriptUrl(url)) readOnlyBlocked('opening a script URL in a new tab')
      const created = await sendCdp<{ targetId: string }>('Target.createTarget', { url })
      const targetId = created.targetId
      if (!remote.targets.has(targetId)) upsertTarget({ type: 'page', targetId, url, title: '' })
      const target = remote.targets.get(targetId)
      if (!target) throw new Error('the remote browser did not report the new tab')
      await claimTab(sessionID, target.tabId)
      if (params.active !== false) {
        remote.activeTabId = target.tabId
        await sendCdp('Target.activateTarget', { targetId }).catch(() => {})
      }
      const sessionId = await ensureSession(targetId)
      await waitForReady(sessionId)
      await refreshTargetInfo(target)
      return (
        `opened tab ${target.tabId}: ${target.title} — ${target.url}` +
        (sessionID ? ' (opened by this session)' : '')
      )
    }

    case 'tabs.close': {
      const target = await resolveRemoteTab(tabIdParam, sessionID)
      await sendCdp('Target.closeTarget', { targetId: target.targetId })
      removeTarget(target.targetId)
      await forgetOwnedTab(target.tabId)
      return `closed tab ${target.tabId}`
    }

    case 'tabs.activate': {
      const target = await resolveRemoteTab(tabIdParam, sessionID)
      remote.activeTabId = target.tabId
      await sendCdp('Target.activateTarget', { targetId: target.targetId }).catch(() => {})
      return `activated tab ${target.tabId}: ${target.title}`
    }

    case 'tabs.release': {
      if (!sessionID) throw new Error('tab ownership applies to agent sessions only')
      if (tabIdParam != null) {
        const owner = await ownerOfTab(tabIdParam)
        if (owner == null) throw new Error(`tab ${tabIdParam} is not owned by this session`)
        if (owner !== sessionID) throw new Error(`tab ${tabIdParam} was opened by another opencode session`)
        await releaseTab(sessionID, tabIdParam)
        return `released tab ${tabIdParam} — the user and other sessions can use it now (the tab stays open)`
      }
      const released = await releaseSessionTabs(sessionID)
      if (released.length === 0) return 'this session has no tabs to release'
      return `released ${released.length} tab(s), still open: ${released.join(', ')}`
    }

    case 'agent.reveal':
      throw new Error('agent.reveal is unavailable with a remote browser — its tabs are not in your local Chrome window')

    case 'snapshot': {
      const target = await resolveRemoteTab(tabIdParam, sessionID)
      const requested = params.mode === 'roles' ? 'roles' : params.mode === 'diff' ? 'diff' : 'full'
      const contentMode = requested === 'roles' ? 'roles' : 'full'
      const outcome = await callAgent(target.tabId, 'snapshot', { mode: contentMode })
      const page = outcome.value as { text: string; truncated: boolean; lineCount: number; refCount: number; title: string; url: string }
      target.title = page.title ?? target.title
      target.url = page.url ?? target.url
      const pageBody = String(page.text ?? '')
      const dialogEntries = readDialogs(target.tabId, undefined, 5)
      const dialogSection = dialogEntries.length > 0 ? `\n\n[dialogs — last ${dialogEntries.length}]\n${dialogEntries.map((entry) => `- ${formatDialogEntry(entry)}`).join('\n')}` : ''
      const now = Date.now()
      if (requested === 'diff') {
        const previous = remote.snapshotBaselines.get(target.tabId)
        const header = [`# ${target.title || '(untitled)'}`, `URL: ${target.url}`, `Tab id: ${target.tabId}`].join('\n')
        if (!previous || previous.url !== target.url || !previous.texts[previous.lastMode]) {
          remote.snapshotBaselines.set(target.tabId, { url: target.url, ts: now, texts: { full: pageBody }, lastMode: 'full' })
          const why = previous && previous.url !== target.url ? 'the page navigated' : 'this is the first snapshot for this tab'
          return `${header}\n\n[diff unavailable — ${why}; showing the full snapshot instead]\n\n[page snapshot]\n${pageBody || '(empty page)'}${dialogSection}`
        }
        const baseMode = previous.lastMode
        const summary = formatSnapshotDiff(previous.texts[baseMode] ?? '', pageBody)
        let consoleNote = ''
        if (params.include_console !== false) {
          const fresh = readConsole(target.tabId, 100).filter((entry) => entry.ts > previous.ts)
          if (fresh.length > 0) {
            consoleNote = `\n\n[new console — ${fresh.length} entr${fresh.length === 1 ? 'y' : 'ies'}]\n${formatConsole(fresh.slice(-10), 4000)}`
          }
        }
        previous.texts[baseMode] = pageBody
        previous.ts = now
        return `${header}\n\n${summary.text}${consoleNote}${dialogSection}`
      }
      const body = composeRemoteSnapshot(
        target.title,
        target.url,
        target.tabId,
        pageBody,
        page.truncated === true,
        params.include_console !== false,
        contentMode === 'roles',
        dialogSection,
      )
      const existing = remote.snapshotBaselines.get(target.tabId)
      if (existing && existing.url === target.url) {
        existing.texts[contentMode] = pageBody
        existing.lastMode = contentMode
        existing.ts = now
      } else {
        remote.snapshotBaselines.set(target.tabId, { url: target.url, ts: now, texts: { [contentMode]: pageBody }, lastMode: contentMode })
      }
      return body
    }

    case 'find': {
      if (!params.query && !params.role) throw new Error('browser_find needs query, role, or both')
      const target = await resolveRemoteTab(tabIdParam, sessionID)
      const outcome = await callAgent(target.tabId, 'find', {
        query: params.query,
        role: params.role,
        limit: params.limit,
      })
      return String(outcome.value) + outcome.note
    }

    case 'navigate': {
      const target = await resolveRemoteTab(tabIdParam, sessionID)
      let url = String(params.url ?? '').trim()
      if (!url) throw new Error('url is required')
      if (readOnly && !['back', 'forward', 'reload'].includes(url) && isScriptUrl(url)) {
        readOnlyBlocked('navigating to a script URL')
      }
      const sessionId = await sessionForTarget(target)
      if (url === 'back' || url === 'forward') {
        const history = await sendCdp<{ currentIndex: number; entries: Array<{ id: number }> }>('Page.getNavigationHistory', {}, sessionId)
        const next = history.entries[history.currentIndex + (url === 'back' ? -1 : 1)]
        if (!next) throw new Error(`no ${url} history entry in the remote tab`)
        await sendCdp('Page.navigateToHistoryEntry', { entryId: next.id }, sessionId)
      } else if (url === 'reload') {
        await sendCdp('Page.reload', {}, sessionId)
      } else {
        if (!/^[a-z][a-z0-9+.-]*:/i.test(url)) url = `https://${url}`
        const result = await sendCdp<{ errorText?: string }>('Page.navigate', { url }, sessionId)
        if (result?.errorText) throw new Error(`navigation failed: ${result.errorText}`)
        target.url = url
      }
      const ready = await waitForReady(sessionId)
      await refreshTargetInfo(target)
      return `navigated to ${target.title} — ${target.url}${ready ? '' : ' (load still in progress)'}`
    }

    case 'click': {
      const target = await resolveRemoteTab(tabIdParam, sessionID)
      const mods = parseModifierList(params.modifiers)
      const byPoint = typeof params.x === 'number' && typeof params.y === 'number'
      if ((byPoint || mods.names.length > 0) && readOnly) {
        readOnlyBlocked(
          mods.names.length > 0 ? 'modified clicks, because the target cannot be inspected' : 'coordinate clicks, because the target cannot be inspected',
        )
      }
      if (byPoint || mods.names.length > 0) {
        const sessionId = await sessionForTarget(target)
        let x = typeof params.x === 'number' ? params.x : 0
        let y = typeof params.y === 'number' ? params.y : 0
        let description = ''
        if (!byPoint) {
          const center = await callAgent(target.tabId, 'center', params)
          x = Number(center.value?.x ?? 0)
          y = Number(center.value?.y ?? 0)
          description = String(center.value?.description ?? '')
        }
        const { note } = await runRemoteWithDialogs(target, params, () => remoteClickPoint(sessionId, x, y, mods.mask))
        return `clicked${description ? ` ${description}` : ''} with a real mouse event at viewport (${Math.round(x)}, ${Math.round(y)})${mods.label ? ` (${mods.label})` : ''} — works inside iframes${note}`
      }
      const { result: outcome, note } = await runRemoteWithDialogs(target, params, () =>
        callAgent(target.tabId, 'click', { ...params, read_only: readOnly }),
      )
      return String(outcome.value) + note
    }

    case 'hover': {
      const target = await resolveRemoteTab(tabIdParam, sessionID)
      const real = params.real === true
      const byPoint = typeof params.x === 'number' && typeof params.y === 'number'
      if (!real && !byPoint) {
        const { result: outcome, note } = await runRemoteWithDialogs(target, params, () => callAgent(target.tabId, 'hover', params))
        return String(outcome.value) + note
      }
      const sessionId = await sessionForTarget(target)
      let x = typeof params.x === 'number' ? params.x : 0
      let y = typeof params.y === 'number' ? params.y : 0
      let description = ''
      if (!byPoint) {
        const center = await callAgent(target.tabId, 'center', params)
        x = Number(center.value?.x ?? 0)
        y = Number(center.value?.y ?? 0)
        description = String(center.value?.description ?? '')
      }
      const { note } = await runRemoteWithDialogs(target, params, () =>
        sendCdp('Input.dispatchMouseEvent', { type: 'mouseMoved', x: Math.round(x), y: Math.round(y), button: 'none', buttons: 0, modifiers: 0 }, sessionId),
      )
      return `hovered${description ? ` ${description}` : ''} at viewport (${Math.round(x)}, ${Math.round(y)})${note}`
    }

    case 'type': {
      const target = await resolveRemoteTab(tabIdParam, sessionID)
      if (readOnly && params.submit) readOnlyBlocked('submitting a form')
      const byPoint = typeof params.x === 'number' && typeof params.y === 'number'
      if (!byPoint) {
        const { result: outcome, note } = await runRemoteWithDialogs(target, params, () =>
          callAgent(target.tabId, 'type', { ...params, read_only: readOnly }),
        )
        return String(outcome.value) + note
      }
      const sessionId = await sessionForTarget(target)
      const text = String(params.text ?? '')
      const clear = params.clear !== false
      const { note } = await runRemoteWithDialogs(target, params, async () => {
        await remoteClickPoint(sessionId, params.x, params.y, 0)
        await sleep(50)
        if (clear) {
          const base = { key: 'a', code: 'KeyA', windowsVirtualKeyCode: 65, nativeVirtualKeyCode: 65, modifiers: 2 }
          await sendCdp('Input.dispatchKeyEvent', { type: 'rawKeyDown', ...base, commands: ['selectAll'] }, sessionId)
          await sendCdp('Input.dispatchKeyEvent', { type: 'keyUp', ...base }, sessionId)
        }
        await sendCdp('Input.insertText', { text }, sessionId)
        if (params.submit) {
          await sleep(50)
          await remotePressKey(sessionId, 'Enter', 0)
        }
      })
      return (
        `clicked at viewport (${Math.round(params.x)}, ${Math.round(params.y)}) and ` +
        `${clear ? 'replaced the field content with' : 'typed'} ${JSON.stringify(text.slice(0, 80))}` +
        `${params.submit ? ' then pressed Enter' : ''} — works inside iframes${note}`
      )
    }

    case 'press': {
      const target = await resolveRemoteTab(tabIdParam, sessionID)
      const rawKey = String(params.key ?? 'Enter')
      const combo = parseKeyCombo(rawKey, params.modifiers)
      if (readOnly && (combo.key === 'Enter' || combo.key === ' ')) {
        readOnlyBlocked(`pressing ${JSON.stringify(combo.key)}, because it can submit or activate a control`)
      }
      const byPoint = typeof params.x === 'number' && typeof params.y === 'number'
      const useCdp = params.real === true || combo.mask !== 0 || byPoint
      if (!useCdp) {
        const { result: outcome, note } = await runRemoteWithDialogs(target, params, () => callAgent(target.tabId, 'press', params))
        return String(outcome.value) + note
      }
      const sessionId = await sessionForTarget(target)
      let focusMessage = ''
      if (!byPoint && (params.ref || params.selector || params.text)) {
        const focused = await callAgent(target.tabId, 'focus', params)
        focusMessage = ` on ${String(focused.value)}`
      }
      const { note } = await runRemoteWithDialogs(target, params, async () => {
        if (byPoint) {
          await remoteClickPoint(sessionId, params.x, params.y, 0)
          await sleep(50)
        }
        await remotePressKey(sessionId, combo.key, combo.mask, combo.modifiers)
      })
      if (byPoint) {
        return `pressed "${combo.label}" after clicking at viewport (${Math.round(params.x)}, ${Math.round(params.y)}) — works inside iframes${note}`
      }
      return `pressed "${combo.label}"${focusMessage}${note}`
    }

    case 'scroll': {
      const target = await resolveRemoteTab(tabIdParam, sessionID)
      const outcome = await callAgent(target.tabId, 'scroll', params)
      return String(outcome.value) + outcome.note
    }

    case 'select': {
      const target = await resolveRemoteTab(tabIdParam, sessionID)
      const { result: outcome, note } = await runRemoteWithDialogs(target, params, () => callAgent(target.tabId, 'select', params))
      return String(outcome.value) + note
    }

    case 'wait_for': {
      const target = await resolveRemoteTab(tabIdParam, sessionID)
      const outcome = await callAgent(target.tabId, 'wait_for', params)
      return String(outcome.value) + outcome.note
    }

    case 'drag': {
      if (readOnly) readOnlyBlocked('drag-and-drop')
      const target = await resolveRemoteTab(tabIdParam, sessionID)
      const pointFor = async (prefix: 'from' | 'to'): Promise<{ x: number; y: number; description: string }> => {
        const px = params[`${prefix}_x`]
        const py = params[`${prefix}_y`]
        if (typeof px === 'number' && typeof py === 'number') {
          return { x: px, y: py, description: `viewport (${Math.round(px)}, ${Math.round(py)})` }
        }
        const targetDesc = {
          ref: params[`${prefix}_ref`],
          selector: params[`${prefix}_selector`],
          text: params[`${prefix}_text`],
        }
        if (!targetDesc.ref && !targetDesc.selector && !targetDesc.text) {
          throw new Error('provide a drag source with from_ref, from_selector, from_text or from_x/from_y')
        }
        const center = await callAgent(target.tabId, 'center', targetDesc)
        return { x: Number(center.value?.x ?? 0), y: Number(center.value?.y ?? 0), description: String(center.value?.description ?? '') }
      }
      const from = await pointFor('from')
      const to = await pointFor('to')
      const steps = Math.min(Math.max(Math.round(params.steps ?? 10), 2), 40)
      const sessionId = await sessionForTarget(target)
      const { note } = await runRemoteWithDialogs(target, params, async () => {
        const send = (type: string, x: number, y: number, extra: Record<string, unknown> = {}) =>
          sendCdp('Input.dispatchMouseEvent', { type, x: Math.round(x), y: Math.round(y), button: 'left', ...extra }, sessionId)
        await send('mouseMoved', from.x, from.y, { button: 'none', buttons: 0 })
        await sleep(20)
        await send('mousePressed', from.x, from.y, { buttons: 1, clickCount: 1 })
        for (let step = 1; step <= steps; step++) {
          const t = step / steps
          await send('mouseMoved', from.x + (to.x - from.x) * t, from.y + (to.y - from.y) * t, { buttons: 1 })
          await sleep(15)
        }
        await send('mouseReleased', to.x, to.y, { buttons: 0, clickCount: 1 })
      })
      return `dragged ${from.description} to ${to.description} at viewport (${Math.round(from.x)}, ${Math.round(from.y)}) → (${Math.round(to.x)}, ${Math.round(to.y)})${note}`
    }

    case 'console.read': {
      const target = await resolveRemoteTab(tabIdParam, sessionID)
      if (params.clear) clearConsole(target.tabId)
      const entries = readConsole(target.tabId, typeof params.limit === 'number' ? params.limit : 100)
      return formatConsole(entries)
    }

    case 'console.clear': {
      const target = await resolveRemoteTab(tabIdParam, sessionID)
      clearConsole(target.tabId)
      return 'console buffer cleared'
    }

    case 'console.exec':
    case 'js': {
      const isConsole = method === 'console.exec'
      if (readOnly) readOnlyBlocked('executing JavaScript')
      const target = await resolveRemoteTab(tabIdParam, sessionID)
      const code = isConsole ? String(params.expression ?? '') : String(params.code ?? '')
      if (!code.trim()) throw new Error(isConsole ? 'expression is required' : 'code is required (or pass helper to run a saved helper)')
      const sessionId = await sessionForTarget(target)
      const { result: evaluation, note } = await runRemoteWithDialogs(target, params, () =>
        evaluateRemote(sessionId, code, isConsole ? 12000 : 20000),
      )
      const prefix = evaluation.isError ? (isConsole ? '[console error] ' : '[js error] ') : ''
      if (isConsole) {
        pushConsole(target.tabId, {
          level: evaluation.isError ? 'error' : 'log',
          text: `> ${code}\n${evaluation.text}`.slice(0, 4000),
          ts: Date.now(),
          source: 'console',
        })
      }
      return prefix + evaluation.text + note
    }

    case 'network.list': {
      const target = await resolveRemoteTab(tabIdParam, sessionID)
      const filter = {
        limit: typeof params.limit === 'number' ? params.limit : 20,
        url_contains: typeof params.filter === 'string' ? params.filter : undefined,
        only_errors: params.only_errors === true,
      }
      const { entries, total } = readNetwork(target.tabId, filter)
      const recorded = readNetwork(target.tabId, { limit: 100 }).total
      return formatNetworkList(entries, total, recorded)
    }

    case 'network.body': {
      const target = await resolveRemoteTab(tabIdParam, sessionID)
      const id = typeof params.id === 'number' ? params.id : Number(params.id)
      if (!Number.isFinite(id)) throw new Error('id is required (the number from browser_network action=list)')
      return formatNetworkBody(getNetworkEntry(target.tabId, id), id)
    }

    case 'network.clear': {
      const target = await resolveRemoteTab(tabIdParam, sessionID)
      clearNetwork(target.tabId)
      return 'network log cleared'
    }

    case 'storage': {
      const action = String(params.action ?? '')
      const includeValues = params.include_values === true
      const limit = Math.min(Math.max(Math.round(params.limit ?? 100), 1), 500)
      if (action === 'cookies' || action === 'clear_cookies') {
        const target = await resolveRemoteTab(tabIdParam, sessionID)
        let url = typeof params.url === 'string' && params.url.trim() ? params.url.trim() : target.url
        if (!/^https?:\/\//i.test(url)) {
          throw new Error('cookies need an http(s) URL — navigate the tab or pass url explicitly')
        }
        const sessionId = await sessionForTarget(target)
        const { cookies = [] } = await sendCdp<{ cookies: any[] }>('Network.getAllCookies', {}, sessionId)
        const nameFilter = typeof params.name === 'string' && params.name ? params.name : undefined
        const matching = (cookies as any[]).filter((cookie) => cookieMatchesUrl(cookie, url) && (!nameFilter || cookie.name === nameFilter))
        if (action === 'clear_cookies') {
          if (readOnly) readOnlyBlocked('clearing cookies')
          let removed = 0
          for (const cookie of matching) {
            try {
              await sendCdp(
                'Network.deleteCookies',
                {
                  name: cookie.name,
                  domain: cookie.domain,
                  path: cookie.path,
                  ...(cookie.partitionKey ? { partitionKey: cookie.partitionKey } : {}),
                },
                sessionId,
              )
              removed++
            } catch {
              /* cookie already gone */
            }
          }
          return removed > 0
            ? `cleared ${removed} cookie${removed === 1 ? '' : 's'} for ${url}${nameFilter ? ` named ${JSON.stringify(nameFilter)}` : ''}`
            : `no cookies matched for ${url}${nameFilter ? ` named ${JSON.stringify(nameFilter)}` : ''}`
        }
        if (matching.length === 0) return `no cookies for ${url}${nameFilter ? ` named ${JSON.stringify(nameFilter)}` : ''}`
        const shown = matching.slice(0, limit)
        return [
          `cookies for ${url} — ${matching.length}${matching.length > shown.length ? ` (showing ${shown.length})` : ''}${
            includeValues ? '' : ' (values hidden — pass include_values=true to reveal)'
          }:`,
          ...shown.map((cookie) => formatRemoteCookie(cookie, includeValues)),
        ].join('\n')
      }
      const storageActions = ['local_storage', 'session_storage', 'clear_local_storage', 'clear_session_storage']
      if (storageActions.includes(action)) {
        const isSession = action.includes('session')
        const clearing = action.startsWith('clear_')
        if (clearing && readOnly) readOnlyBlocked(`clearing ${isSession ? 'sessionStorage' : 'localStorage'}`)
        const target = await resolveRemoteTab(tabIdParam, sessionID)
        const outcome = await callAgent(target.tabId, clearing ? 'storage_clear' : 'storage_list', {
          storage: isSession ? 'session' : 'local',
          prefix: typeof params.prefix === 'string' ? params.prefix : undefined,
          include_values: includeValues,
          limit,
        })
        return String(outcome.value) + outcome.note
      }
      throw new Error(
        'unknown storage action — use cookies, clear_cookies, local_storage, clear_local_storage, session_storage or clear_session_storage',
      )
    }

    case 'device': {
      const target = await resolveRemoteTab(tabIdParam, sessionID)
      const sessionId = await sessionForTarget(target)
      if (params.action === 'reset') {
        await sendCdp('Emulation.clearDeviceMetricsOverride', {}, sessionId).catch(() => {})
        return `device emulation reset for tab ${target.tabId}`
      }
      if (params.action !== 'set') throw new Error('action must be set or reset')
      const width = Number(params.width)
      const height = Number(params.height)
      if (!Number.isFinite(width) || !Number.isFinite(height) || width < 100 || width > 4000 || height < 50 || height > 4000) {
        throw new Error('width (100–4000) and height (50–4000) are required for action=set')
      }
      const dsf = typeof params.device_scale_factor === 'number' ? params.device_scale_factor : 1
      if (!Number.isFinite(dsf) || dsf < 0.25 || dsf > 4) throw new Error('device_scale_factor must be between 0.25 and 4')
      const mobile = params.mobile === true
      await sendCdp(
        'Emulation.setDeviceMetricsOverride',
        {
          width: Math.round(width),
          height: Math.round(height),
          deviceScaleFactor: dsf,
          mobile,
          screenWidth: Math.round(width),
          screenHeight: Math.round(height),
        },
        sessionId,
      )
      return `emulating a ${Math.round(width)}×${Math.round(height)} viewport${mobile ? ' (mobile)' : ''}${dsf !== 1 ? ` at ${dsf}x scale` : ''} on tab ${target.tabId}`
    }

    case 'pdf': {
      const target = await resolveRemoteTab(tabIdParam, sessionID)
      const sessionId = await sessionForTarget(target)
      const scale = typeof params.scale === 'number' ? params.scale : undefined
      if (scale != null && (!Number.isFinite(scale) || scale < 0.1 || scale > 2)) throw new Error('scale must be between 0.1 and 2')
      const paperWidth = typeof params.paper_width === 'number' ? params.paper_width : undefined
      const paperHeight = typeof params.paper_height === 'number' ? params.paper_height : undefined
      for (const [label, value] of [['paper_width', paperWidth], ['paper_height', paperHeight]] as const) {
        if (value != null && (!Number.isFinite(value) || value < 1 || value > 30)) throw new Error(`${label} must be between 1 and 30 inches`)
      }
      const printed = await sendCdp<{ data: string }>(
        'Page.printToPDF',
        {
          printBackground: params.print_background !== false,
          landscape: params.landscape === true,
          ...(scale != null ? { scale } : {}),
          ...(paperWidth != null ? { paperWidth } : {}),
          ...(paperHeight != null ? { paperHeight } : {}),
        },
        sessionId,
      )
      if (!printed?.data) throw new Error('Page.printToPDF returned no data')
      return { base64: printed.data, mime: 'application/pdf', tab: targetTabInfo(target) }
    }

    case 'screenshot': {
      const target = await resolveRemoteTab(tabIdParam, sessionID)
      const sessionId = await sessionForTarget(target)
      const fullPage = params.full_page === true && params.context_only !== true
      const annotate = params.annotate === true && params.context_only !== true
      let annotation: { count: number; labels: string[] } | null = null
      let annotationError = ''
      if (annotate) {
        try {
          const outcome = await callAgent(target.tabId, 'annotate', {})
          annotation = outcome.value as { count: number; labels: string[] }
        } catch (error) {
          annotationError = errorText(error)
        }
      }
      try {
        const data = await captureRemoteScreenshot(sessionId, fullPage)
        const result: Record<string, unknown> = { base64: data, mime: 'image/png', tab: targetTabInfo(target) }
        if (annotation) {
          const labels = annotation.labels.slice(0, 60)
          result.annotation =
            `annotated ${annotation.count} interactive element(s) with their refs: ${labels.join(', ')}` +
            (annotation.labels.length > labels.length ? ` … (+${annotation.labels.length - labels.length} more)` : '')
        }
        if (annotationError) result.annotationError = `annotation unavailable: ${annotationError}`
        return result
      } finally {
        if (annotate) await callAgent(target.tabId, 'clear_annotation', {}).catch(() => {})
      }
    }

    case 'upload': {
      if (readOnly) readOnlyBlocked('attaching local files to a page')
      const target = await resolveRemoteTab(tabIdParam, sessionID)
      const sessionId = await sessionForTarget(target)
      const paths = Array.isArray(params.paths) ? params.paths.map((p: unknown) => String(p)) : []
      if (paths.length === 0) throw new Error('paths is required (absolute file paths on the remote machine)')
      await callAgent(target.tabId, 'hold_file_input', params)
      const held = await sendCdp<any>('Runtime.evaluate', { expression: 'window.__ocbAgentHold', returnByValue: false }, sessionId)
      const objectId = held?.result?.objectId
      if (!objectId) throw new Error('file input was found but the remote browser returned no object handle')
      await sendCdp('DOM.setFileInputFiles', { files: paths, objectId }, sessionId)
      await sendCdp<any>('Runtime.evaluate', { expression: 'delete window.__ocbAgentHold' }, sessionId).catch(() => {})
      return `attached ${paths.length} file(s) to the file input on the remote browser: ${paths.join(', ')}. The page's change event has fired; continue with the next step (e.g. click submit).`
    }

    case 'downloads.list':
      return '(downloads listing is not available with a remote browser)'

    default:
      throw new Error(`unknown method: ${method}`)
  }
}
