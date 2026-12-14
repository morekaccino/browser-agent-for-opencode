import { useEffect, useState } from 'react'
import { browser } from 'wxt/browser'
import { bridgeStatusItem } from './rpc'
import type { BridgeStatus } from '../../lib/protocol'

export function useBridgeStatus(): BridgeStatus {
  const [status, setStatus] = useState<BridgeStatus>({ state: 'disconnected' })
  useEffect(() => {
    void bridgeStatusItem.getValue().then(setStatus)
    const unwatch = bridgeStatusItem.watch((value) => setStatus(value ?? { state: 'disconnected' }))
    return () => unwatch()
  }, [])
  return status
}

export interface ActiveTab {
  id?: number
  windowId?: number
  title?: string
  url?: string
}

export function useActiveTab(windowId: number | null): ActiveTab {
  const [tab, setTab] = useState<ActiveTab>({})
  useEffect(() => {
    if (windowId == null) {
      setTab({})
      return
    }
    let cancelled = false
    const update = async () => {
      const [active] = await browser.tabs.query({ active: true, windowId }).catch(() => [])
      if (cancelled) return
      if (active) setTab({ id: active.id, windowId: active.windowId, title: active.title, url: active.url })
      else setTab({})
    }
    void update()
    const onActivated = () => void update()
    const onUpdated = (_tabId: number, info: { title?: string; url?: string }) => {
      if (info.title !== undefined || info.url !== undefined) void update()
    }
    const onFocus = () => void update()
    browser.tabs.onActivated.addListener(onActivated)
    browser.tabs.onUpdated.addListener(onUpdated)
    window.addEventListener('focus', onFocus)
    return () => {
      cancelled = true
      browser.tabs.onActivated.removeListener(onActivated)
      browser.tabs.onUpdated.removeListener(onUpdated)
      window.removeEventListener('focus', onFocus)
    }
  }, [windowId])
  return tab
}
