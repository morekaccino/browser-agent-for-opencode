/** Recent JavaScript dialogs per tab (alert / confirm / prompt / beforeunload). */

export interface DialogEntry {
  ts: number
  type: 'alert' | 'confirm' | 'prompt' | 'beforeunload' | 'other'
  message: string
  accepted: boolean
  /** Text typed into a prompt when accepted. */
  promptText?: string
  url?: string
  via?: 'page' | 'debugger'
}

const MAX_ENTRIES = 50

const buffers = new Map<number, DialogEntry[]>()

export function pushDialog(tabId: number, entry: DialogEntry): void {
  if (!entry) return
  let buf = buffers.get(tabId)
  if (!buf) {
    buf = []
    buffers.set(tabId, buf)
  }
  buf.push({
    ...entry,
    message: String(entry.message ?? '').slice(0, 1000),
    ts: typeof entry.ts === 'number' ? entry.ts : Date.now(),
  })
  if (buf.length > MAX_ENTRIES) buf.splice(0, buf.length - MAX_ENTRIES)
}

export function readDialogs(tabId: number, sinceTs?: number, limit = 20): DialogEntry[] {
  const buf = buffers.get(tabId) ?? []
  const filtered = sinceTs == null ? buf : buf.filter((entry) => entry.ts >= sinceTs)
  return filtered.slice(-limit)
}

export function clearDialogs(tabId: number): void {
  buffers.delete(tabId)
}

export function formatDialogEntry(entry: DialogEntry): string {
  const msg = JSON.stringify(entry.message ?? '')
  if (entry.type === 'alert') return `${entry.type} ${msg} (acknowledged)`
  if (entry.type === 'prompt') {
    return entry.accepted
      ? `${entry.type} ${msg} → accepted with ${JSON.stringify(entry.promptText ?? '')}`
      : `${entry.type} ${msg} → dismissed (null)`
  }
  if (entry.type === 'confirm') {
    return `${entry.type} ${msg} → ${entry.accepted ? 'accepted (true)' : 'dismissed (false)'}`
  }
  return `${entry.type} ${msg} → ${entry.accepted ? 'accepted' : 'dismissed'}`
}

export function formatDialogs(entries: DialogEntry[]): string {
  return entries.map((entry) => `- ${formatDialogEntry(entry)}`).join('\n')
}
