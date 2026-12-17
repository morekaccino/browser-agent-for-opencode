/**
 * opencode V2 browser bridge plugin.
 *
 * Runs inside the opencode server process. The first instance binds a
 * WebSocket server on 127.0.0.1 (8767+); the Chrome extension connects to it.
 * Other opencode instances fall back to connecting as "producers" through the
 * same server so their browser_* tools keep working too.
 *
 * Registers custom tools through ctx.tool.transform (V2 plugin API) and
 * forwards session.idle events so the extension can clear the page halo.
 */
import { randomUUID } from "node:crypto"
import {
  appendFileSync,
  chmodSync,
  existsSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs"
import { homedir, tmpdir } from "node:os"
import { join } from "node:path"

const BASE_PORT = 8767
const DEFAULT_TIMEOUT = 120_000
const LOG_MAX_BYTES = 1_000_000

interface PendingEntry {
  resolve: (value: unknown) => void
  reject: (error: Error) => void
  timer: ReturnType<typeof setTimeout>
  cleanup?: () => void
  /** Socket the request was sent over, so a close can fail its requests. */
  socket?: any
}

interface ProxyEntry {
  producer: any
  originalId: string
  timer: ReturnType<typeof setTimeout>
}

const state = {
  server: null as any,
  extension: null as any,
  extensions: new Set<any>(),
  producerSocket: null as any,
  producerConnecting: false,
  producerReconnectTimer: null as ReturnType<typeof setTimeout> | null,
  producers: new Set<any>(),
  pending: new Map<string, PendingEntry>(),
  proxy: new Map<string, ProxyEntry>(),
  boundPort: BASE_PORT,
  token: "",
  requireToken: false,
  /** Optional remote Chrome DevTools endpoint (browser-bridge.json cdpUrl). */
  cdpUrl: "",
  /** Extension IDs allowed to auto-pair without a token. First pair is remembered. */
  allowedExtensionIds: new Set<string>(),
  activeSessions: new Set<string>(),
  /** Registered tools for MCP producer tool calls (filled in setup). */
  tools: null as Map<string, any> | null,
  disposed: false,
}

function configDir(): string {
  return process.env.XDG_CONFIG_HOME
    ? join(process.env.XDG_CONFIG_HOME, "opencode")
    : join(homedir(), ".config", "opencode")
}

function stateDir(): string {
  return process.env.XDG_STATE_HOME
    ? join(process.env.XDG_STATE_HOME, "opencode")
    : join(homedir(), ".local", "state", "opencode")
}

const LOG_PATH = join(stateDir(), "browser-bridge.log")

/** Append to a rotating log so bridge failures survive opencode's own log buffer. */
function bridgeLog(message: string): void {
  const line = `${new Date().toISOString()} ${message}\n`
  try {
    mkdirSync(stateDir(), { recursive: true })
    try {
      if (statSync(LOG_PATH).size >= LOG_MAX_BYTES) {
        rmSync(`${LOG_PATH}.1`, { force: true })
        renameSync(LOG_PATH, `${LOG_PATH}.1`)
      }
    } catch {
      /* first write or rotation failed */
    }
    appendFileSync(LOG_PATH, line)
  } catch {
    /* logging must never break the bridge */
  }
  console.error(message)
}

const CONFIG_PATH = join(configDir(), "browser-bridge.json")

function normalizeCdpUrl(value: unknown): string {
  if (typeof value !== "string") return ""
  const url = value.trim()
  return url.length > 0 && url.length <= 500 ? url : ""
}

function loadConfig(): { token: string; port?: number; requireToken: boolean; cdpUrl: string } {
  try {
    const parsed = JSON.parse(readFileSync(CONFIG_PATH, "utf8"))
    if (typeof parsed?.token === "string" && parsed.token) {
      state.requireToken = parsed.requireToken === true
      state.cdpUrl = normalizeCdpUrl(parsed.cdpUrl ?? parsed.cdp_url)
      state.allowedExtensionIds = new Set(
        Array.isArray(parsed.allowedExtensionIds)
          ? parsed.allowedExtensionIds.filter((id: unknown): id is string => typeof id === "string" && id.length > 0)
          : [],
      )
      return {
        token: parsed.token,
        port: typeof parsed.port === "number" ? parsed.port : undefined,
        requireToken: state.requireToken,
        cdpUrl: state.cdpUrl,
      }
    }
  } catch {
    /* missing or invalid */
  }
  state.requireToken = false
  state.cdpUrl = ""
  state.allowedExtensionIds = new Set()
  const token = randomUUID()
  saveConfig(token, undefined)
  return { token, requireToken: false, cdpUrl: "" }
}

function saveConfig(token: string, port: number | undefined): void {
  try {
    const payload = JSON.stringify(
      {
        token,
        port: port ?? null,
        requireToken: state.requireToken,
        ...(state.cdpUrl ? { cdpUrl: state.cdpUrl } : {}),
        allowedExtensionIds: Array.from(state.allowedExtensionIds),
      },
      null,
      2,
    )
    // The config file is watched. Do not rewrite identical content, or the
    // plugin reloads itself in a loop.
    try {
      if (readFileSync(CONFIG_PATH, "utf8") === payload) return
    } catch {
      /* missing file */
    }
    mkdirSync(configDir(), { recursive: true })
    writeFileSync(CONFIG_PATH, payload, { mode: 0o600 })
    if (process.platform !== "win32") chmodSync(CONFIG_PATH, 0o600)
  } catch {
    /* best effort */
  }
}

/** The extension uses this to auto-configure its opencode server URL/auth. */
function readServiceInfo(): Record<string, unknown> | null {
  try {
    const info = JSON.parse(readFileSync(join(stateDir(), "service.json"), "utf8"))
    if (typeof info?.url !== "string" || info.pid !== process.pid) return null
    const password = typeof info.password === "string" ? info.password : ""
    // Deliberately no project directory: this endpoint is shared by every
    // opencode location, so the owner's project would bleed into other windows.
    return {
      url: info.url,
      username: password ? "opencode" : "",
      password,
      version: typeof info.version === "string" ? info.version : undefined,
    }
  } catch {
    return null
  }
}

function ok(message: string): { content: string } {
  return { content: message }
}

/** Re-read cdpUrl from browser-bridge.json; broadcast to extensions when it changes. */
function refreshRemoteConfig(): void {
  try {
    const parsed = JSON.parse(readFileSync(CONFIG_PATH, "utf8"))
    const next = normalizeCdpUrl(parsed?.cdpUrl ?? parsed?.cdp_url)
    if (next === state.cdpUrl) return
    state.cdpUrl = next
    for (const socket of state.extensions) {
      try {
        socket.send(JSON.stringify({ type: "remote-config", cdpUrl: next }))
      } catch {}
    }
    bridgeLog(`[browser-bridge] remote cdpUrl=${next || "(local Chrome)"}`)
  } catch {
    /* config unavailable */
  }
}

async function bridgeCall(
  method: string,
  params: Record<string, unknown>,
  timeoutMs = DEFAULT_TIMEOUT,
  signal?: AbortSignal,
): Promise<unknown> {
  if (state.extension) {
    return sendOverSocket(state.extension, method, params, timeoutMs, signal)
  }
  if (state.producerSocket) {
    return sendOverSocket(state.producerSocket, method, params, timeoutMs, signal)
  }
  throw new Error(
    "Browser extension is not connected.\n" +
      "1. Open Chrome with the 'opencode browser agent' extension loaded.\n" +
      "2. Make sure the bridge port and token in the extension settings match " +
      CONFIG_PATH +
      ".\n3. Click 'reconnect bridge' in the extension side panel.",
  )
}

function sendOverSocket(
  socket: any,
  method: string,
  params: Record<string, unknown>,
  timeoutMs: number,
  signal?: AbortSignal,
): Promise<unknown> {
  const id = `req_${randomUUID()}`
  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      reject(new Error(`browser request aborted (method: ${method})`))
      return
    }
    const onAbort = () => {
      const entry = state.pending.get(id)
      if (!entry) return
      state.pending.delete(id)
      clearTimeout(entry.timer)
      entry.cleanup?.()
      reject(new Error(`browser request aborted (method: ${method})`))
    }
    const cleanup = () => signal?.removeEventListener("abort", onAbort)
    const timer = setTimeout(() => {
      state.pending.delete(id)
      cleanup()
      reject(new Error(`browser bridge timed out after ${timeoutMs}ms (method: ${method})`))
    }, timeoutMs)
    state.pending.set(id, { resolve, reject, timer, cleanup, socket })
    signal?.addEventListener("abort", onAbort, { once: true })
    try {
      socket.send(JSON.stringify({ type: "request", id, method, params }))
    } catch (error) {
      clearTimeout(timer)
      state.pending.delete(id)
      cleanup()
      reject(error instanceof Error ? error : new Error(String(error)))
    }
  })
}

