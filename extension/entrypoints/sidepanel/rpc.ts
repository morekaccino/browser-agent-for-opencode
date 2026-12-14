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

/** The window id resolved so far, or a fresh answer when this panel has focus. */
export async function getWindowId(): Promise<number | null> {
  if (currentWindowId != null) return currentWindowId
  return refreshWindowId()
}

/** Call a method on the background service worker (single source of module state). */
export async function callBackground<T>(method: string, params: Record<string, unknown> = {}): Promise<T> {
  const windowId = await getWindowId()
  const response = (await browser.runtime.sendMessage({
    kind: 'internal',
    method,
    params,
    ...(windowId != null ? { windowId } : {}),
  })) as { ok: true; result: T } | { ok: false; error: string } | undefined
  if (!response) throw new Error('no response from the background worker')
  if (!response.ok) throw new Error(response.error)
  return response.result
}

export { bridgeStatusItem }
export type { BridgeStatus }
