import { browser } from 'wxt/browser'
import { forgetAutomationWindow } from '../lib/automation-windows'
import { ensureBridgeConnected, initBridge, restartBridge } from '../lib/bridge'
import { clearConsole, pushConsole } from '../lib/console-buffer'
import { detachAll, initDebugger, isAttached } from '../lib/debugger'
import { clearDialogs, pushDialog } from '../lib/dialog-buffer'
import { forgetAgentWindow, forgetTab, handleRequest } from '../lib/handlers'
import { clearNetwork, pushNetwork } from '../lib/network-buffer'
import { bindSessionWindow, forgetSession, forgetWindow, isWindowAlive, windowForSession } from '../lib/routing'
import { healOpenTabs } from '../lib/inject'
import type { ConsoleEntry } from '../lib/protocol'
import { settings } from '../lib/settings'
import { forgetOwnedTab } from '../lib/tab-ownership'
import { initWorkflowRunner } from '../lib/workflows/runner'

export default defineBackground(() => {
  initDebugger()
  initBridge()
  initWorkflowRunner()

  // Clicking the toolbar icon opens the side panel.
  try {
    void browser.sidePanel?.setPanelBehavior?.({ openPanelOnActionClick: true })?.catch?.(() => {})
  } catch {
    /* older Chrome */
  }

  // Clicking a chat-finished notification brings that window forward again.
  browser.notifications?.onClicked?.addListener((id) => {
    if (!id.startsWith('chat-')) return
    const windowId = Number(id.split('-')[1])
    try {
      void browser.notifications?.clear?.(id)
    } catch {
      /* ignore */
    }
    if (Number.isInteger(windowId)) {
      void browser.windows.update(windowId, { focused: true }).catch(() => {})
    }
  })

  browser.runtime.onMessage.addListener((message: unknown, sender, sendResponse) => {
    const msg = message as {
      kind?: string
      method?: string
      params?: Record<string, unknown>
      windowId?: number
      entry?: ConsoleEntry
    }
    if (!msg || typeof msg !== 'object') return undefined

    // console entries relayed from content scripts (hook mode)
    if (msg.kind === 'console') {
      const tabId = sender.tab?.id
      if (tabId != null && msg.entry && !isAttached(tabId)) {
        pushConsole(tabId, msg.entry)
      }
      return undefined
    }

    // fetch/XHR entries relayed from the MAIN-world hook
    if (msg.kind === 'network') {
      const tabId = sender.tab?.id
      if (tabId != null && msg.entry) pushNetwork(tabId, msg.entry as any)
      return undefined
    }

    // alert/confirm/prompt entries relayed from the MAIN-world hook
    if (msg.kind === 'dialog') {
      const tabId = sender.tab?.id
      if (tabId != null && msg.entry) pushDialog(tabId, msg.entry as any)
      return undefined
    }

    // internal calls from the side panel (single module state lives here in the SW)
    if (msg.kind === 'internal' && typeof msg.method === 'string') {
      const method = msg.method
      void (async () => {
        try {
          // Only this extension's own pages may call internal methods. Content
          // scripts and web pages can never target another Chrome window.
          const extensionBase = browser.runtime.getURL('')
          const senderUrl = typeof sender?.url === 'string' ? sender.url : ''
          if (sender?.id !== browser.runtime.id || !senderUrl.startsWith(extensionBase)) {
            sendResponse({ ok: false, error: 'internal messages are only accepted from extension pages' })
            return
          }
          if (msg.windowId !== undefined && (typeof msg.windowId !== 'number' || !Number.isInteger(msg.windowId))) {
            sendResponse({ ok: false, error: 'windowId must be an integer Chrome window id' })
            return
          }
          // A panel supplies its resolved window. Extension pages in a tab may
          // omit it; then the tab's own window is the only possible target.
          let windowId = typeof msg.windowId === 'number' ? msg.windowId : undefined
          if (windowId == null && typeof sender.tab?.windowId === 'number') windowId = sender.tab.windowId

          if (method === 'bridge.reconnect') {
            restartBridge()
            sendResponse({ ok: true, result: 'reconnecting' })
            return
          }
          if (method === 'session.bind' || method === 'session.forget') {
            const sessionID = typeof msg.params?.sessionID === 'string' ? msg.params.sessionID : ''
            if (method === 'session.bind') {
              // Only the background worker resolves bindings, so concurrent
              // side panels cannot race and steal one session from each other.
              if (!sessionID || windowId == null) {
                sendResponse({ ok: true, result: false })
                return
              }
              const win = await browser.windows.get(windowId).catch(() => null)
              const bound = win?.id != null ? await bindSessionWindow(sessionID, windowId) : false
              sendResponse({ ok: true, result: bound })
              return
            }
            if (!sessionID) {
              sendResponse({ ok: true, result: true })
              return
            }
            // Another live window's session cannot be unbound from here.
            const owner = await windowForSession(sessionID)
            if (owner != null && owner !== windowId && (await isWindowAlive(owner))) {
              sendResponse({ ok: true, result: false })
              return
            }
            await forgetSession(sessionID)
            sendResponse({ ok: true, result: true })
            return
          }
          if (windowId != null) {
            const win = await browser.windows.get(windowId).catch(() => null)
            if (win?.id == null) {
              sendResponse({ ok: false, error: `Chrome window ${windowId} is no longer available` })
              return
            }
          }
          const context = windowId != null ? { windowId } : {}
          const result = await handleRequest(method, msg.params ?? {}, context)
          sendResponse({ ok: true, result })
        } catch (error) {
          sendResponse({ ok: false, error: error instanceof Error ? error.message : String(error) })
        }
      })()
      return true
    }

    return undefined
  })

  browser.tabs.onRemoved.addListener((tabId) => {
    clearConsole(tabId)
    clearNetwork(tabId)
    clearDialogs(tabId)
    forgetTab(tabId)
    void forgetOwnedTab(tabId)
  })

  // A tab dragged or moved to another window stops being this window's agent
  // tab. Drop its per-window state before it can be revealed or followed there.
  browser.tabs.onDetached.addListener((tabId) => {
    forgetTab(tabId)
  })

  browser.windows.onRemoved.addListener((windowId) => {
    forgetAgentWindow(windowId)
    void forgetAutomationWindow(windowId)
    void forgetWindow(windowId)
  })

  browser.tabs.onUpdated.addListener((tabId, changeInfo) => {
    if (changeInfo.status === 'loading') {
      clearConsole(tabId)
      clearNetwork(tabId)
      clearDialogs(tabId)
    }
  })

  settings.consoleEngine.watch((engine) => {
    if (engine === 'hook') void detachAll()
  })

  // Keep retrying the bridge connection even after the service worker was suspended
  // (e.g. Chrome opened long before the opencode plugin started listening).
  browser.alarms.create('bridge-tick', { periodInMinutes: 0.5 }).catch(() => {})
  browser.alarms.onAlarm.addListener((alarm) => {
    if (alarm.name === 'bridge-tick') ensureBridgeConnected()
  })

  // Tabs open before an install/update never get content scripts back-filled by Chrome —
  // inject them so the agent can act immediately without reloading tabs.
  browser.runtime.onInstalled.addListener(() => {
    void healOpenTabs()
  })
})