function settle(id: string, okFlag: boolean, result: unknown, error: string | undefined): void {
  const entry = state.pending.get(id)
  if (entry) {
    state.pending.delete(id)
    clearTimeout(entry.timer)
    entry.cleanup?.()
    if (okFlag) entry.resolve(result)
    else entry.reject(new Error(error || "request failed"))
    return
  }
  const proxied = state.proxy.get(id)
  if (proxied) {
    state.proxy.delete(id)
    clearTimeout(proxied.timer)
    try {
      proxied.producer.send(JSON.stringify({ type: "response", id: proxied.originalId, ok: okFlag, result, error }))
    } catch {
      /* producer gone */
    }
  }
}

/** Fail requests that were waiting on a socket that just closed. */
function rejectPendingForSocket(socket: any, reason: string): void {
  for (const [id, entry] of state.pending) {
    if (entry.socket !== socket) continue
    state.pending.delete(id)
    clearTimeout(entry.timer)
    entry.cleanup?.()
    entry.reject(new Error(reason))
  }
}

/** Answer producer-relayed requests that can no longer be completed. */
function failProxies(reason: string, producer?: any): void {
  for (const [id, entry] of state.proxy) {
    if (producer && entry.producer !== producer) continue
    state.proxy.delete(id)
    clearTimeout(entry.timer)
    try {
      entry.producer.send(JSON.stringify({ type: "response", id: entry.originalId, ok: false, error: reason }))
    } catch {
      /* producer gone */
    }
  }
}

function handleExtensionRequestForwarding(socket: any, raw: string): void {
  let msg: any
  try {
    msg = JSON.parse(raw)
  } catch {
    return
  }
  if (msg?.type !== "request") return
  if (!state.extension) {
    try {
      socket.send(
        JSON.stringify({
          type: "response",
          id: msg.id,
          ok: false,
          error: "Browser extension is not connected (no extension connected to the bridge on this machine).",
        }),
      )
    } catch {}
    return
  }
  const forwardedId = `fwd_${randomUUID()}`
  const timer = setTimeout(() => {
    state.proxy.delete(forwardedId)
    try {
      socket.send(JSON.stringify({ type: "response", id: msg.id, ok: false, error: "timed out" }))
    } catch {}
  }, DEFAULT_TIMEOUT)
  state.proxy.set(forwardedId, { producer: socket, originalId: msg.id, timer })
  try {
    state.extension.send(JSON.stringify({ type: "request", id: forwardedId, method: msg.method, params: msg.params ?? {} }))
  } catch {
    state.proxy.delete(forwardedId)
    clearTimeout(timer)
    socket.send(JSON.stringify({ type: "response", id: msg.id, ok: false, error: "extension write failed" }))
  }
}

/**
 * MCP shims and other producers run tools through the live plugin instance so
 * they get the same helpers (screenshot/PDF files, helper loading, browser_js)
 * as opencode itself. Auth is the producer token, same as tool forwarding.
 */
export async function handleProducerToolCall(
  socket: any,
  msg: any,
  tools: Map<string, any> | null = state.tools,
): Promise<void> {
  const id = typeof msg?.id === "string" ? msg.id : String(msg?.id ?? "")
  const reply = (payload: Record<string, unknown>) => {
    try {
      socket.send(JSON.stringify({ type: "tool-response", id, ...payload }))
    } catch {
      /* producer gone */
    }
  }
  try {
    if (!tools) throw new Error("browser bridge tools are not ready yet — retry in a moment")
    const name = typeof msg?.name === "string" ? msg.name : ""
    const entry = tools.get(name)
    if (!entry) throw new Error(`unknown tool: ${name}`)
    const args = msg?.arguments && typeof msg.arguments === "object" && !Array.isArray(msg.arguments) ? msg.arguments : {}
    const sessionID = typeof msg?.sessionID === "string" && msg.sessionID ? msg.sessionID : undefined
    const result = await entry.execute(args, sessionID ? { sessionID } : {})
    const content = typeof result?.content === "string" ? result.content : JSON.stringify(result ?? null)
    reply({ ok: true, result: { content } })
  } catch (error) {
    reply({ ok: false, error: error instanceof Error ? error.message : String(error) })
  }
}

