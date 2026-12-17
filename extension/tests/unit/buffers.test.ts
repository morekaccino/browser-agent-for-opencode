import { describe, expect, it } from 'vitest'
import { clearNetwork, formatNetworkBody, formatNetworkList, getNetworkEntry, patchNetwork, pushNetwork, readNetwork } from '../../lib/network-buffer'
import { clearDialogs, formatDialogEntry, formatDialogs, pushDialog, readDialogs } from '../../lib/dialog-buffer'

describe('network buffer', () => {
  it('merges pending entries with completion updates', () => {
    clearNetwork(1)
    pushNetwork(1, { id: 1, kind: 'fetch', method: 'get', url: 'https://x.test/api', state: 'pending', ts: 1 })
    pushNetwork(1, {
      id: 1,
      kind: 'fetch',
      method: 'GET',
      url: 'https://x.test/api',
      state: 'done',
      status: 200,
      ok: true,
      durationMs: 12,
      responseText: '{"ok":true}',
      responseType: 'json',
      ts: 1,
    })
    const entry = getNetworkEntry(1, 1)
    expect(entry).toMatchObject({ method: 'GET', state: 'done', status: 200, responseText: '{"ok":true}' })
    expect(readNetwork(1).total).toBe(1)
  })

  it('filters by url/method text and only_errors', () => {
    clearNetwork(2)
    pushNetwork(2, { id: 1, kind: 'fetch', method: 'GET', url: 'https://x.test/a', state: 'done', status: 200, ok: true, ts: 1 })
    pushNetwork(2, { id: 2, kind: 'xhr', method: 'POST', url: 'https://x.test/b', state: 'done', status: 500, ok: false, ts: 2 })
    pushNetwork(2, { id: 3, kind: 'fetch', method: 'GET', url: 'https://x.test/c', state: 'error', error: 'Failed to fetch', ts: 3 })
    expect(readNetwork(2, { url_contains: 'B' }).entries.map((e) => e.id)).toEqual([2])
    expect(readNetwork(2, { only_errors: true }).entries.map((e) => e.id)).toEqual([2, 3])
    expect(readNetwork(2, { limit: 2 }).entries.map((e) => e.id)).toEqual([2, 3])
  })

  it('patches remote-style entries and formats bodies', () => {
    clearNetwork(3)
    pushNetwork(3, { id: 5, kind: 'xhr', method: 'GET', url: 'https://api.test/items', state: 'pending', ts: 1 })
    patchNetwork(3, 5, { status: 200, ok: true })
    expect(getNetworkEntry(3, 5)?.status).toBe(200)
    patchNetwork(3, 5, { state: 'done', durationMs: 30, responseText: '{"items":[1,2]}', responseType: 'json' })
    const text = formatNetworkBody(getNetworkEntry(3, 5), 5)
    expect(text).toContain('response body (json)')
    expect(text).toContain('{"items":[1,2]}')
    expect(formatNetworkBody(undefined, 99)).toContain('no request #99')
    expect(formatNetworkList([], 0, 0)).toContain('no fetch/XHR requests')
  })
})

describe('dialog buffer', () => {
  it('records, filters by time and formats dialog types', () => {
    clearDialogs(9)
    pushDialog(9, { ts: 100, type: 'alert', message: 'hi', accepted: true })
    pushDialog(9, { ts: 200, type: 'confirm', message: 'Sure?', accepted: false })
    pushDialog(9, { ts: 300, type: 'prompt', message: 'Name?', accepted: true, promptText: 'Ada' })
    expect(readDialogs(9)).toHaveLength(3)
    expect(readDialogs(9, 200).map((d) => d.type)).toEqual(['confirm', 'prompt'])
    expect(formatDialogEntry(readDialogs(9)[0]!)).toBe('alert "hi" (acknowledged)')
    expect(formatDialogEntry(readDialogs(9)[1]!)).toBe('confirm "Sure?" → dismissed (false)')
    expect(formatDialogEntry(readDialogs(9)[2]!)).toBe('prompt "Name?" → accepted with "Ada"')
    expect(formatDialogs(readDialogs(9))).toContain('- ')
    clearDialogs(9)
    expect(readDialogs(9)).toHaveLength(0)
  })
})
