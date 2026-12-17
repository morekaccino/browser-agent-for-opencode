/** Recent fetch/XHR requests per tab, captured by the MAIN-world hook or CDP. */

export interface NetworkEntry {
  id: number
  kind: 'fetch' | 'xhr'
  method: string
  url: string
  state: 'pending' | 'done' | 'error'
  ts: number
  status?: number
  ok?: boolean
  durationMs?: number
  error?: string
  responseType?: string
  responseText?: string
}

const MAX_ENTRIES = 300
const MAX_BODY_CHARS = 16000

const buffers = new Map<number, NetworkEntry[]>()

export function pushNetwork(tabId: number, entry: NetworkEntry): void {
  if (!entry || typeof entry.id !== 'number') return
  let buf = buffers.get(tabId)
  if (!buf) {
    buf = []
    buffers.set(tabId, buf)
  }
  const existing = buf.find((item) => item.id === entry.id)
  if (existing) {
    // Merge completion updates; never drop the original URL/method.
    const { id: _id, kind: _kind, method: _method, url: _url, ts: _ts, ...patch } = entry
    Object.assign(existing, patch)
    if (typeof entry.responseText === 'string') {
      existing.responseText = entry.responseText.slice(0, MAX_BODY_CHARS)
    }
    return
  }
  const stored: NetworkEntry = {
    ...entry,
    url: String(entry.url ?? '').slice(0, 4000),
    method: String(entry.method ?? 'GET').toUpperCase().slice(0, 20),
    ...(typeof entry.responseText === 'string'
      ? { responseText: entry.responseText.slice(0, MAX_BODY_CHARS) }
      : {}),
  }
  buf.push(stored)
  if (buf.length > MAX_ENTRIES) buf.splice(0, buf.length - MAX_ENTRIES)
}

/** Merge a partial update into an existing request entry (remote CDP events). */
export function patchNetwork(tabId: number, id: number, patch: Partial<NetworkEntry>): void {
  const existing = (buffers.get(tabId) ?? []).find((item) => item.id === id)
  if (!existing) return
  Object.assign(existing, patch)
  if (typeof patch.responseText === 'string') existing.responseText = patch.responseText.slice(0, MAX_BODY_CHARS)
}

export interface NetworkFilter {
  limit?: number
  url_contains?: string
  only_errors?: boolean
}

function isFailure(entry: NetworkEntry): boolean {
  if (entry.state === 'error') return true
  if (entry.state === 'done' && entry.ok === false) return true
  if (entry.state === 'done' && typeof entry.status === 'number' && entry.status >= 400) return true
  return false
}

export function readNetwork(tabId: number, filter: NetworkFilter = {}): { entries: NetworkEntry[]; total: number } {
  const all = buffers.get(tabId) ?? []
  let matched = all
  const needle = filter.url_contains?.trim().toLowerCase()
  if (needle) {
    matched = matched.filter(
      (entry) => entry.url.toLowerCase().includes(needle) || entry.method.toLowerCase().includes(needle),
    )
  }
  if (filter.only_errors) matched = matched.filter(isFailure)
  const limit = Math.min(Math.max(Math.round(filter.limit ?? 20), 1), 100)
  return { entries: matched.slice(-limit), total: matched.length }
}

export function getNetworkEntry(tabId: number, id: number): NetworkEntry | undefined {
  return (buffers.get(tabId) ?? []).find((entry) => entry.id === id)
}

export function clearNetwork(tabId: number): void {
  buffers.delete(tabId)
}

function truncateUrl(url: string): string {
  return url.length > 180 ? `${url.slice(0, 177)}…` : url
}

export function formatNetworkEntry(entry: NetworkEntry): string {
  const state = entry.state === 'pending' ? '…' : entry.state === 'error' ? 'ERR' : String(entry.status ?? '?')
  const timing = typeof entry.durationMs === 'number' ? `, ${Math.max(0, Math.round(entry.durationMs))}ms` : ''
  const error = entry.error ? `: ${entry.error.slice(0, 160)}` : ''
  return `#${entry.id} ${state} ${entry.method} ${truncateUrl(entry.url)} (${entry.kind}${timing})${error}`
}

export function formatNetworkList(entries: NetworkEntry[], total: number, recorded: number): string {
  if (recorded === 0) return '(no fetch/XHR requests recorded yet)'
  if (entries.length === 0) return `(no matching requests — ${recorded} recorded)`
  const header =
    total > entries.length
      ? `recent requests — showing ${entries.length} of ${total} matching (${recorded} recorded, newest last):`
      : `recent requests — ${entries.length} (newest last):`
  return [header, ...entries.map(formatNetworkEntry)].join('\n')
}

export function formatNetworkBody(entry: NetworkEntry | undefined, id: number, maxChars = 12000): string {
  if (!entry) {
    return `no request #${id} in this tab's network log. Use browser_network action=list first (the log keeps the last ${MAX_ENTRIES} fetch/XHR requests).`
  }
  const head = `#${entry.id} ${formatNetworkEntry(entry).slice(`#${entry.id} `.length)}`
  if (entry.state === 'pending') return `${head}\n(no response yet — the request is still pending)`
  if (entry.state === 'error') return `${head}\n(no response body: ${entry.error ?? 'request failed'})`
  if (typeof entry.responseText !== 'string' || entry.responseText.length === 0) {
    return `${head}\n(no captured response body — binary, streaming, empty or unreadable content)`
  }
  const body =
    entry.responseText.length > maxChars
      ? `${entry.responseText.slice(0, maxChars)}\n… (body truncated — ${entry.responseText.length} characters captured)`
      : entry.responseText
  const type = entry.responseType ? ` (${entry.responseType})` : ''
  return `${head}\nresponse body${type}:\n${body}`
}