function startServer(token: string, port: number = BASE_PORT, infoFn?: () => Record<string, unknown> | null): any {
  if (typeof Bun === "undefined") {
    bridgeLog("[browser-bridge] Bun.serve is unavailable — the browser bridge needs the opencode CLI (Bun) runtime")
    return null
  }
  // Exactly one bridge owner exists per machine, always on the configured port.
  // Every other opencode instance/process/project relays through it as a
  // producer, so the extension always has a single socket and every session's
  // tools can reach it.
  try {
    const server = Bun.serve({
      hostname: "127.0.0.1",
      port,
      fetch(req: Request, srv: any) {
        if (srv.upgrade(req, { data: { authed: false, role: null, origin: req.headers.get("origin") } })) {
          return undefined
        }
        return new Response("opencode browser bridge")
      },
      websocket: {
        open(ws: any) {
          ws.data = ws.data || { authed: false, role: null }
        },
        message(ws: any, raw: any) {
          const text = typeof raw === "string" ? raw : raw.toString()
          let msg: any
          try {
            msg = JSON.parse(text)
          } catch {
            return
          }
          if (!ws.data?.authed) {
            if (msg?.type === "hello" && typeof msg.token === "string") {
              const role = msg.role === "producer" ? "producer" : "extension"
              const origin = String(ws.data?.origin || "")
              const originExtensionId = origin.startsWith("chrome-extension://")
                ? origin.slice("chrome-extension://".length).split("/")[0]
                : ""
              const claimedExtensionId =
                typeof msg.extensionId === "string" ? msg.extensionId.trim() : ""
              const extensionId = originExtensionId || claimedExtensionId
              const hasExtensionOrigin = origin.startsWith("chrome-extension://")
              const tokenMatches = !state.token || msg.token === state.token
              const idAllowed =
                !state.allowedExtensionIds.size || state.allowedExtensionIds.has(extensionId)
              // Tokenless auto-pair is limited to a real chrome-extension://
              // origin and, when the list is non-empty, a remembered extension
              // ID. Producers always need the token.
              const autoPair =
                role === "extension" &&
                !state.requireToken &&
                hasExtensionOrigin &&
                !!extensionId &&
                idAllowed
              const valid = tokenMatches || autoPair
              bridgeLog(
                `[browser-bridge] hello role=${role} id=${extensionId || "-"} ` +
                  `token=${tokenMatches ? "ok" : autoPair ? "auto-pair" : "MISMATCH"}`,
              )
              if (!valid) {
                const message =
                  role === "extension" && extensionId && !idAllowed
                    ? "This extension is not paired with the local bridge. Add its ID to allowedExtensionIds in browser-bridge.json, restart opencode, and reconnect."
                    : "invalid bridge token"
                ws.send(JSON.stringify({ type: "error", message }))
                ws.close()
                return
              }
              if (role === "extension" && extensionId && !state.allowedExtensionIds.has(extensionId)) {
                state.allowedExtensionIds.add(extensionId)
                saveConfig(state.token, state.boundPort)
              }
              ws.data.authed = true
              ws.data.role = role
              const opencode = role === "extension" && infoFn ? infoFn() : null
              ws.send(
                JSON.stringify({
                  type: "welcome",
                  server: "opencode-browser-bridge",
                  relay: false,
                  ...(role === "extension" ? { token: state.token } : {}),
                  ...(role === "extension" && state.cdpUrl ? { cdpUrl: state.cdpUrl } : {}),
                  ...(opencode ? { opencode } : {}),
                }),
              )
              if (ws.data.role === "extension") {
                state.extensions.add(ws)
                state.extension = ws
                bridgeLog(`[browser-bridge] extension connected (${state.extensions.size} active)`)
              } else {
                state.producers.add(ws)
              }
            } else {
              ws.close()
            }
            return
          }
          if (ws.data.role === "extension") {
            if (msg?.type === "response") settle(msg.id, !!msg.ok, msg.result, msg.error)
            else if (msg?.type === "ping") ws.send(JSON.stringify({ type: "pong" }))
          } else if (ws.data.role === "producer") {
            if (msg?.type === "request") handleExtensionRequestForwarding(ws, text)
            else if (msg?.type === "tool") void handleProducerToolCall(ws, msg)
            else if (msg?.type === "agent-state" && state.extension) {
              try {
                state.extension.send(JSON.stringify({ type: "agent-state", state: msg.state, sessionID: msg.sessionID }))
              } catch {}
            }
          }
        },
        close(ws: any) {
          const wasExtension = state.extensions.delete(ws)
          if (wasExtension && ws === state.extension) {
            const survivors = [...state.extensions]
            state.extension = survivors.length > 0 ? survivors[survivors.length - 1] : null
            bridgeLog(
              state.extension
                ? `[browser-bridge] extension disconnected, switched to another (${state.extensions.size} left)`
                : "[browser-bridge] extension disconnected",
            )
          }
          const wasProducer = state.producers.delete(ws)
          rejectPendingForSocket(
            ws,
            wasExtension
              ? "Browser extension disconnected before answering"
              : "Browser bridge connection closed before answering",
          )
          if (wasExtension) failProxies("Browser extension disconnected before answering")
          else if (wasProducer) failProxies("Producer disconnected before the extension answered", ws)
        },
      },
    })
    state.server = server
    state.boundPort = port
    return server
  } catch (error) {
    const code = (error as { code?: unknown })?.code
    const message = error instanceof Error ? error.message : String(error)
    if (code === "EADDRINUSE" || /EADDRINUSE|address already in use|only one usage of each socket address/i.test(message)) {
      /* Another instance owns the bridge; this one relays instead. */
      return null
    }
    bridgeLog(`[browser-bridge] failed to start on 127.0.0.1:${port}: ${message}`)
    throw error
  }
}

function connectAsProducer(
  token: string,
  port: number = BASE_PORT,
  onOpen?: (socket: any) => void,
  infoFn?: () => Record<string, unknown> | null,
): void {
  if (state.disposed || state.producerSocket || state.producerConnecting) return
  state.producerConnecting = true
  const attempt = (targetPort: number) => {
    const ws = new WebSocket(`ws://127.0.0.1:${targetPort}`)
    ws.onopen = () => {
      if (state.disposed) {
        try {
          ws.close()
        } catch {}
        return
      }
      try {
        ws.send(JSON.stringify({ type: "hello", role: "producer", token, version: "2.0.0" }))
      } catch {}
    }
    ws.onmessage = (event: any) => {
      let msg: any
      try {
        msg = JSON.parse(String(event.data))
      } catch {
        return
      }
      if (msg?.type === "welcome") {
        if (state.disposed) {
          try {
            ws.close()
          } catch {}
          return
        }
        state.producerSocket = ws
        state.producerConnecting = false
        onOpen?.(ws)
      } else if (msg?.type === "response") {
        settle(msg.id, !!msg.ok, msg.result, msg.error)
      } else if (msg?.type === "error") {
        ws.close()
      }
    }
    ws.onclose = () => {
      if (state.producerSocket === ws) state.producerSocket = null
      state.producerConnecting = false
      if (state.disposed || state.producerReconnectTimer) return
      state.producerReconnectTimer = setTimeout(() => {
        state.producerReconnectTimer = null
        if (state.disposed) return
        // The owner may have died — try to become the owner ourselves before
        // settling back into producer mode.
        if (!state.server && !state.extension && startServer(token, port, infoFn)) {
          bridgeLog(`[browser-bridge] took over as bridge owner on ${port}`)
          return
        }
        connectAsProducer(token, port, onOpen, infoFn)
      }, 5000)
    }
    ws.onerror = () => {}
  }
  attempt(port)
}

function cleanupBridge(producer: any): void {
  state.disposed = true
  if (state.producerReconnectTimer) {
    clearTimeout(state.producerReconnectTimer)
    state.producerReconnectTimer = null
  }
  if (producer && state.producerSocket === producer) {
    try {
      producer.close()
    } catch {}
    state.producerSocket = null
  }
  // Do not stop the bridge server. Plugin reloads happen on every config
  // write; keeping the owner alive preserves the extension socket and lets
  // the next plugin instance join as a producer instead of dropping the
  // connection for several seconds.
  for (const [, entry] of state.pending) {
    clearTimeout(entry.timer)
    entry.cleanup?.()
    entry.reject(new Error("opencode plugin unloaded"))
  }
  state.pending.clear()
  failProxies("opencode plugin unloaded")
}

