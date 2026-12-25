import { afterEach, describe, expect, it, vi } from 'vitest'

const mocks = vi.hoisted(() => ({
  getLastFocused: vi.fn(),
  sendMessage: vi.fn(),
}))

vi.mock('wxt/browser', () => ({
  browser: {
    windows: { getLastFocused: mocks.getLastFocused },
    runtime: { sendMessage: mocks.sendMessage },
  },
}))
vi.mock('../../lib/settings', () => ({ bridgeStatusItem: {} }))

let focused = true

function setFocus(value: boolean): void {
  focused = value
  vi.stubGlobal('document', { hasFocus: () => focused })
}

async function loadRpc() {
  vi.resetModules()
  return import('../../entrypoints/sidepanel/rpc')
}

afterEach(() => {
  vi.unstubAllGlobals()
  vi.clearAllMocks()
})

describe('side panel window resolution', () => {
  it('asks Chrome again while the panel has focus instead of reusing a stale id', async () => {
    setFocus(true)
    let lastFocused = 11
    mocks.getLastFocused.mockImplementation(async () => ({ id: lastFocused }))
    const rpc = await loadRpc()

    expect(await rpc.getWindowId()).toBe(11)
    lastFocused = 22
    expect(await rpc.getWindowId()).toBe(22)
    expect(mocks.getLastFocused).toHaveBeenCalledTimes(2)
  })

  it('keeps the last resolved id while another window has focus', async () => {
    setFocus(true)
    let lastFocused = 11
    mocks.getLastFocused.mockImplementation(async () => ({ id: lastFocused }))
    const rpc = await loadRpc()

    expect(await rpc.getWindowId()).toBe(11)
    setFocus(false)
    lastFocused = 22
    expect(await rpc.getWindowId()).toBe(11)
    expect(mocks.getLastFocused).toHaveBeenCalledTimes(1)
  })

  it('sends an explicit action window without resolving the last-focused window', async () => {
    setFocus(false)
    mocks.sendMessage.mockResolvedValue({ ok: true, result: 'done' })
    const rpc = await loadRpc()

    expect(await rpc.callBackground('tabs.list', {}, 77)).toBe('done')
    expect(mocks.sendMessage).toHaveBeenCalledWith({
      kind: 'internal',
      method: 'tabs.list',
      params: {},
      windowId: 77,
    })
    expect(mocks.getLastFocused).not.toHaveBeenCalled()
  })

  it('omits windowId when no host window is known', async () => {
    setFocus(false)
    mocks.sendMessage.mockResolvedValue({ ok: true, result: 'reconnecting' })
    const rpc = await loadRpc()

    expect(await rpc.callBackground('bridge.reconnect')).toBe('reconnecting')
    expect(mocks.sendMessage).toHaveBeenCalledWith({
      kind: 'internal',
      method: 'bridge.reconnect',
      params: {},
    })
    expect(mocks.getLastFocused).not.toHaveBeenCalled()
  })
})
