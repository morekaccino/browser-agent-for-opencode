import { browser } from 'wxt/browser'
import type { BridgeStatus } from '../../lib/protocol'
import { bridgeStatusItem } from '../../lib/settings'

let currentWindowId: number | null = null
let pending: Promise<number | null> | null = null

/**
 * The Chrome window hosting this side panel.
 *
 * A side panel can stay open while another window has focus, and in affected
 * Chrome versions windows.getCurrent() / tabs.query({ currentWindow: true })
 * answer with the last-focused window instead of the host window. Only trust
 * the answer while this panel document itself has focus; the last-focused
 * window is then the one that hosts the panel.
 */
export async function refreshWindowId(): Promise<number | null> {
  if (typeof document === 'undefined' || !document.hasFocus()) return currentWindowId
  if (pending) return pending
  pending = (async () => {
    try {
      const win = await browser.windows.getLastFocused()
      if (win.id != null) currentWindowId = win.id
    } catch {
      /* no window yet */
    }
    return currentWindowId
  })()
  try {
    return await pending
  } finally {
    pending = null
  }
}

/**
 * The window id resolved so far. While this panel has focus, always ask Chrome
 * again: a cached id must not outlive a focus change between two windows.
 */
export async function getWindowId(): Promise<number | null> {
  return refreshWindowId()
}

/**
 * Call a method on the background service worker (single source of module state).
 * Pass the action's windowId when it is already resolved so a focus change mid-action
 * cannot redirect the call to another window.
 */
export async function callBackground<T>(
  method: string,
  params: Record<string, unknown> = {},
  windowId?: number | null,
): Promise<T> {
  const targetWindowId = windowId === undefined ? await getWindowId() : windowId
  const response = (await browser.runtime.sendMessage({
    kind: 'internal',
    method,
    params,
    ...(targetWindowId != null ? { windowId: targetWindowId } : {}),
  })) as { ok: true; result: T } | { ok: false; error: string } | undefined
  if (!response) throw new Error('no response from the background worker')
  if (!response.ok) throw new Error(response.error)
  return response.result
}

export { bridgeStatusItem }
export type { BridgeStatus }
