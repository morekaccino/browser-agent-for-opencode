import { storage } from 'wxt/utils/storage'

/**
 * Tabs opened by an agent session are owned by that session until it finishes
 * or releases them. Two opencode sessions sharing a Chrome window then cannot
 * steer each other's tabs. Session storage clears with the browser; ownership
 * is only a coordination lock, never a promise that a tab stays open.
 */
const ownedTabsItem = storage.defineItem<Record<string, number[]>>('session:ownedTabs', {
  fallback: {},
})

let chain: Promise<unknown> = Promise.resolve()

function withLock<T>(fn: () => Promise<T>): Promise<T> {
  const result = chain.then(fn, fn)
  chain = result.then(
    () => undefined,
    () => undefined,
  )
  return result
}

async function readMap(): Promise<Record<string, number[]>> {
  const map = await ownedTabsItem.getValue().catch((): Record<string, number[]> => ({}))
  return map && typeof map === 'object' ? map : {}
}

export async function claimTab(sessionID: string | undefined, tabId: number | undefined): Promise<void> {
  if (!sessionID || tabId == null || !Number.isInteger(tabId)) return
  await withLock(async () => {
    const map = await readMap()
    for (const [owner, tabs] of Object.entries(map)) {
      if (owner !== sessionID && tabs.includes(tabId)) tabs.splice(tabs.indexOf(tabId), 1)
    }
    const own = map[sessionID] ?? []
    if (!own.includes(tabId)) own.push(tabId)
    map[sessionID] = own
    await ownedTabsItem.setValue(map).catch(() => {})
  }).catch(() => {})
}

export async function releaseTab(sessionID: string, tabId: number): Promise<boolean> {
  return withLock(async () => {
    const map = await readMap()
    const own = map[sessionID]
    if (!own?.includes(tabId)) return false
    own.splice(own.indexOf(tabId), 1)
    if (own.length === 0) delete map[sessionID]
    await ownedTabsItem.setValue(map).catch(() => {})
    return true
  })
}

export async function releaseSessionTabs(sessionID: string | undefined): Promise<number[]> {
  if (!sessionID) return []
  return withLock(async () => {
    const map = await readMap()
    const released = map[sessionID] ?? []
    if (!released.length) return []
    delete map[sessionID]
    await ownedTabsItem.setValue(map).catch(() => {})
    return [...released]
  })
}

export async function forgetOwnedTab(tabId: number): Promise<void> {
  await withLock(async () => {
    const map = await readMap()
    let changed = false
    for (const [owner, tabs] of Object.entries(map)) {
      const index = tabs.indexOf(tabId)
      if (index < 0) continue
      tabs.splice(index, 1)
      changed = true
      if (tabs.length === 0) delete map[owner]
    }
    if (changed) await ownedTabsItem.setValue(map).catch(() => {})
  }).catch(() => {})
}

export async function ownerOfTab(tabId: number): Promise<string | undefined> {
  const map = await readMap()
  for (const [owner, tabs] of Object.entries(map)) {
    if (tabs.includes(tabId)) return owner
  }
  return undefined
}

export async function tabOwners(): Promise<Map<number, string>> {
  const map = await readMap()
  const owners = new Map<number, string>()
  for (const [owner, tabs] of Object.entries(map)) {
    for (const tabId of tabs) owners.set(tabId, owner)
  }
  return owners
}

export async function ownedTabIds(sessionID: string | undefined): Promise<number[]> {
  if (!sessionID) return []
  const map = await readMap()
  return [...(map[sessionID] ?? [])]
}
