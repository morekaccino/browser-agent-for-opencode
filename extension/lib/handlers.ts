import { browser } from 'wxt/browser'
import type { ConsoleEntry, TabInfo } from './protocol'
import { clearConsole, formatConsole, pushConsole, readConsole } from './console-buffer'
import {
  clickPoint,
  detachIfEphemeral,
  ensureAttached,
  evaluate,
  hoverPoint,
  insertTextAtFocus,
  isAttached,
  isPinned,
  pinDebugger,
  pressKeyCdp,
  printToPdf,
  screenshot as debuggerScreenshot,
  selectAllAtFocus,
  snapshotFrames,
  unpinDebugger,
} from './debugger'
import { formatDialogs, readDialogs } from './dialog-buffer'
import { clearActiveDialogPolicy, setActiveDialogPolicy } from './dialog-policy'
import { ensureContentScript } from './inject'
import { parseKeyCombo, parseModifierList } from './key-combo'
import { clearNetwork, formatNetworkBody, formatNetworkList, getNetworkEntry, readNetwork } from './network-buffer'
import { formatSnapshotDiff } from './page/diff'
import { settings } from './settings'
import {
  claimTab,
  forgetOwnedTab,
  ownerOfTab,
  releaseSessionTabs,
  releaseTab,
  tabOwners,
} from './tab-ownership'
import { haloCloudColors, resolveMode } from './theme'
import { handleWorkflowRequest } from './workflows/api'

const CONSOLE_TAIL = 25

export interface RequestContext {
  sessionID?: string
  windowId?: number
  /** Workflow run whose "Allow submissions and messages" switch is off. */
  readOnly?: boolean
}

function readOnlyBlocked(action: string): never {
  throw new Error(
    `Read-only workflow: ${action} is blocked. Report what you would do instead, ` +
      'or ask the user to enable "Allow submissions and messages" for this workflow.',
  )
}

function isScriptUrl(value: string): boolean {
  return /^\s*(?:javascript|data|vbscript):/i.test(value)
}

function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

/** Agent state is per Chrome window so two windows never share a working tab. */
const agentTabByWindow = new Map<number, number>()

interface SnapshotBaseline {
  url: string
  ts: number
  texts: { full?: string; roles?: string }
  lastMode: 'full' | 'roles'
}

/** Last page snapshot per tab, used by browser_snapshot mode="diff". */
const snapshotBaselines = new Map<number, SnapshotBaseline>()

async function sendHalo(tabId: number, active: boolean): Promise<void> {
  let colors: [string, string, string, string] | undefined
  if (active) {
    try {
      const [seed, mode] = await Promise.all([settings.themeSeed.getValue(), settings.themeMode.getValue()])
      colors = haloCloudColors(seed, resolveMode(mode))
    } catch {
      /* defaults */
    }
  }
  await browser.tabs
    .sendMessage(tabId, { kind: 'page', op: 'halo', params: { active, colors } })
    .catch(() => {})
}

function agentTabFor(windowId?: number): number | undefined {
  return windowId != null ? agentTabByWindow.get(windowId) : undefined
}

/** Light the halo (page + tab bar) on the tab the agent is working on; at most one per window. */
async function markAgentTab(tabId: number, expectedWindowId?: number): Promise<void> {
  if (expectedWindowId == null) {
    throw new Error('this session is not attached to a Chrome window yet. Click inside the side panel and retry.')
  }
  const tab = await browser.tabs.get(tabId).catch(() => null)
  if (!tab || tab.id == null || tab.windowId == null) return
  if (tab.windowId !== expectedWindowId) {
    forgetAgentTabInWindow(tabId, expectedWindowId)
    throw new Error(`tab ${tabId} is in another Chrome window; this session is scoped to window ${expectedWindowId}`)
  }
  const windowId = tab.windowId
  const previous = agentTabByWindow.get(windowId)
  if (previous != null && previous !== tabId) forgetAgentTabInWindow(previous, windowId)
  agentTabByWindow.set(windowId, tabId)
  void sendHalo(tabId, true)

  // "follow the AI": switch this window's view to the working tab (opt-in).
  // The setting is per window, and this deliberately never focuses another
  // window or steals focus from other windows/apps.
  void (async () => {
    try {
      const follow = (await settings.followAgentByWindow.getValue().catch((): Record<string, boolean> => ({})))[
        String(windowId)
      ]
      if (follow !== true) return
      const latest = await browser.tabs.get(tabId).catch(() => null)
      if (latest?.id == null || latest.windowId !== windowId) return
      await browser.tabs.update(latest.id, { active: true }).catch(() => {})
    } catch {
      /* tab gone */
    }
  })()
}

/** Drop per-window agent state when its Chrome window closes. */
export function forgetAgentWindow(windowId: number): void {
  agentTabByWindow.delete(windowId)
}

export function forgetTab(tabId: number): void {
  let hadAgent = false
  for (const [windowId, id] of agentTabByWindow) {
    if (id === tabId) {
      agentTabByWindow.delete(windowId)
      hadAgent = true
    }
  }
  snapshotBaselines.delete(tabId)
  if (hadAgent) void sendHalo(tabId, false)
}

/**
 * Drop one window's agent-tab state without touching another window's state
 * or halo if the tab moved there and is now being used by that window.
 */
function forgetAgentTabInWindow(tabId: number, windowId: number): void {
  const hadAgent = agentTabByWindow.get(windowId) === tabId
  if (hadAgent) agentTabByWindow.delete(windowId)
  snapshotBaselines.delete(tabId)
  if (hadAgent && ![...agentTabByWindow.values()].includes(tabId)) void sendHalo(tabId, false)
}

/** Agent run finished — kill the page halo immediately. */
export async function clearAgentActivity(windowId?: number): Promise<void> {
  const windows = windowId != null ? [windowId] : Array.from(agentTabByWindow.keys())
  for (const win of windows) {
    const tabId = agentTabByWindow.get(win)
    agentTabByWindow.delete(win)
    if (tabId == null) continue
    const tab = await browser.tabs.get(tabId).catch(() => null)
    if (tab?.windowId === win) void sendHalo(tabId, false)
  }
}

