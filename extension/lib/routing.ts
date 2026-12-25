import { browser } from 'wxt/browser'
import { storage } from 'wxt/utils/storage'

/**
 * Session <-> Chrome window bindings.
 *
 * A side panel owns one window. When it switches opencode sessions it binds
 * the new session to its window, so bridge tool calls from that session know
 * which window to act on. Sessions with no side panel (scheduled workflows,
 * desktop-app sessions) get an automation window instead of the user's focus.
 *
 * All writes go through the background service worker, so two side panels
 * cannot race and steal each other's session.
 */
const sessionWindowsItem = storage.defineItem<Record<string, number>>('session:sessionWindows', {
  fallback: {},
})
const windowSessionsItem = storage.defineItem<Record<string, string>>('session:windowSessions', {
  fallback: {},
})

let chain: Promise<unknown> = Promise.resolve()

/** Serialize read-modify-write updates inside the background service worker. */
function withLock<T>(fn: () => Promise<T>): Promise<T> {
  const result = chain.then(fn, fn)
  chain = result.then(
    () => undefined,
    () => undefined,
  )
  return result
}

async function readMaps(): Promise<[Record<string, number>, Record<string, string>]> {
  return Promise.all([
    sessionWindowsItem.getValue().catch((): Record<string, number> => ({})),
    windowSessionsItem.getValue().catch((): Record<string, string> => ({})),
  ])
}

/**
 * True when the Chrome window still exists. If Chrome cannot answer, return
 * true: callers fail closed and never treat an unreadable binding as released.
 */
export async function isWindowAlive(windowId: number): Promise<boolean> {
  if (!Number.isInteger(windowId)) return false
  try {
    const windows = await browser.windows.getAll()
    if (!Array.isArray(windows) || windows.length === 0) return true
    return windows.some((win) => win.id === windowId)
  } catch {
    return true
  }
}

/**
 * Bind a session to one Chrome window. Returns false while a different live
 * window owns it. Sessions never move between live windows.
 */
export async function bindSessionWindow(sessionID: string, windowId: number): Promise<boolean> {
  if (!sessionID || !Number.isInteger(windowId)) return false
  return withLock(async () => {
    const [sessionWindows, windowSessions] = await readMaps()
    // Fail closed: never bind a session to a window Chrome cannot confirm.
    if (!(await isWindowAlive(windowId))) return false

    const previousWindow = sessionWindows[sessionID]
    if (previousWindow != null && previousWindow !== windowId) {
      // Fail closed: a closed window releases the session, an unreadable
      // window list never lets a second window steal it.
      if (await isWindowAlive(previousWindow)) return false
      if (windowSessions[String(previousWindow)] === sessionID) delete windowSessions[String(previousWindow)]
    }

    // Keep old sessions owned by this window so other windows cannot see them.
    sessionWindows[sessionID] = windowId
    windowSessions[String(windowId)] = sessionID

    await Promise.all([
      sessionWindowsItem.setValue(sessionWindows).catch(() => {}),
      windowSessionsItem.setValue(windowSessions).catch(() => {}),
    ])
    return true
  })
}

/** Notify when the session-to-window ownership maps change. */
export function watchSessionWindows(listener: () => void): () => void {
  const stopSessionWindows = sessionWindowsItem.watch(() => listener())
  const stopWindowSessions = windowSessionsItem.watch(() => listener())
  return () => {
    stopSessionWindows()
    stopWindowSessions()
  }
}

export async function windowForSession(sessionID?: string): Promise<number | undefined> {
  if (!sessionID) return undefined
  const map = await sessionWindowsItem.getValue().catch((): Record<string, number> => ({}))
  const windowId = map[sessionID]
  return typeof windowId === 'number' ? windowId : undefined
}

export async function sessionForWindow(windowId?: number | null): Promise<string | undefined> {
  if (windowId == null) return undefined
  const map = await windowSessionsItem.getValue().catch((): Record<string, string> => ({}))
  return map[String(windowId)] || undefined
}

/** True when this session is still owned by a different, live Chrome window. */
export async function sessionOwnedByOtherWindow(sessionID: string, windowId: number): Promise<boolean> {
  const bound = await windowForSession(sessionID)
  if (bound == null || bound === windowId) return false
  return isWindowAlive(bound)
}

/** Sessions already owned by a different live window; a new panel skips these. */
export async function sessionsBoundToOtherWindows(windowId: number): Promise<Set<string>> {
  const [map, windows] = await Promise.all([
    sessionWindowsItem.getValue().catch((): Record<string, number> => ({})),
    browser.windows.getAll().catch(() => null),
  ])
  // If the window list is unavailable or empty, fail closed and treat every
  // other bound session as taken rather than risk stealing one.
  const live =
    Array.isArray(windows) && windows.length > 0
      ? new Set(windows.map((win) => win.id).filter((id): id is number => id != null))
      : null
  return new Set(
    Object.entries(map)
      .filter(([, boundWindow]) => boundWindow !== windowId && (live == null || live.has(boundWindow)))
      .map(([sessionID]) => sessionID),
  )
}

export async function forgetSession(sessionID: string): Promise<void> {
  await withLock(async () => {
    const [sessionWindows, windowSessions] = await readMaps()
    const windowId = sessionWindows[sessionID]
    if (windowId != null && windowSessions[String(windowId)] === sessionID) {
      delete windowSessions[String(windowId)]
    }
    delete sessionWindows[sessionID]
    await Promise.all([
      sessionWindowsItem.setValue(sessionWindows).catch(() => {}),
      windowSessionsItem.setValue(windowSessions).catch(() => {}),
    ])
  })
}

export async function forgetWindow(windowId: number): Promise<void> {
  await withLock(async () => {
    const [sessionWindows, windowSessions] = await readMaps()
    delete windowSessions[String(windowId)]
    for (const [sessionID, boundWindow] of Object.entries(sessionWindows)) {
      if (boundWindow === windowId) delete sessionWindows[sessionID]
    }
    await Promise.all([
      sessionWindowsItem.setValue(sessionWindows).catch(() => {}),
      windowSessionsItem.setValue(windowSessions).catch(() => {}),
    ])
  })
}