/* -------------------------------------------------------------------------- */
/* JSON Schema helpers (V2 tools use plain JSON Schema, not tool.schema)      */
/* -------------------------------------------------------------------------- */

const str = (description: string) => ({ type: "string", description })
const num = (description: string) => ({ type: "number", description })
const bool = (description: string) => ({ type: "boolean", description })
const arr = (items: unknown, description?: string) => ({ type: "array", items, ...(description ? { description } : {}) })
const obj = (properties: Record<string, unknown>, required: string[] = []) => ({
  type: "object",
  properties,
  ...(required.length > 0 ? { required } : {}),
  additionalProperties: false,
})
const pick = (values: string[], description?: string) => ({ type: "string", enum: values, ...(description ? { description } : {}) })

const tabArg = num("Tab id from browser_tabs / browser_snapshot. Defaults to the active tab.")
const targetArgs = {
  ref: str("Element ref from the latest browser_snapshot (recommended)."),
  selector: str("CSS selector as an alternative to ref."),
  text: str("Visible text of the element as an alternative to ref."),
  tab_id: tabArg,
}
const coordinateArgs = {
  x: num("Viewport X coordinate (CSS px). Use for elements inside cross-origin iframes, e.g. from the [iframes] section of browser_snapshot."),
  y: num("Viewport Y coordinate (CSS px). Pairs with x; sends a real mouse event through the browser input pipeline."),
}
const modifierNames = ["Alt", "Control", "Meta", "Shift"]
const modifiersArg = () => ({
  type: "array",
  items: { type: "string", enum: modifierNames },
  description: 'Modifier keys held during the action, e.g. ["Control"] or ["Shift","Alt"].',
})
const dialogPolicyArg = () => pick(["accept", "dismiss"], "How to answer alert/confirm/prompt dialogs opened by this action (default dismiss).")
const dialogTextArg = () => str("Text returned by prompt() when dialog_policy=accept (optional).")
const helpersDir = ".opencode/browser-helpers"
const scheduleArg = obj(
  {
    kind: pick(["minutes", "hours", "daily", "weekdays", "monthly", "cron", "once"], "Schedule type."),
    every: num("For minutes/hours: interval size."),
    time: str("For daily/weekdays/monthly: local time HH:MM."),
    days: arr({ type: "number" }, "For weekdays: day numbers 0=Sun … 6=Sat."),
    day: num("For monthly: day of month 1–31."),
    expression: str("For cron: standard 5-field cron expression."),
    at: { anyOf: [{ type: "number" }, { type: "string" }], description: "For once: epoch ms or an ISO date string." },
  },
  ["kind"],
)

async function sessionDirectory(ctx: any, context: any): Promise<string> {
  let directory: string | undefined = ctx?.location?.directory
  if (context?.sessionID) {
    try {
      const session = await ctx.session.get({ sessionID: context.sessionID })
      directory = session?.location?.directory ?? directory
    } catch {
      /* fall back to the plugin location */
    }
  }
  return directory ?? tmpdir()
}

function helperName(raw: unknown): string {
  const name = String(raw ?? "").trim().replace(/\.js$/i, "")
  if (!name || !/^[A-Za-z0-9][A-Za-z0-9_-]*$/.test(name)) {
    throw new Error(`helper must be a file name like extract_prices (letters, digits, _ and - only)`)
  }
  return name
}