async function assertTabAvailable(tab: Browser.tabs.Tab, sessionID?: string): Promise<void> {
  if (tab.id == null) return
  const owner = await ownerOfTab(tab.id)
  if (!sessionID || !owner || owner === sessionID) return
  throw new Error(
    `tab ${tab.id} was opened by another opencode session (${owner}) and is busy. ` +
      'Pick another tab from browser_tabs action=list, open a new tab, or wait for that session to finish.',
  )
}

export async function resolveTab(
  tabId?: number,
  windowId?: number,
  sessionID?: string,
): Promise<Browser.tabs.Tab> {
  if (windowId == null) {
    throw new Error(
      'this session is not attached to a Chrome window yet. Click inside the side panel and retry.',
    )
  }
  if (tabId != null) {
    const tab = await browser.tabs.get(tabId).catch(() => null)
    if (!tab) throw new Error(`tab ${tabId} does not exist`)
    if (tab.windowId !== windowId) {
      throw new Error(`tab ${tabId} is in another Chrome window; this session is scoped to window ${windowId}`)
    }
    await assertTabAvailable(tab, sessionID)
    return tab
  }
  const [active] = await browser.tabs.query({ active: true, windowId })
  if (!active) throw new Error(`no active tab found in Chrome window ${windowId}`)
  await assertTabAvailable(active, sessionID)
  return active
}

function tabInfo(tab: Browser.tabs.Tab): TabInfo {
  return {
    id: tab.id ?? -1,
    title: tab.title ?? '',
    url: tab.url ?? '',
    active: tab.active ?? false,
    windowId: tab.windowId ?? -1,
  }
}

export function formatTabList(
  tabs: Browser.tabs.Tab[],
  owners?: Map<number, string>,
  sessionID?: string,
): string {
  if (tabs.length === 0) return '(no tabs)'
  return tabs
    .map((t) => {
      const tags: string[] = []
      if (t.active) tags.push('active')
      const owner = t.id != null ? owners?.get(t.id) : undefined
      if (owner) tags.push(owner === sessionID ? 'opened by this session' : 'in use by another session')
      return `- tab ${t.id}${tags.length ? ` (${tags.join(', ')})` : ''}: ${t.title ?? ''} — ${t.url ?? ''}`
    })
    .join('\n')
}

async function activateTab(tab: Browser.tabs.Tab, expectedWindowId?: number): Promise<Browser.tabs.Tab> {
  if (tab.id == null) throw new Error('tab has no id')
  if (expectedWindowId == null) {
    throw new Error('this session is not attached to a Chrome window yet. Click inside the side panel and retry.')
  }
  if (tab.windowId !== expectedWindowId) {
    throw new Error(`tab ${tab.id} is in another Chrome window; this session is scoped to window ${expectedWindowId}`)
  }
  if (tab.active) return tab
  await browser.tabs.update(tab.id, { active: true })
  await sleep(150)
  const fresh = await browser.tabs.get(tab.id).catch(() => null)
  if (!fresh?.active || fresh.windowId !== expectedWindowId) {
    throw new Error(`could not activate tab ${tab.id} in Chrome window ${expectedWindowId} for capture`)
  }
  return fresh
}

/**
 * Capture the visible tab through Chrome's normal screenshot API. This does
 * not attach the debugger, so it does not show the "started debugging" bar or
 * change the page viewport. Full-page captures still use CDP and are opt-in.
 * Chrome allows two captureVisibleTab calls per second, so rapid screenshots
 * are spaced out and the quota error is retried once.
 */
const recentViewportCaptures: number[] = []

function spacingForViewportCapture(): number {
  const now = Date.now()
  while (recentViewportCaptures.length > 0 && now - (recentViewportCaptures[0] as number) > 1050) {
    recentViewportCaptures.shift()
  }
  if (recentViewportCaptures.length >= 2) {
    const oldest = recentViewportCaptures[0] as number
    return Math.max(0, oldest + 1050 - now)
  }
  return 0
}

async function captureViewport(tab: Browser.tabs.Tab, windowId?: number): Promise<string> {
  const fresh = await activateTab(tab, windowId)
  if (windowId == null || fresh.windowId !== windowId) throw new Error('tab has no window')
  for (let attempt = 0; attempt < 2; attempt++) {
    const wait = spacingForViewportCapture()
    if (wait > 0) await sleep(wait)
    const startedAt = Date.now()
    try {
      const dataUrl = await browser.tabs.captureVisibleTab(fresh.windowId, { format: 'png' })
      recentViewportCaptures.push(startedAt)
      const match = /^data:image\/png;base64,(.+)$/.exec(dataUrl)
      if (!match?.[1]) throw new Error('captureVisibleTab returned no PNG data')
      return match[1]
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error)
      if (attempt === 0 && /MAX_CAPTURE_VISIBLE_TAB_CALLS_PER_SECOND/i.test(message)) {
        await sleep(650)
        continue
      }
      throw error
    }
  }
  throw new Error('captureVisibleTab failed after retry')
}

async function sendToContent<T = any>(tabId: number, op: string, params: Record<string, unknown> = {}): Promise<T> {
  const attempt = async (): Promise<T> => {
    const response = (await browser.tabs.sendMessage(tabId, { kind: 'page', op, params })) as
      | { ok: true; result: T }
      | { ok: false; error: string }
      | undefined
    if (!response) throw new Error('no response from page')
    if (!response.ok) throw new Error(response.error)
    return response.result
  }

  try {
    return await attempt()
  } catch (error) {
    const msg = error instanceof Error ? error.message : String(error)
    if (msg.includes('Could not establish connection') || msg.includes('Receiving end does not exist')) {
      // tab was open before the extension loaded/updated — inject on demand, then retry once
      const injected = await ensureContentScript(tabId)
      if (injected) {
        await sleep(100)
        try {
          return await attempt()
        } catch (retryError) {
          throw friendlyContentError(tabId, retryError)
        }
      }
      throw friendlyContentError(tabId, error)
    }
    throw error
  }
}

function friendlyContentError(tabId: number, error: unknown): Error {
  const msg = error instanceof Error ? error.message : String(error)
  if (msg.includes('Could not establish connection') || msg.includes('Receiving end does not exist')) {
    return new Error(
      `the content script can't run in tab ${tabId}. ` +
        'Chrome does not allow scripting on chrome:// pages, the Chrome Web Store and PDF viewers — switch to a normal web page and retry.',
    )
  }
  return error instanceof Error ? error : new Error(msg)
}

async function waitForLoad(tabId: number, timeoutMs = 15000, expectedWindowId?: number): Promise<void> {
  const start = Date.now()
  while (Date.now() - start < timeoutMs) {
    const tab = await browser.tabs.get(tabId).catch(() => null)
    if (!tab) throw new Error(`tab ${tabId} disappeared`)
    if (expectedWindowId != null && tab.windowId !== expectedWindowId) {
      throw new Error(`tab ${tabId} is in another Chrome window; this session is scoped to window ${expectedWindowId}`)
    }
    if (tab.status === 'complete') return
    await sleep(250)
  }
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms))
}

function composeSnapshot(
  tab: Browser.tabs.Tab,
  page: { text: string; truncated: boolean; lineCount: number },
  includeConsole: boolean,
  mode: 'full' | 'roles' = 'full',
): string {
  const sections: string[] = []
  sections.push(`# ${tab.title || '(untitled)'}`)
  sections.push(`URL: ${tab.url ?? ''}`)
  sections.push(`Tab id: ${tab.id}`)
  if (includeConsole) {
    const entries = readConsole(tab.id ?? -1, CONSOLE_TAIL)
    if (entries.length > 0) {
      sections.push('')
      sections.push(`[console — last ${entries.length} of ${readConsole(tab.id ?? -1, 0).length} entries]`)
      sections.push(formatConsole(entries, 12000))
    } else {
      sections.push('')
      sections.push('[console is empty]')
    }
  }
  sections.push('')
  sections.push(mode === 'roles' ? '[page snapshot — roles mode]' : '[page snapshot]')
  sections.push(page.text || '(empty page)')
  if (page.truncated) sections.push('\n(snapshot truncated — page is very large)')
  return sections.join('\n')
}

export interface ScreenshotResult {
  base64: string
  mime: 'image/png'
  tab: TabInfo
  /** Set when annotate=true: labelled elements and their refs. */
  annotation?: string
  /** Set when annotate=true but the overlay could not be drawn. */
  annotationError?: string
}

export interface PdfResult {
  base64: string
  mime: 'application/pdf'
  tab: TabInfo
}

/** Only dialogs that reached CDP (beforeunload, frames) — page JS dialogs are logged by the hook. */
function debuggerDialogNote(tabId: number, sinceTs: number): string {
  const entries = readDialogs(tabId, sinceTs, 10).filter((entry) => entry.via === 'debugger')
  return entries.length > 0 ? `\n[dialogs]\n${formatDialogs(entries)}` : ''
}

/**
 * Run a CDP action with the tab's dialog policy set both in the page hook
 * (data-ocb-dialog) and in the debugger event handler (beforeunload/frames).
 */
async function runWithCdpDialogs<T>(
  tabId: number,
  params: Record<string, any>,
  run: () => Promise<T>,
): Promise<{ result: T; note: string }> {
  const started = Date.now()
  setActiveDialogPolicy(
    tabId,
    params.dialog_policy === 'accept' ? 'accept' : 'dismiss',
    typeof params.dialog_text === 'string' ? params.dialog_text : undefined,
  )
  const pageHook = await sendToContent(tabId, 'dialog_begin', params)
    .then(() => true)
    .catch(() => false)
  let result: T | undefined
  let thrown: unknown
  let failed = false
  try {
    result = await run()
  } catch (error) {
    failed = true
    thrown = error
  }
  let note = ''
  if (pageHook) note += await sendToContent<string>(tabId, 'dialog_end').catch(() => '')
  clearActiveDialogPolicy(tabId)
  note += debuggerDialogNote(tabId, started)
  if (failed) throw thrown
  return { result: result as T, note }
}

function parseCookieUrl(params: Record<string, any>, tabUrl: string | undefined): string {
  const raw = typeof params.url === 'string' && params.url.trim() ? params.url.trim() : (tabUrl ?? '')
  if (!/^https?:\/\//i.test(raw)) {
    throw new Error(
      'cookies need an http(s) URL — pass url explicitly for a non-web or blank tab (only after navigating, tab.url is set).',
    )
  }
  return raw
}

function formatCookieLine(cookie: Browser.cookies.Cookie, includeValues: boolean): string {
  const value = includeValues
    ? `${cookie.value.slice(0, 160)}${cookie.value.length > 160 ? '…' : ''}`
    : `[hidden, ${cookie.value.length} chars]`
  const bits = [`${cookie.name}=${value}`, `${cookie.domain}${cookie.path || '/'}`]
  bits.push(
    cookie.session
      ? 'session'
      : typeof cookie.expirationDate === 'number'
        ? `expires ${new Date(cookie.expirationDate * 1000).toISOString()}`
        : 'persistent',
  )
  if (cookie.httpOnly) bits.push('HttpOnly')
  if (cookie.secure) bits.push('Secure')
  const sameSite = String(cookie.sameSite ?? '')
  if (sameSite && sameSite !== 'unspecified') bits.push(`SameSite=${sameSite.charAt(0).toUpperCase()}${sameSite.slice(1).toLowerCase()}`)
  return `- ${bits.join('; ')}`
}