export function makeTools(ctx: any, call: typeof bridgeCall = bridgeCall) {
  return [
    {
      name: "browser_tabs",
      description:
        "List, open, close, activate, or release browser tabs. Use this to see what is open, then pass tab_id to other browser_* tools to target a specific tab. " +
        "Only tabs in this session's Chrome window are listed; other windows are separate contexts and are never touched. " +
        "Tabs opened with action=new are owned by this session until action=release, the run goes idle, or the tab closes; other opencode sessions cannot steer them meanwhile.",
      input: obj(
        {
          action: pick(["list", "new", "close", "activate", "release"], "Operation to perform. release gives up ownership of tabs opened by this session (tab_id for one, omit for all); they stay open."),
          url: str("URL for action=new."),
          active: bool("For action=new: open the tab in the foreground (default true). Use false for unattended work."),
          tab_id: tabArg,
        },
        ["action"],
      ),
      async execute(args: any, context: any) {
        const result = await call("tabs." + args.action, args, DEFAULT_TIMEOUT, context?.signal)
        return ok(String(result))
      },
    },

    {
      name: "browser_snapshot",
      description:
        "Get a text snapshot of a page: URL, title, recent console messages and an indented tree of visible elements. " +
        "Interactive elements are labelled with [ref=eN] — use those refs for browser_click, browser_type, etc. " +
        "Open shadow roots and same-origin iframe content are included; cross-origin iframe content needs include_iframes=true. " +
        "Always take a snapshot before acting, and take a fresh one after navigation or big DOM changes (refs can go stale). " +
        'Use mode="roles" for a compact flat role list (fewer tokens) or mode="diff" to see only what changed since the previous snapshot of this tab. ' +
        "Pass include_iframes=true to also read cross-origin iframe contents; that path briefly attaches Chrome's debugger.",
      input: obj({
        tab_id: tabArg,
        mode: pick(["full", "roles", "diff"], "Output format (default full): full = indented tree; roles = flat compact role list; diff = only changed lines since the previous snapshot."),
        include_console: bool("Include recent console entries (default true)."),
        include_iframes: bool("Also scan iframe contents (briefly shows the debugging banner; default false)."),
      }),
      async execute(args: any, context: any) {
        const result = await call("snapshot", args, 60_000, context?.signal)
        return ok(String(result))
      },
    },

    {
      name: "browser_navigate",
      description:
        "Navigate the browser. Pass a URL to go to it (https:// is added if missing), or one of: back, forward, reload. Waits for the page to finish loading.",
      input: obj(
        {
          url: str("URL, or back | forward | reload."),
          tab_id: tabArg,
        },
        ["url"],
      ),
      async execute(args: any, context: any) {
        const result = await call("navigate", args, 45_000, context?.signal)
        return ok(String(result))
      },
    },

    {
      name: "browser_click",
      description:
        "Click an element. Prefer the [ref=eN] from the latest browser_snapshot; selector or text also work. " +
        "Clicking may navigate or change the page — take a fresh snapshot afterwards. " +
        "Passing x,y, modifiers, or coordinate input briefly attaches Chrome's debugger (real mouse events work inside iframes). " +
        "alert/confirm/prompt dialogs opened by the click are auto-answered per dialog_policy and reported; default dismiss.",
      input: obj({
        ...targetArgs,
        ...coordinateArgs,
        modifiers: modifiersArg(),
        dialog_policy: dialogPolicyArg(),
        dialog_text: dialogTextArg(),
      }),
      async execute(args: any, context: any) {
        const result = await call("click", args, DEFAULT_TIMEOUT, context?.signal)
        return ok(String(result))
      },
    },

    {
      name: "browser_type",
      description:
        "Type text into an input, textarea or contenteditable element (identified by ref/selector/target_text). " +
        "By default it replaces the existing value; set submit=true to press Enter / submit the form afterwards. " +
        "Passing x,y for iframe input briefly attaches Chrome's debugger.",
      input: obj(
        {
          ref: targetArgs.ref,
          selector: targetArgs.selector,
          target_text: str("Visible text of the target element, as an alternative to ref/selector."),
          tab_id: tabArg,
          ...coordinateArgs,
          text: str("Text to type."),
          clear: bool("Replace existing content (default true)."),
          submit: bool("Submit the form after typing."),
          dialog_policy: dialogPolicyArg(),
          dialog_text: dialogTextArg(),
        },
        ["text"],
      ),
      async execute(args: any, context: any) {
        const result = await call("type", args, DEFAULT_TIMEOUT, context?.signal)
        return ok(String(result))
      },
    },

    {
      name: "browser_press",
      description:
        'Press a keyboard key (Enter, Tab, Escape, ArrowDown, PageDown, a letter…) optionally focused on an element. ' +
        'Modifier combos work either as key: "Control+A", modifiers: ["Control","Shift"], or both. ' +
        "Plain keys use page events and are debugger-free; modifiers, real=true, or x,y use a true OS-level key event " +
        "through Chrome's debugger (briefly shows the debugging banner). Dialogs opened by the key obey dialog_policy.",
      input: obj(
        {
          key: str('Key name or combo, e.g. Enter, Tab, Escape, ArrowUp, a, "Control+A".'),
          modifiers: modifiersArg(),
          real: bool("Use Chrome's debugger for a true OS-level key event (briefly shows the debugging banner). Default false."),
          ...targetArgs,
          ...coordinateArgs,
          dialog_policy: dialogPolicyArg(),
          dialog_text: dialogTextArg(),
        },
        ["key"],
      ),
      async execute(args: any, context: any) {
        const result = await call("press", args, DEFAULT_TIMEOUT, context?.signal)
        return ok(String(result))
      },
    },

    {
      name: "browser_scroll",
      description:
        "Scroll the page up/down/left/right by an amount in pixels, or scroll a specific element into view by passing ref/selector.",
      input: obj({
        direction: pick(["up", "down", "left", "right"], "Scroll direction (default down)."),
        amount: num("Pixels to scroll (default 600)."),
        ref: targetArgs.ref,
        selector: targetArgs.selector,
        tab_id: tabArg,
      }),
      async execute(args: any, context: any) {
        const result = await call("scroll", args, DEFAULT_TIMEOUT, context?.signal)
        return ok(String(result))
      },
    },

    {
      name: "browser_select",
      description: "Select an option in a <select> dropdown by its value or its visible label.",
      input: obj({
        ...targetArgs,
        value: str("Option value attribute."),
        label: str("Visible option text."),
        dialog_policy: dialogPolicyArg(),
        dialog_text: dialogTextArg(),
      }),
      async execute(args: any, context: any) {
        const result = await call("select", args, DEFAULT_TIMEOUT, context?.signal)
        return ok(String(result))
      },
    },

    {
      name: "browser_hover",
      description:
        "Move the pointer over an element. By default this dispatches page events and is debugger-free; " +
        "set real=true to move the real pointer and reveal CSS-only hover menus/tooltips " +
        "(this briefly attaches Chrome's debugger and may show the yellow banner).",
      input: obj({
        ...targetArgs,
        ...coordinateArgs,
        real: bool("Use Chrome's debugger for a real pointer move (briefly shows the debugging banner). Default false."),
      }),
      async execute(args: any, context: any) {
        const result = await call("hover", args, DEFAULT_TIMEOUT, context?.signal)
        return ok(String(result))
      },
    },

    {
      name: "browser_wait_for",
      description: "Wait until the page contains some text, or an element (by ref or CSS selector) exists and is visible. Useful after actions that load content.",
      input: obj({
        text: str("Wait until the page text contains this string."),
        selector: str("Wait until this CSS selector matches a visible element."),
        ref: str("Wait until this ref is visible."),
        timeout_ms: num("Max wait in ms (default 10000, max 60000)."),
        tab_id: tabArg,
      }),
      async execute(args: any, context: any) {
        const timeout = Math.min(Math.max(args.timeout_ms ?? 10_000, 500), 60_000)
        const result = await call("wait_for", args, timeout + 15_000, context?.signal)
        return ok(String(result))
      },
    },

    {
      name: "browser_upload",
      description:
        "Attach local files to a file input (<input type=file>) on the page — for web forms that require uploading a document or photo. " +
        "Pass absolute file paths on this machine (create the files first with the write tool if needed). " +
        "You can target the file input directly (ref/selector) or the styled 'Choose file' button/label — the extension finds the real input behind it, even when it is hidden. " +
        "Whenever a form asks for a file, use this tool instead of asking the user to pick it manually. " +
        "Note: this briefly attaches Chrome's debugger to the tab (a yellow 'debugging' banner may appear).",
      input: obj(
        {
          ...targetArgs,
          paths: arr({ type: "string" }, "Absolute paths of the files to attach."),
        },
        ["paths"],
      ),
      async execute(args: any, context: any) {
        const result = await call("upload", args, 60_000, context?.signal)
        return ok(String(result))
      },
    },

    {
      name: "browser_downloads",
      description:
        "List the browser's recent downloads with their local file paths. After clicking something that downloads a file, use this to find where it was saved, then open it with the read tool (text, PDFs via pdftotext, images) to assess its contents.",
      input: obj({
        limit: num("How many recent downloads to list (default 10, max 50)."),
      }),
      async execute(args: any, context: any) {
        const result = await call("downloads.list", args, 30_000, context?.signal)
        return ok(String(result))
      },
    },

    {
      name: "browser_console",
      description:
        "Work with the page developer console. action=read returns recent console output and errors (capped buffer). " +
        "action=exec evaluates a JavaScript expression via Chrome's debugger API and returns its result — use $0-less plain JS, e.g. document.title. " +
        "action=clear empties the buffer. exec briefly attaches the debugger (a yellow banner may appear) and detaches afterward in hook mode.",
      input: obj(
        {
          action: pick(["read", "clear", "exec"], "read | clear | exec."),
          expression: str("JavaScript expression for action=exec."),
          limit: num("Max entries for action=read (default 100)."),
          tab_id: tabArg,
        },
        ["action"],
      ),
      async execute(args: any, context: any) {
        if (args.action === "exec") {
          if (!args.expression) throw new Error("expression is required for action=exec")
          const result = await call("console.exec", args, 60_000, context?.signal)
          return ok(String(result))
        }
        if (args.action === "clear") {
          const result = await call("console.clear", args, DEFAULT_TIMEOUT, context?.signal)
          return ok(String(result))
        }
        const result = await call("console.read", args, 60_000, context?.signal)
        return ok(String(result))
      },
    },

    {
      name: "browser_screenshot",
      description:
        "Capture a PNG screenshot of a tab and save it to disk inside the session's project directory " +
        "(.opencode-screenshots/ — so no external-directory permission prompts are triggered), returning the file path. " +
        "Use it when visual layout matters (charts, images, broken styling) — combine with browser_snapshot for full understanding. " +
        "Pass annotate=true to overlay each interactive element's ref label (set-of-marks) so you can click by ref from the image. " +
        "Viewport screenshots use Chrome's normal capture API and do not attach the debugger. " +
        "With full_page=true (default false) the whole scrollable page is captured and the debugger briefly attaches (a yellow banner may appear).",
      input: obj({
        tab_id: tabArg,
        full_page: bool("Capture the full scrollable page instead of the viewport (attaches the debugger briefly)."),
        annotate: bool("Overlay ref labels on interactive elements before capturing (set-of-marks); the labelled elements are listed in the result."),
      }),
      async execute(args: any, context: any) {
        if (context?.sessionID) state.activeSessions.add(context.sessionID)
        const raw = await call("screenshot", args, 60_000, context?.signal)
        const shot = raw as {
          base64: string
          mime: string
          tab: { id: number; title: string; url: string }
          annotation?: string
          annotationError?: string
        }
        if (!shot?.base64) return ok("screenshot failed: empty result")
        try {
          const shotDir = join(await sessionDirectory(ctx, context), ".opencode-screenshots")
          mkdirSync(shotDir, { recursive: true })
          const file = join(shotDir, `tab${shot.tab?.id ?? "x"}-${Date.now()}.png`)
          writeFileSync(file, Buffer.from(shot.base64, "base64"))
          return ok(
            `Screenshot saved: ${file}\n` +
              `tab ${shot.tab?.id}: ${shot.tab?.title ?? ""} — ${shot.tab?.url ?? ""}\n` +
              (shot.annotation ? `${shot.annotation}\n` : "") +
              (shot.annotationError ? `(${shot.annotationError})\n` : "") +
              `Use the read tool on that path to view the image.`,
          )
        } catch (error) {
          return ok(`screenshot captured but could not be saved: ${error instanceof Error ? error.message : String(error)}`)
        }
      },
    },

    {
      name: "browser_find",
      description:
        "Find visible elements by text and/or role without dumping the whole page. " +
        "Returns the best matches with [ref=eN] for interactive elements (use them with browser_click/type/select/hover) and plain matches for headings, images and text. " +
        "Use this instead of a full snapshot when you know what you are looking for; take browser_snapshot for structure or surrounding context.",
      input: obj({
        query: str("Text to search for in visible element names and page text (case-insensitive substring; exact matches rank first)."),
        role: str("Filter by role or tag: button, link, textbox, checkbox, combobox, heading, img, iframe, text, …"),
        limit: num("Maximum matches to return (default 20, max 50)."),
        tab_id: tabArg,
      }),
      async execute(args: any, context: any) {
        if (!args.query && !args.role) throw new Error("browser_find needs query, role, or both")
        const result = await call("find", args, 30_000, context?.signal)
        return ok(String(result))
      },
    },

    {
      name: "browser_js",
      description:
        "Run JavaScript in the page and get the result back. The last expression's value (or an explicit top-level return) is returned as readable JSON or text; top-level await is supported. " +
        "Runs through Chrome's debugger (a yellow debugging banner may appear briefly). Blocked in read-only workflows. " +
        `Reusable helpers: save a .js file in ${helpersDir}/ (it may use \`args\` and top-level return/await) and call browser_js with helper: "name" instead of code. ` +
        "Save helpful snippets there as you discover them; helper names are reused across tasks.",
      input: obj({
        code: str('JavaScript to run in the page, e.g. "document.title" or "const rows = [...]; return rows.map(...)". await and return work at the top level.'),
        helper: str(`Name of a saved helper in ${helpersDir}/ (with or without .js), run instead of code. Use args to pass JSON.`),
        args: { description: "JSON value exposed as `args` inside code or the helper." },
        dialog_policy: dialogPolicyArg(),
        dialog_text: dialogTextArg(),
        tab_id: tabArg,
      }),
      async execute(args: any, context: any) {
        const hasCode = typeof args.code === "string" && args.code.trim().length > 0
        const hasHelper = typeof args.helper === "string" && args.helper.trim().length > 0
        if (!hasCode && !hasHelper) throw new Error("browser_js needs code or helper")
        if (hasCode && hasHelper) throw new Error("pass either code or helper, not both")
        const argsPrefix = args.args !== undefined ? `const args = ${JSON.stringify(args.args)};\n` : ""
        let code: string
        if (hasHelper) {
          const name = helperName(args.helper)
          const helperDir = join(await sessionDirectory(ctx, context), helpersDir)
          const file = join(helperDir, `${name}.js`)
          let source = ""
          try {
            source = readFileSync(file, "utf8")
          } catch {
            let available: string[] = []
            try {
              available = readdirSync(helperDir).filter((entry) => entry.endsWith(".js")).map((entry) => entry.replace(/\.js$/, ""))
            } catch {
              /* no helper dir yet */
            }
            throw new Error(
              `browser helper "${name}" not found at ${file}. ` +
                (available.length > 0 ? `Available helpers: ${available.join(", ")}. ` : "No helpers saved yet. ") +
                `Write ${helpersDir}/${name}.js in the project directory; it can use \`args\` and top-level return/await.`,
            )
          }
          if (source.length > 100_000) throw new Error(`browser helper "${name}" is too large (max 100 KB)`)
          code = `const args = ${JSON.stringify(args.args ?? null)};\n${source}`
        } else {
          code = argsPrefix + String(args.code)
        }
        const result = await call("js", { ...args, code, helper: undefined }, 120_000, context?.signal)
        return ok(String(result))
      },
    },

    {
      name: "browser_network",
      description:
        "Read recent fetch/XMLHttpRequest traffic for a tab: method, URL, status, duration, errors and captured response bodies. " +
        "Captured debugger-free by the page hook (last 300 requests; navigation clears the log). " +
        "action=list shows recent requests (use filter / only_errors); action=body returns the response body for one #id; action=clear empties the log.",
      input: obj(
        {
          action: pick(["list", "body", "clear"], "list requests, read a response body, or clear the log."),
          id: num("Request #id for action=body (from action=list)."),
          filter: str("Only list requests whose URL or method contains this text (case-insensitive)."),
          only_errors: bool("Only list failed requests (network error or HTTP status >= 400)."),
          limit: num("How many recent requests for action=list (default 20, max 100)."),
          tab_id: tabArg,
        },
        ["action"],
      ),
      async execute(args: any, context: any) {
        const action = String(args.action ?? "")
        if (!["list", "body", "clear"].includes(action)) throw new Error("browser_network action must be list, body or clear")
        if (action === "body" && typeof args.id !== "number") throw new Error("browser_network action=body needs id (the #number from action=list)")
        const result = await call("network." + action, args, 30_000, context?.signal)
        return ok(String(result))
      },
    },

    {
      name: "browser_drag",
      description:
        "Drag an element to another place with a real mouse event (HTML5 drag-and-drop and pointer-driven drag libraries). " +
        "Give source and target either as refs/selectors/text (from_ref/from_selector/from_text, to_...) or viewport coordinates (from_x/from_y, to_x/to_y). " +
        "Briefly attaches Chrome's debugger. Blocked in read-only workflows. Dialogs obey dialog_policy.",
      input: obj({
        from_ref: str("Drag source: element ref from the latest browser_snapshot."),
        from_selector: str("Drag source: CSS selector."),
        from_text: str("Drag source: visible text of the element."),
        from_x: num("Drag source X in viewport pixels (with from_y)."),
        from_y: num("Drag source Y in viewport pixels (with from_x)."),
        to_ref: str("Drop target: element ref from the latest browser_snapshot."),
        to_selector: str("Drop target: CSS selector."),
        to_text: str("Drop target: visible text of the element."),
        to_x: num("Drop target X in viewport pixels (with to_y)."),
        to_y: num("Drop target Y in viewport pixels (with to_x)."),
        steps: num("Mouse move steps between source and target (default 10, max 40)."),
        dialog_policy: dialogPolicyArg(),
        dialog_text: dialogTextArg(),
        tab_id: tabArg,
      }),
      async execute(args: any, context: any) {
        const result = await call("drag", args, 60_000, context?.signal)
        return ok(String(result))
      },
    },

    {
      name: "browser_storage",
      description:
        "Inspect or clear site storage for a tab. action=cookies lists cookies for the tab URL (or url=...); clear_cookies removes matching cookies; " +
        "local_storage / session_storage list entries; clear_local_storage / clear_session_storage remove them. " +
        "Values are hidden by default — pass include_values=true only when you need them (they may be session secrets). " +
        "Clearing actions are blocked in read-only workflows; prefix filters storage keys and name filters cookies.",
      input: obj(
        {
          action: pick(
            ["cookies", "clear_cookies", "local_storage", "clear_local_storage", "session_storage", "clear_session_storage"],
            "Storage operation to perform.",
          ),
          url: str("http(s) URL for cookies (default: the current tab URL)."),
          name: str("Only this cookie name (for cookies and clear_cookies)."),
          prefix: str("Only storage keys starting with this prefix (for local/session storage actions)."),
          include_values: bool("Reveal cookie/storage values (default false; values are hidden and only lengths are shown)."),
          limit: num("Maximum items to list (default 100, max 500)."),
          tab_id: tabArg,
        },
        ["action"],
      ),
      async execute(args: any, context: any) {
        const result = await call("storage", args, 30_000, context?.signal)
        return ok(String(result))
      },
    },

    {
      name: "browser_pdf",
      description:
        "Print a tab to PDF and save it in the session project directory (.opencode-exports/), returning the file path. " +
        "Uses Chrome's print pipeline through the debugger (briefly attaches it). " +
        "Read the file with the read tool (or pdftotext for text). Landscape, scale, paper size and background options are supported.",
      input: obj({
        tab_id: tabArg,
        landscape: bool("Landscape orientation (default portrait)."),
        print_background: bool("Print CSS backgrounds (default true)."),
        scale: num("Print scale between 0.1 and 2 (default 1)."),
        paper_width: num("Paper width in inches (default 8.5)."),
        paper_height: num("Paper height in inches (default 11)."),
      }),
      async execute(args: any, context: any) {
        const raw = await call("pdf", args, 60_000, context?.signal)
        const doc = raw as { base64: string; mime: string; tab: { id: number; title: string; url: string } }
        if (!doc?.base64) return ok("PDF export failed: empty result")
        try {
          const exportDir = join(await sessionDirectory(ctx, context), ".opencode-exports")
          mkdirSync(exportDir, { recursive: true })
          const file = join(exportDir, `tab${doc.tab?.id ?? "x"}-${Date.now()}.pdf`)
          const bytes = Buffer.from(doc.base64, "base64")
          writeFileSync(file, bytes)
          return ok(
            `PDF saved: ${file}\n` +
              `tab ${doc.tab?.id}: ${doc.tab?.title ?? ""} — ${doc.tab?.url ?? ""}\n` +
              `${bytes.length} bytes — use the read tool on that path (or pdftotext) to read it.`,
          )
        } catch (error) {
          return ok(`PDF exported but could not be saved: ${error instanceof Error ? error.message : String(error)}`)
        }
      },
    },

    {
      name: "browser_device",
      description:
        "Emulate a device viewport (responsive/mobile testing) on a tab via Chrome's Emulation.setDeviceMetricsOverride. " +
        "action=set needs width and height; mobile=true emulates a mobile viewport; device_scale_factor is optional. " +
        "The debugger stays attached while emulation is active; action=reset clears it (closing the tab or switching the console engine also clears it). " +
        "Screenshots then capture the emulated viewport instead of the physical window.",
      input: obj(
        {
          action: pick(["set", "reset"], "Apply or clear a viewport override on this tab."),
          width: num("Viewport width in CSS px (100–4000) for action=set."),
          height: num("Viewport height in CSS px (50–4000) for action=set."),
          mobile: bool("Emulate a mobile viewport (default false)."),
          device_scale_factor: num("Device pixel ratio between 0.25 and 4 (default 1)."),
          tab_id: tabArg,
        },
        ["action"],
      ),
      async execute(args: any, context: any) {
        const result = await call("device", args, 30_000, context?.signal)
        return ok(String(result))
      },
    },

    {
      name: "workflow_list",
      description:
        "List the user's scheduled browser workflows (name, id, schedule, enabled state, next run). " +
        "Workflows are definition-only until the user enables them; this tool does not change anything.",
      input: obj({}),
      async execute(_args: any, context: any) {
        const result = await call("workflows.list", {}, 30_000, context?.signal)
        const list = Array.isArray(result) ? (result as any[]) : []
        if (list.length === 0) return ok("No workflows yet.")
        return ok(
          list
            .map((workflow) => {
              const next = workflow.enabled && workflow.nextRunAt ? new Date(workflow.nextRunAt).toLocaleString() : "paused"
              const draft = workflow.source === "agent" ? " [draft — needs user review]" : ""
              return (
                `- ${workflow.name} (id ${workflow.id}) — ${workflow.enabled ? "enabled" : "disabled"}${draft}\n` +
                `  mode: ${workflow.allowSubmissions ? "can submit forms/messages" : "read-only"}\n` +
                `  schedule: ${JSON.stringify(workflow.schedule)}${workflow.timezone ? ` (${workflow.timezone})` : ""}\n` +
                `  next: ${next}`
              )
            })
            .join("\n"),
        )
      },
    },

    {
      name: "workflow_create",
      description:
        "Create a scheduled workflow for the user. The workflow is saved as a DISABLED DRAFT — tell the user to review and enable it " +
        "in the side panel's Workflows tab. Use this when the user asks to schedule a recurring browser task. " +
        "The prompt should be self-contained: a scheduled run cannot ask questions or wait for the user.",
      input: obj(
        {
          name: str("Short, meaningful workflow name."),
          prompt: str("Complete, self-contained instruction for the unattended run."),
          schedule: scheduleArg,
          timezone: str("IANA timezone, e.g. Europe/Berlin. Defaults to the system timezone."),
          model: str("Optional model as provider/model."),
          agent: str("Optional opencode agent name (default: the user's last agent)."),
          start_url: str("Optional URL the workflow should start from."),
          auto_approve_permissions: bool("Auto-approve opencode permission prompts during unattended runs (default true)."),
          timeout_minutes: num("Abort the run after this many minutes (default 30)."),
        },
        ["name", "prompt", "schedule"],
      ),
      async execute(args: any, context: any) {
        const model = args.model
          ? (() => {
              const slash = args.model.indexOf("/")
              if (slash <= 0 || slash >= args.model.length - 1) return undefined
              return { providerID: args.model.slice(0, slash), modelID: args.model.slice(slash + 1) }
            })()
          : undefined
        const input = {
          name: args.name,
          prompt: args.prompt,
          schedule: args.schedule,
          ...(args.timezone ? { timezone: args.timezone } : {}),
          ...(model ? { model } : {}),
          ...(args.agent ? { agent: args.agent } : {}),
          ...(args.start_url ? { startUrl: args.start_url } : {}),
          ...(args.auto_approve_permissions !== undefined ? { autoApprovePermissions: args.auto_approve_permissions } : {}),
          ...(args.timeout_minutes !== undefined ? { timeoutMinutes: args.timeout_minutes } : {}),
        }
        const workflow = (await call("workflows.createDraft", { input }, 30_000, context?.signal)) as any
        return ok(
          `Created workflow "${workflow?.name ?? args.name}" as a disabled draft (id ${workflow?.id ?? "unknown"}).\n` +
            "Ask the user to review it in the Workflows tab and enable it when they are ready.",
        )
      },
    },

    {
      name: "workflow_update",
      description:
        "Update a DISABLED agent-created workflow draft (name, prompt, schedule, model, agent, start URL, timeout). " +
        "User-created or already-enabled workflows cannot be changed here — ask the user to edit them in the Workflows tab. " +
        "Updating a draft never enables it.",
      input: obj(
        {
          id: str("Workflow id from workflow_list."),
          name: str("Short, meaningful workflow name."),
          prompt: str("Complete, self-contained instruction for the unattended run."),
          schedule: scheduleArg,
          timezone: str("IANA timezone, e.g. Europe/Berlin."),
          model: str("provider/model"),
          agent: str("opencode agent name."),
          start_url: str("URL the workflow should start from."),
          auto_approve_permissions: bool("Auto-approve permission prompts."),
          timeout_minutes: num("Abort the run after this many minutes."),
        },
        ["id"],
      ),
      async execute(args: any, context: any) {
        const model = args.model
          ? (() => {
              const slash = args.model.indexOf("/")
              if (slash <= 0 || slash >= args.model.length - 1) return undefined
              return { providerID: args.model.slice(0, slash), modelID: args.model.slice(slash + 1) }
            })()
          : undefined
        const input = {
          ...(args.name !== undefined ? { name: args.name } : {}),
          ...(args.prompt !== undefined ? { prompt: args.prompt } : {}),
          ...(args.schedule !== undefined ? { schedule: args.schedule } : {}),
          ...(args.timezone !== undefined ? { timezone: args.timezone } : {}),
          ...(model ? { model } : {}),
          ...(args.agent !== undefined ? { agent: args.agent } : {}),
          ...(args.start_url !== undefined ? { startUrl: args.start_url } : {}),
          ...(args.auto_approve_permissions !== undefined ? { autoApprovePermissions: args.auto_approve_permissions } : {}),
          ...(args.timeout_minutes !== undefined ? { timeoutMinutes: args.timeout_minutes } : {}),
        }
        const workflow = (await call("workflows.updateDraft", { id: args.id, input }, 30_000, context?.signal)) as any
        return ok(`Updated draft "${workflow?.name ?? args.id}". It remains disabled until the user reviews and enables it.`)
      },
    },
  ]
}

/* -------------------------------------------------------------------------- */
/* V2 plugin entrypoint                                                       */
/* -------------------------------------------------------------------------- */

export default {
  id: "browser-bridge",
  async setup(ctx: any) {
    const config = loadConfig()
    state.token = config.token
    state.requireToken = config.requireToken === true
    const port =
      typeof config.port === "number" && Number.isInteger(config.port) && config.port >= 1 && config.port <= 65535
        ? config.port
        : BASE_PORT

    const infoFn = () => readServiceInfo()
    const server = startServer(config.token, port, infoFn)
    let producer: any = null
    if (!server) {
      connectAsProducer(
        config.token,
        port,
        (socket) => {
          producer = socket
        },
        infoFn,
      )
      bridgeLog(`[browser-bridge] joined an existing bridge as producer on ${port}`)
    } else {
      bridgeLog(`[browser-bridge] listening on ws://127.0.0.1:${port}`)
    }

    // Clear the page halo when a browser-driving session finishes.
    const controller = new AbortController()
    void (async () => {
      try {
        for await (const event of ctx.event.subscribe({ signal: controller.signal })) {
          if (
            event.type !== "session.idle" &&
            event.type !== "session.execution.succeeded" &&
            event.type !== "session.execution.failed" &&
            event.type !== "session.execution.interrupted"
          ) {
            continue
          }
          const sessionID = event.data?.sessionID
          if (!sessionID || !state.activeSessions.has(sessionID)) continue
          state.activeSessions.delete(sessionID)
          const socket = state.extension ?? state.producerSocket
          if (socket) socket.send(JSON.stringify({ type: "agent-state", state: "idle", sessionID }))
        }
      } catch {
        /* subscription ended or server shutting down */
      }
    })()

    // The V2 shared service can start on a random port. Read its registration
    // file and tell the extension when it appears/changes. Only the bridge
    // owner broadcasts so producer instances cannot overwrite the endpoint.
    let endpointTimer: ReturnType<typeof setInterval> | null = null
    if (server) {
      let lastEndpoint = JSON.stringify(infoFn())
      endpointTimer = setInterval(() => {
        refreshRemoteConfig()
        const next = infoFn()
        const key = JSON.stringify(next)
        if (key === lastEndpoint) return
        lastEndpoint = key
        if (!next) return
        for (const socket of state.extensions) {
          try {
            socket.send(JSON.stringify({ type: "opencode-endpoint", opencode: next }))
          } catch {}
        }
      }, 5000)
    }

    const definitions = makeTools(ctx)
    const registry = new Map<string, any>()
    await ctx.tool.transform((editor: any) => {
      for (const definition of definitions) {
        const execute = definition.execute
        const wrapped = async (input: any, context: any) => {
          if (context?.sessionID) state.activeSessions.add(context.sessionID)
          // Carry the opencode session alongside the tool params so the
          // extension can route the request to that session's Chrome window.
          const routed = context?.sessionID ? { ...input, __sessionID: context.sessionID } : input
          return execute(routed, context)
        }
        registry.set(definition.name, { ...definition, execute: wrapped })
        editor.add({ ...definition, execute: wrapped })
      }
    })
    state.tools = registry


    return () => {
      controller.abort()
      // The owner keeps its server alive across plugin reloads, so keep the
      // endpoint watcher too; otherwise a reload would stop service.json
      // updates from reaching the extension.
      if (endpointTimer && !server) clearInterval(endpointTimer)
      cleanupBridge(producer)
    }
  },
}