export async function handleRequest(
  method: string,
  params: Record<string, any> = {},
  context: RequestContext = {},
): Promise<unknown> {
  if (method.startsWith('workflows.')) return handleWorkflowRequest(method, params)

  const tabIdParam: number | undefined = typeof params.tab_id === 'number' ? params.tab_id : undefined
  const windowId = context.windowId
  const readOnly = context.readOnly === true
  const sessionID = context.sessionID
  const resolve = (tabId?: number) => resolveTab(tabId, windowId, sessionID)

  switch (method) {
    case 'ping':
      return 'pong'

    case 'tabs.list': {
      // A session without a window must never be shown another window's tabs.
      if (windowId == null) {
        throw new Error(
          'this session is not attached to a Chrome window yet. Click inside the side panel and retry.',
        )
      }
      const tabs = await browser.tabs.query({ windowId })
      return formatTabList(tabs, await tabOwners(), sessionID)
    }

    case 'tabs.new': {
      if (windowId == null) {
        throw new Error(
          'this session is not attached to a Chrome window yet. Click inside the side panel and retry.',
        )
      }
      const url = typeof params.url === 'string' && params.url ? params.url : 'about:blank'
      if (readOnly && isScriptUrl(url)) readOnlyBlocked('opening a script URL in a new tab')
      const tab = await browser.tabs.create({
        url,
        active: params.active !== false,
        windowId,
      })
      if (tab.id != null) await claimTab(sessionID, tab.id)
      if (tab.id != null && tab.status !== 'complete') await waitForLoad(tab.id, 15000, windowId)
      const fresh = tab.id != null ? await browser.tabs.get(tab.id).catch(() => tab) : tab
      if (fresh.windowId !== windowId) {
        throw new Error(`tab ${fresh.id} moved to another Chrome window; this session is scoped to window ${windowId}`)
      }
      return (
        `opened tab ${fresh.id}: ${fresh.title ?? ''} — ${fresh.url ?? ''}` +
        (sessionID && tab.id != null ? ' (opened by this session)' : '')
      )
    }

    case 'tabs.close': {
      const tab = await resolve(tabIdParam)
      if (tab.id == null) throw new Error('tab has no id')
      forgetTab(tab.id)
      await browser.tabs.remove(tab.id)
      await forgetOwnedTab(tab.id)
      return `closed tab ${tab.id}`
    }

    case 'tabs.activate': {
      const tab = await resolve(tabIdParam)
      if (tab.id == null) throw new Error('tab has no id')
      // Do not raise the window: activating a tab in the agent's window must
      // not pull focus away from the window the user is working in.
      await browser.tabs.update(tab.id, { active: true })
      return `activated tab ${tab.id}: ${tab.title ?? ''}`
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

    case 'agent.reveal': {
      // Stay inside this panel's window: revealing an agent tab must never
      // focus or activate anything in another Chrome window.
      if (windowId == null) throw new Error('this panel has not resolved its Chrome window yet')
      const tabId = agentTabFor(windowId)
      if (tabId == null) throw new Error('the agent is not working on a tab right now')
      const tab = await browser.tabs.get(tabId).catch(() => null)
      if (!tab || tab.id == null) {
        forgetAgentTabInWindow(tabId, windowId)
        throw new Error('the agent tab was closed')
      }
      if (tab.windowId !== windowId) {
        forgetAgentTabInWindow(tabId, windowId)
        throw new Error(`the agent tab is no longer in Chrome window ${windowId}`)
      }
      await browser.tabs.update(tab.id, { active: true })
      await browser.windows.update(windowId, { focused: true }).catch(() => {})
      return `revealed tab ${tab.id}: ${tab.title ?? ''}`
    }

    case 'upload': {
      if (readOnly) readOnlyBlocked('attaching local files to a page')
      const tab = await resolve(tabIdParam)
      if (tab.id == null) throw new Error('tab has no id')
      await markAgentTab(tab.id, windowId)
      const paths = Array.isArray(params.paths) ? params.paths.map((p: unknown) => String(p)) : []
      if (paths.length === 0) throw new Error('paths is required (absolute file paths on this machine)')
      let selector: string
      let isFileInput = true
      if (params.selector) {
        selector = String(params.selector)
      } else {
        const info = await sendToContent<{ selector: string; isFileInput: boolean; accept: string }>(tab.id, 'selector_for', params)
        selector = info.selector
        isFileInput = info.isFileInput
      }
      if (!isFileInput) throw new Error(`target is not a file input (<input type=file>) — got ${selector}`)
      try {
        await ensureAttached(tab.id)
        const probe: any = await browser.debugger.sendCommand({ tabId: tab.id }, 'Runtime.evaluate', {
          expression: `document.querySelector(${JSON.stringify(selector)})`,
        })
        const objectId = probe?.result?.objectId
        if (!objectId) throw new Error(`file input not found for selector ${selector}`)
        await browser.debugger.sendCommand({ tabId: tab.id }, 'DOM.setFileInputFiles', { files: paths, objectId })
      } finally {
        await detachIfEphemeral(tab.id)
      }
      return `attached ${paths.length} file(s) to the file input (${selector}): ${paths.join(', ')}. The page's change event has fired; continue with the next step (e.g. click submit).`
    }

    case 'downloads.list': {
      const limit = typeof params.limit === 'number' ? Math.min(Math.max(params.limit, 1), 50) : 10
      const items = await browser.downloads.search({ limit, orderBy: ['-startTime'] })
      if (items.length === 0) return '(no downloads yet)'
      return items
        .map((d) => {
          const state = d.state === 'in_progress' ? `downloading${d.paused ? ' (paused)' : ''}` : d.state
          return `- ${state}: ${d.filename}  ← ${String(d.url ?? '').slice(0, 100)}`
        })
        .join('\n')
    }

    case 'snapshot': {
      const tab = await resolve(tabIdParam)
      if (tab.id == null) throw new Error('tab has no id')
      await markAgentTab(tab.id, windowId)
      const requested = params.mode === 'roles' ? 'roles' : params.mode === 'diff' ? 'diff' : 'full'
      const contentMode = requested === 'roles' ? 'roles' : 'full'
      const page = await sendToContent<{ text: string; truncated: boolean; lineCount: number; refCount: number }>(
        tab.id,
        'snapshot',
        { mode: contentMode },
      )
      let iframeSection = ''
      if (params.include_iframes === true && requested !== 'diff') {
        try {
          const frames = await sendToContent<Array<{ src: string; x: number; y: number; w: number; h: number }>>(tab.id, 'iframes')
          if (frames.length > 0) {
            try {
              await ensureAttached(tab.id)
              const snaps = await snapshotFrames(tab.id)
              if (snaps.length > 0) {
                const lines: string[] = [
                  '',
                  '[iframes — read via debugger; act with browser_click/type using x,y viewport coordinates]',
                ]
                let printed = 0
                snaps.forEach((frame) => {
                  const outer = frames[frame.index]
                  if (!outer || outer.w <= 0 || outer.h <= 0) return
                  printed++
                  const ox = Math.round(outer.x)
                  const oy = Math.round(outer.y)
                  const size = ` at (${ox}, ${oy}) ${Math.round(outer.w)}×${Math.round(outer.h)}`
                  lines.push(`- iframe ${frame.index}${size}: ${frame.title || frame.url}`)
                  if (frame.text) lines.push(`  text: ${frame.text.slice(0, 400)}`)
                  for (const item of frame.interactive.slice(0, 12)) {
                    lines.push(`  ${item.tag} "${item.name}" @ (${ox + item.x}, ${oy + item.y})`)
                  }
                })
                if (printed > 0) iframeSection = '\n' + lines.join('\n')
              }
            } catch {
              iframeSection = '\n\n[iframes are present but inaccessible — close DevTools on this tab or switch the console engine to debugger]'
            } finally {
              await detachIfEphemeral(tab.id)
            }
          }
        } catch {
          /* frame scan failed */
        }
      }
      const pageBody = page.text + iframeSection
      const dialogEntries = readDialogs(tab.id, undefined, 5)
      const dialogSection =
        dialogEntries.length > 0 ? `\n\n[dialogs — last ${dialogEntries.length}]\n${formatDialogs(dialogEntries)}` : ''
      const now = Date.now()
      const url = tab.url ?? ''

      if (requested === 'diff') {
        const previous = snapshotBaselines.get(tab.id)
        const header = [`# ${tab.title || '(untitled)'}`, `URL: ${url}`, `Tab id: ${tab.id}`].join('\n')
        if (!previous || previous.url !== url || !previous.texts[previous.lastMode]) {
          snapshotBaselines.set(tab.id, { url, ts: now, texts: { full: pageBody }, lastMode: 'full' })
          const why = previous && previous.url !== url ? 'the page navigated' : 'this is the first snapshot for this tab'
          return (
            `${header}\n\n[diff unavailable — ${why}; showing the full snapshot instead]\n\n` +
            `[page snapshot]\n${pageBody || '(empty page)'}${dialogSection}`
          )
        }
        const baseMode = previous.lastMode
        const baseText = previous.texts[baseMode] ?? ''
        const summary = formatSnapshotDiff(baseText, pageBody)
        let consoleNote = ''
        if (params.include_console !== false) {
          const fresh = readConsole(tab.id, 100).filter((entry) => entry.ts > previous.ts)
          if (fresh.length > 0) {
            consoleNote = `\n\n[new console — ${fresh.length} entr${fresh.length === 1 ? 'y' : 'ies'}]\n${formatConsole(fresh.slice(-10), 4000)}`
          }
        }
        previous.texts[baseMode] = pageBody
        previous.ts = now
        return `${header}\n\n${summary.text}${consoleNote}${dialogSection}`
      }

      const body = composeSnapshot(tab, { ...page, text: pageBody }, params.include_console !== false, contentMode)
      const existing = snapshotBaselines.get(tab.id)
      if (existing && existing.url === url) {
        existing.texts[contentMode] = pageBody
        existing.lastMode = contentMode
        existing.ts = now
      } else {
        snapshotBaselines.set(tab.id, { url, ts: now, texts: { [contentMode]: pageBody }, lastMode: contentMode })
      }
      return body + dialogSection
    }

    case 'navigate': {
      const tab = await resolve(tabIdParam)
      if (tab.id == null) throw new Error('tab has no id')
      await markAgentTab(tab.id, windowId)
      let url = String(params.url ?? '').trim()
      if (!url) throw new Error('url is required')
      if (readOnly && !['back', 'forward', 'reload'].includes(url) && isScriptUrl(url)) {
        readOnlyBlocked('navigating to a script URL')
      }
      if (url === 'back') {
        await browser.tabs.goBack(tab.id)
      } else if (url === 'forward') {
        await browser.tabs.goForward(tab.id)
      } else if (url === 'reload') {
        await browser.tabs.reload(tab.id)
      } else {
        if (!/^[a-z][a-z0-9+.-]*:/i.test(url)) url = `https://${url}`
        await browser.tabs.update(tab.id, { url })
      }
      await waitForLoad(tab.id, 15000, windowId)
      const fresh = await browser.tabs.get(tab.id).catch(() => tab)
      if (fresh.windowId !== windowId) {
        throw new Error(`tab ${tab.id} moved to another Chrome window; this session is scoped to window ${windowId}`)
      }
      return `navigated to ${fresh.title ?? ''} — ${fresh.url ?? ''}`
    }

    case 'click': {
      const tab = await resolve(tabIdParam)
      if (tab.id == null) throw new Error('tab has no id')
      await markAgentTab(tab.id, windowId)
      const mods = parseModifierList(params.modifiers)
      const byPoint = typeof params.x === 'number' && typeof params.y === 'number'
      if ((byPoint || mods.names.length > 0) && readOnly) {
        readOnlyBlocked(
          mods.names.length > 0
            ? 'modified clicks, because the target cannot be inspected'
            : 'coordinate clicks, because the target cannot be inspected',
        )
      }
      if (byPoint || mods.names.length > 0) {
        let x = typeof params.x === 'number' ? params.x : 0
        let y = typeof params.y === 'number' ? params.y : 0
        let description = ''
        if (!byPoint) {
          const point = await sendToContent<{ x: number; y: number; description: string }>(tab.id, 'center', params)
          x = point.x
          y = point.y
          description = point.description
        }
        try {
          const { note } = await runWithCdpDialogs(tab.id, params, () => clickPoint(tab.id as number, x, y, mods.mask))
          return `clicked${description ? ` ${description}` : ''} with a real mouse event at viewport (${Math.round(x)}, ${Math.round(y)})${mods.label ? ` (${mods.label})` : ''} — works inside iframes${note}`
        } finally {
          await detachIfEphemeral(tab.id)
        }
      }
      const contentParams = readOnly ? { ...params, read_only: true } : params
      return await sendToContent<string>(tab.id, 'click', contentParams)
    }

    case 'highlight':
    case 'select':
    case 'scroll':
    case 'wait_for': {
      const tab = await resolve(tabIdParam)
      if (tab.id == null) throw new Error('tab has no id')
      await markAgentTab(tab.id, windowId)
      return await sendToContent<string>(tab.id, method, params)
    }

    case 'find': {
      if (!params.query && !params.role) throw new Error('browser_find needs query, role, or both')
      const tab = await resolve(tabIdParam)
      if (tab.id == null) throw new Error('tab has no id')
      await markAgentTab(tab.id, windowId)
      return await sendToContent<string>(tab.id, 'find', {
        query: params.query,
        role: params.role,
        limit: params.limit,
      })
    }

    case 'drag': {
      if (readOnly) readOnlyBlocked('drag-and-drop')
      const tab = await resolve(tabIdParam)
      if (tab.id == null) throw new Error('tab has no id')
      await markAgentTab(tab.id, windowId)
      const pointFor = async (prefix: 'from' | 'to'): Promise<{ x: number; y: number; description: string }> => {
        const px = params[`${prefix}_x`]
        const py = params[`${prefix}_y`]
        if (typeof px === 'number' && typeof py === 'number') {
          return { x: px, y: py, description: `viewport (${Math.round(px)}, ${Math.round(py)})` }
        }
        const target = {
          ref: params[`${prefix}_ref`],
          selector: params[`${prefix}_selector`],
          text: params[`${prefix}_text`],
        }
        if (!target.ref && !target.selector && !target.text) {
          throw new Error(`provide a drag source with from_ref, from_selector, from_text or from_x/from_y`)
        }
        return await sendToContent<{ x: number; y: number; description: string }>(tab.id as number, 'center', target)
      }
      const from = await pointFor('from')
      const to = await pointFor('to')
      const steps = Math.min(Math.max(Math.round(params.steps ?? 10), 2), 40)
      const id = tab.id
      try {
        const { note } = await runWithCdpDialogs(tab.id, params, async () => {
          await ensureAttached(id)
          const send = (type: string, x: number, y: number, extra: Record<string, unknown> = {}) =>
            browser.debugger.sendCommand({ tabId: id }, 'Input.dispatchMouseEvent', {
              type,
              x: Math.round(x),
              y: Math.round(y),
              button: 'left',
              ...extra,
            })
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
      } finally {
        await detachIfEphemeral(id)
      }
    }

    case 'hover': {
      const tab = await resolve(tabIdParam)
      if (tab.id == null) throw new Error('tab has no id')
      await markAgentTab(tab.id, windowId)
      const real = params.real === true
      const byPoint = typeof params.x === 'number' && typeof params.y === 'number'
      if (!real && !byPoint) {
        return await sendToContent<string>(tab.id, 'hover', params)
      }
      let x: number
      let y: number
      let description = ''
      if (byPoint) {
        x = params.x
        y = params.y
      } else {
        const point = await sendToContent<{ x: number; y: number; description: string }>(tab.id, 'center', params)
        x = point.x
        y = point.y
        description = point.description
      }
      try {
        const { note } = await runWithCdpDialogs(tab.id, params, () => hoverPoint(tab.id as number, x, y))
        return `hovered${description ? ` ${description}` : ''} at viewport (${Math.round(x)}, ${Math.round(y)})${note}`
      } finally {
        await detachIfEphemeral(tab.id)
      }
    }

    case 'type': {
      const tab = await resolve(tabIdParam)
      if (tab.id == null) throw new Error('tab has no id')
      if (readOnly && params.submit) readOnlyBlocked('submitting a form')
      await markAgentTab(tab.id, windowId)
      if (typeof params.x === 'number' && typeof params.y === 'number') {
        const text = String(params.text ?? '')
        const clear = params.clear !== false
        const id = tab.id
        try {
          const { note } = await runWithCdpDialogs(tab.id, params, async () => {
            await clickPoint(id, params.x, params.y)
            await sleep(50)
            if (clear) await selectAllAtFocus(id)
            await insertTextAtFocus(id, text)
            if (params.submit) {
              await sleep(50)
              await pressKeyCdp(id, 'Enter')
            }
          })
          return (
            `clicked at viewport (${Math.round(params.x)}, ${Math.round(params.y)}) and ` +
            `${clear ? 'replaced the field content with' : 'typed'} ${JSON.stringify(text.slice(0, 80))}` +
            `${params.submit ? ' then pressed Enter' : ''} — works inside iframes${note}`
          )
        } finally {
          await detachIfEphemeral(id)
        }
      }
      return await sendToContent<string>(tab.id, method, params)
    }

    case 'press': {
      const tab = await resolve(tabIdParam)
      if (tab.id == null) throw new Error('tab has no id')
      const rawKey = String(params.key ?? 'Enter')
      const combo = parseKeyCombo(rawKey, params.modifiers)
      if (readOnly && (combo.key === 'Enter' || combo.key === ' ')) {
        readOnlyBlocked(`pressing ${JSON.stringify(combo.key)}, because it can submit or activate a control`)
      }
      await markAgentTab(tab.id, windowId)
      const byPoint = typeof params.x === 'number' && typeof params.y === 'number'
      const useCdp = params.real === true || combo.mask !== 0 || byPoint
      if (!useCdp) {
        return await sendToContent<string>(tab.id, 'press', params)
      }
      let focusMessage = ''
      if (!byPoint && (params.ref || params.selector || params.text)) {
        focusMessage = ` on ${await sendToContent<string>(tab.id, 'focus', params)}`
      }
      const id = tab.id
      try {
        const { note } = await runWithCdpDialogs(tab.id, params, async () => {
          if (byPoint) {
            await clickPoint(id, params.x, params.y)
            await sleep(50)
          }
          await pressKeyCdp(id, combo.key, combo.mask, combo.modifiers)
        })
        if (byPoint) {
          return `pressed "${combo.label}" after clicking at viewport (${Math.round(params.x)}, ${Math.round(params.y)}) — works inside iframes${note}`
        }
        return `pressed "${combo.label}"${focusMessage}${note}`
      } finally {
        await detachIfEphemeral(id)
      }
    }

    case 'console.read': {
      const tab = await resolve(tabIdParam)
      if (tab.id == null) throw new Error('tab has no id')
      let warning: string | null = null
      if ((await settings.consoleEngine.getValue()) === 'debugger' && !isAttached(tab.id)) {
        try {
          await ensureAttached(tab.id)
        } catch (error) {
          warning = `(could not attach debugger: ${errorText(error)})`
        }
      }
      if (params.clear) clearConsole(tab.id)
      const entries = readConsole(tab.id, typeof params.limit === 'number' ? params.limit : 100)
      const header = warning ? `${warning}\n` : ''
      return header + formatConsole(entries)
    }

    case 'console.clear': {
      const tab = await resolve(tabIdParam)
      if (tab.id == null) throw new Error('tab has no id')
      clearConsole(tab.id)
      await sendToContent(tab.id, 'clear_hook').catch(() => {})
      return 'console buffer cleared'
    }

    case 'console.exec': {
      if (readOnly) readOnlyBlocked('executing JavaScript')
      const tab = await resolve(tabIdParam)
      if (tab.id == null) throw new Error('tab has no id')
      const expression = String(params.expression ?? '')
      if (!expression) throw new Error('expression is required')
      await markAgentTab(tab.id, windowId)

      // Agent-supplied JavaScript is only ever executed through the Debugger
      // API (Runtime.evaluate). This is the documented MV3 exemption for
      // remote logic; never fall back to eval() in a content script.
      let result: { text: string; isError: boolean }
      let note = ''
      try {
        const outcome = await runWithCdpDialogs(tab.id, params, () => evaluate(tab.id as number, expression, 12000))
        result = outcome.result
        note = outcome.note
      } catch (error) {
        throw new Error(
          `console.exec failed: ${errorText(error)}. Close DevTools for this tab (the debugger cannot attach while it is open) and retry.`,
        )
      } finally {
        await detachIfEphemeral(tab.id)
      }
      const prefix = result.isError ? '[console error] ' : ''
      // mirror the evaluation into the console buffer so it shows up in reads
      pushConsole(tab.id, {
        level: result.isError ? 'error' : 'log',
        text: `> ${expression}\n${result.text}`.slice(0, 4000),
        ts: Date.now(),
        source: 'console',
      } satisfies ConsoleEntry)
      return prefix + result.text + note
    }

    case 'js': {
      if (readOnly) readOnlyBlocked('executing JavaScript')
      const tab = await resolve(tabIdParam)
      if (tab.id == null) throw new Error('tab has no id')
      const code = String(params.code ?? '')
      if (!code.trim()) throw new Error('code is required (or pass helper to run a saved helper)')
      await markAgentTab(tab.id, windowId)
      let result: { text: string; isError: boolean }
      let note = ''
      try {
        const outcome = await runWithCdpDialogs(tab.id, params, () => evaluate(tab.id as number, code, 20000))
        result = outcome.result
        note = outcome.note
      } catch (error) {
        throw new Error(
          `js failed: ${errorText(error)}. Close DevTools for this tab (the debugger cannot attach while it is open) and retry.`,
        )
      } finally {
        await detachIfEphemeral(tab.id)
      }
      return `${result.isError ? '[js error] ' : ''}${result.text}${note}`
    }

    case 'network.list': {
      const tab = await resolve(tabIdParam)
      if (tab.id == null) throw new Error('tab has no id')
      const filter = {
        limit: typeof params.limit === 'number' ? params.limit : 20,
        url_contains: typeof params.filter === 'string' ? params.filter : undefined,
        only_errors: params.only_errors === true,
      }
      const { entries, total } = readNetwork(tab.id, filter)
      const recorded = readNetwork(tab.id, { limit: 100 }).total
      return formatNetworkList(entries, total, recorded)
    }

    case 'network.body': {
      const tab = await resolve(tabIdParam)
      if (tab.id == null) throw new Error('tab has no id')
      const id = typeof params.id === 'number' ? params.id : Number(params.id)
      if (!Number.isFinite(id)) throw new Error('id is required (the number from browser_network action=list)')
      return formatNetworkBody(getNetworkEntry(tab.id, id), id)
    }

    case 'network.clear': {
      const tab = await resolve(tabIdParam)
      if (tab.id == null) throw new Error('tab has no id')
      clearNetwork(tab.id)
      return 'network log cleared'
    }

    case 'storage': {
      const action = String(params.action ?? '')
      const includeValues = params.include_values === true
      const limit = Math.min(Math.max(Math.round(params.limit ?? 100), 1), 500)
      if (action === 'cookies' || action === 'clear_cookies') {
        let url = ''
        if (typeof params.url === 'string' && params.url.trim()) url = params.url.trim()
        else if (!/^https?:\/\//i.test(params.url ?? '')) {
          const tab = await resolve(tabIdParam)
          url = parseCookieUrl(params, tab.url)
        }
        if (!/^https?:\/\//i.test(url)) url = parseCookieUrl(params, url)
        const nameFilter = typeof params.name === 'string' && params.name ? params.name : undefined
        if (action === 'clear_cookies') {
          if (readOnly) readOnlyBlocked('clearing cookies')
          const cookies = (await browser.cookies.getAll({ url })).filter((cookie) => !nameFilter || cookie.name === nameFilter)
          let removed = 0
          for (const cookie of cookies) {
            const host = cookie.domain.replace(/^\./, '')
            const removeUrl = `${cookie.secure ? 'https' : 'http'}://${host}${cookie.path || '/'}`
            try {
              await browser.cookies.remove({
                url: removeUrl,
                name: cookie.name,
                ...(cookie.storeId ? { storeId: cookie.storeId } : {}),
              } as any)
              removed++
            } catch {
              /* cookie already gone or partition rule */
            }
          }
          return removed > 0
            ? `cleared ${removed} cookie${removed === 1 ? '' : 's'} for ${url}${nameFilter ? ` named ${JSON.stringify(nameFilter)}` : ''}`
            : `no cookies matched for ${url}${nameFilter ? ` named ${JSON.stringify(nameFilter)}` : ''}`
        }
        const cookies = (await browser.cookies.getAll({ url })).filter((cookie) => !nameFilter || cookie.name === nameFilter)
        if (cookies.length === 0) {
          return `no cookies for ${url}${nameFilter ? ` named ${JSON.stringify(nameFilter)}` : ''}`
        }
        const shown = cookies.slice(0, limit)
        return [
          `cookies for ${url} — ${cookies.length}${cookies.length > shown.length ? ` (showing ${shown.length})` : ''}${
            includeValues ? '' : ' (values hidden — pass include_values=true to reveal)'
          }:`,
          ...shown.map((cookie) => formatCookieLine(cookie, includeValues)),
        ].join('\n')
      }
      const storageActions = ['local_storage', 'session_storage', 'clear_local_storage', 'clear_session_storage']
      if (storageActions.includes(action)) {
        const isSession = action.includes('session')
        const clearing = action.startsWith('clear_')
        if (clearing && readOnly) readOnlyBlocked(`clearing ${isSession ? 'sessionStorage' : 'localStorage'}`)
        const tab = await resolve(tabIdParam)
        if (tab.id == null) throw new Error('tab has no id')
        await markAgentTab(tab.id, windowId)
        return await sendToContent<string>(tab.id, clearing ? 'storage_clear' : 'storage_list', {
          storage: isSession ? 'session' : 'local',
          prefix: typeof params.prefix === 'string' ? params.prefix : undefined,
          include_values: includeValues,
          limit,
        })
      }
      throw new Error(
        'unknown storage action — use cookies, clear_cookies, local_storage, clear_local_storage, session_storage or clear_session_storage',
      )
    }

    case 'device': {
      const tab = await resolve(tabIdParam)
      if (tab.id == null) throw new Error('tab has no id')
      await markAgentTab(tab.id, windowId)
      if (params.action === 'reset') {
        if (isAttached(tab.id)) {
          await browser.debugger.sendCommand({ tabId: tab.id }, 'Emulation.clearDeviceMetricsOverride').catch(() => {})
        }
        unpinDebugger(tab.id)
        await detachIfEphemeral(tab.id)
        return `device emulation reset for tab ${tab.id}`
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
      try {
        await ensureAttached(tab.id)
        await browser.debugger.sendCommand({ tabId: tab.id }, 'Emulation.setDeviceMetricsOverride', {
          width: Math.round(width),
          height: Math.round(height),
          deviceScaleFactor: dsf,
          mobile,
          screenWidth: Math.round(width),
          screenHeight: Math.round(height),
        })
        pinDebugger(tab.id)
      } catch (error) {
        throw new Error(`could not emulate device: ${errorText(error)}. Close DevTools for this tab and retry.`)
      }
      return (
        `emulating a ${Math.round(width)}×${Math.round(height)} viewport${mobile ? ' (mobile)' : ''}` +
        `${dsf !== 1 ? ` at ${dsf}x scale` : ''} on tab ${tab.id}. ` +
        'The debugger stays attached until browser_device action=reset, the tab closes, or the console engine changes.'
      )
    }

    case 'pdf': {
      const tab = await resolve(tabIdParam)
      if (tab.id == null) throw new Error('tab has no id')
      await markAgentTab(tab.id, windowId)
      const scale = typeof params.scale === 'number' ? params.scale : undefined
      if (scale != null && (!Number.isFinite(scale) || scale < 0.1 || scale > 2)) {
        throw new Error('scale must be between 0.1 and 2')
      }
      const paperWidth = typeof params.paper_width === 'number' ? params.paper_width : undefined
      const paperHeight = typeof params.paper_height === 'number' ? params.paper_height : undefined
      for (const [label, value] of [['paper_width', paperWidth], ['paper_height', paperHeight]] as const) {
        if (value != null && (!Number.isFinite(value) || value < 1 || value > 30)) {
          throw new Error(`${label} must be between 1 and 30 inches`)
        }
      }
      try {
        const base64 = await printToPdf(tab.id, {
          landscape: params.landscape === true,
          printBackground: params.print_background !== false,
          ...(scale != null ? { scale } : {}),
          ...(paperWidth != null ? { paperWidth } : {}),
          ...(paperHeight != null ? { paperHeight } : {}),
        })
        const fresh = await browser.tabs.get(tab.id).catch(() => tab)
        return { base64, mime: 'application/pdf', tab: tabInfo(fresh) } satisfies PdfResult
      } catch (error) {
        throw new Error(`PDF export failed: ${errorText(error)}. Close DevTools for this tab and retry.`)
      } finally {
        await detachIfEphemeral(tab.id)
      }
    }

    case 'screenshot': {
      const tab = await resolve(tabIdParam)
      if (tab.id == null) throw new Error('tab has no id')
      await markAgentTab(tab.id, windowId)
      // Automatic page context always uses the debugger-free viewport path,
      // even if an older client sends full_page:true.
      const fullPage = params.full_page === true && params.context_only !== true
      const annotate = params.annotate === true && params.context_only !== true
      let annotation: { count: number; labels: string[] } | null = null
      let annotationError = ''
      if (annotate) {
        try {
          const raw = await sendToContent<string>(tab.id, 'annotate')
          annotation = JSON.parse(raw)
        } catch (error) {
          annotationError = errorText(error)
        }
      }
      try {
        if (!fullPage && !isPinned(tab.id)) {
          try {
            const base64 = await captureViewport(tab, windowId)
            const fresh = await browser.tabs.get(tab.id).catch(() => tab)
            if (fresh.windowId !== windowId) {
              throw new Error(`tab ${tab.id} moved to another Chrome window; this session is scoped to window ${windowId}`)
            }
            return makeScreenshotResult(base64, fresh, annotation, annotationError)
          } catch (error) {
            throw new Error(
              `viewport screenshot failed: ${errorText(error)}. ` +
                'Keep the tab window visible, or use full_page=true (which briefly attaches the debugger).',
            )
          }
        }
        let fresh: Browser.tabs.Tab
        try {
          fresh = await activateTab(tab, windowId)
        } catch {
          fresh = await browser.tabs.get(tab.id).catch(() => tab)
          if (fresh.windowId !== windowId) {
            throw new Error(`tab ${tab.id} moved to another Chrome window; this session is scoped to window ${windowId}`)
          }
        }
        if (fresh.id == null) throw new Error('tab has no id')
        if (fresh.windowId !== windowId) {
          throw new Error(`tab ${fresh.id} moved to another Chrome window; this session is scoped to window ${windowId}`)
        }
        try {
          const base64 = await debuggerScreenshot(fresh.id, fullPage)
          return makeScreenshotResult(base64, fresh, annotation, annotationError)
        } catch (error) {
          throw new Error(
            `full-page screenshot failed: ${errorText(error)}. Close DevTools for this tab and retry.`,
          )
        } finally {
          await detachIfEphemeral(fresh.id)
        }
      } finally {
        if (annotate) await sendToContent(tab.id, 'clear_annotation').catch(() => {})
      }
    }

    default:
      throw new Error(`unknown method: ${method}`)
  }
}

function makeScreenshotResult(
  base64: string,
  tab: Browser.tabs.Tab,
  annotation: { count: number; labels: string[] } | null,
  annotationError: string,
): ScreenshotResult {
  const result: ScreenshotResult = { base64, mime: 'image/png', tab: tabInfo(tab) }
  if (annotation) {
    const labels = annotation.labels.slice(0, 60)
    result.annotation =
      `annotated ${annotation.count} interactive element(s) with their refs: ${labels.join(', ')}` +
      (annotation.labels.length > labels.length ? ` … (+${annotation.labels.length - labels.length} more)` : '')
  }
  if (annotationError) result.annotationError = `annotation unavailable: ${annotationError}`
  return result
}
