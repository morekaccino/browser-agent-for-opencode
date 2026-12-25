import type { AttachedFile } from '../attachments'

export type InboxDelivery = 'steer' | 'queue'

export interface PendingPromptItem {
  id: string
  type: 'user' | 'compaction'
  delivery: InboxDelivery
  text: string
  /** Display names for pending attachments. */
  files: string[]
  /** Re-readable attachments restored when editing a pending prompt. */
  restoreFiles: AttachedFile[]
  createdAt: number
}

export interface BuiltinCommand {
  name: string
  description?: string
}

/** TUI-style session commands handled by the panel itself instead of the server. */
export const BUILTIN_COMMANDS: BuiltinCommand[] = [
  { name: 'undo', description: 'Undo previous message' },
  { name: 'redo', description: 'Redo reverted messages' },
  { name: 'compact', description: 'Compact session' },
  { name: 'fork', description: 'Fork session' },
  { name: 'btw', description: 'Ask a side question without adding it to the conversation' },
  { name: 'rename', description: 'Rename session' },
]

const BUILTIN_NAMES = new Set(BUILTIN_COMMANDS.map((command) => command.name))

export function isBuiltinCommand(name: string): boolean {
  return BUILTIN_NAMES.has(name)
}

/** Built-ins first, then server commands; a custom command replaces a built-in with the same name. */
export function mergeCommands(remote: BuiltinCommand[]): BuiltinCommand[] {
  const map = new Map<string, BuiltinCommand>()
  for (const command of BUILTIN_COMMANDS) map.set(command.name, command)
  for (const command of remote) map.set(command.name, command)
  return Array.from(map.values())
}

const BROWSER_CONTEXT_BLOCK = /<browser-context>[\s\S]*?<\/browser-context>\s*/g

/** Strip the fallback browser-context block that is stored inline with a prompt. */
export function cleanUserText(text: string | null | undefined): string {
  return (text ?? '').replace(BROWSER_CONTEXT_BLOCK, '').trim()
}

interface RawAttachmentLike {
  source?: { type?: string; uri?: string }
  data?: string
  mime?: string
  name?: string
}

function dataUrlSize(dataUrl: string): number {
  const comma = dataUrl.indexOf(',')
  const payload = comma >= 0 ? dataUrl.slice(comma + 1) : dataUrl
  return Math.max(1, Math.round(payload.length * 0.75))
}

/** Rebuild composer attachments from stored prompt-file records. */
export function restoreAttachments(
  files: ReadonlyArray<RawAttachmentLike> | null | undefined,
): AttachedFile[] {
  const out: AttachedFile[] = []
  for (const file of files ?? []) {
    if (!file) continue
    const mime = typeof file.mime === 'string' && file.mime ? file.mime : 'application/octet-stream'
    const filename = typeof file.name === 'string' && file.name ? file.name : 'attachment'
    let dataUrl = ''
    if (
      file.source?.type === 'uri' &&
      typeof file.source.uri === 'string' &&
      file.source.uri.startsWith('data:')
    ) {
      dataUrl = file.source.uri
    } else if (typeof file.data === 'string' && file.data) {
      dataUrl = `data:${mime};base64,${file.data}`
    }
    if (!dataUrl) continue
    out.push({ mime, filename, dataUrl, size: dataUrlSize(dataUrl) })
  }
  return out
}

interface RawInboxRow {
  id?: unknown
  type?: unknown
  delivery?: unknown
  time?: { created?: unknown }
  payload?: { text?: unknown; files?: unknown }
}

/** Convert the server inbox into visible pending prompts (synthetic context and moves are hidden). */
export function mapInboxItems(rows: ReadonlyArray<RawInboxRow> | null | undefined): PendingPromptItem[] {
  const out: PendingPromptItem[] = []
  for (const row of rows ?? []) {
    if (!row || typeof row.id !== 'string') continue
    const delivery: InboxDelivery = row.delivery === 'queue' ? 'queue' : 'steer'
    const createdAt = typeof row.time?.created === 'number' ? row.time.created : 0
    if (row.type === 'user') {
      const payload = row.payload ?? {}
      const text = cleanUserText(typeof payload.text === 'string' ? payload.text : '')
      const restoreFiles = restoreAttachments(
        Array.isArray(payload.files) ? (payload.files as RawAttachmentLike[]) : [],
      )
      out.push({
        id: row.id,
        type: 'user',
        delivery,
        text,
        files: restoreFiles.map((file) => file.filename),
        restoreFiles,
        createdAt,
      })
      continue
    }
    if (row.type === 'compaction') {
      out.push({ id: row.id, type: 'compaction', delivery, text: '', files: [], restoreFiles: [], createdAt })
    }
  }
  return out
}

/** OpenCode-style compact elapsed duration: "4s", "1m 5s", "1h 2m". */
export function formatElapsed(ms: number): string {
  const total = Math.max(0, Math.floor(ms / 1000))
  if (total < 60) return `${total}s`
  if (total < 3600) return `${Math.floor(total / 60)}m ${total % 60}s`
  return `${Math.floor(total / 3600)}h ${Math.floor((total % 3600) / 60)}m`
}

/** First meaningful line of a thought, used as its collapsed summary heading. */
export function reasoningHeading(text: string | null | undefined): string {
  const line =
    (text ?? '')
      .split('\n')
      .map((entry) => entry.trim())
      .find(Boolean) ?? ''
  const cleaned = line
    .replace(/^#+\s*/, '')
    .replace(/\*\*|__/g, '')
    .trim()
  return cleaned.length > 72 ? `${cleaned.slice(0, 71).trimEnd()}…` : cleaned
}

/** Minimal assistant-part shape used by timeline folding. */
export interface TimelinePart {
  id: string
  type: string
  text?: string
  tool?: string
  created?: number
  completed?: number
}

export type TimelineBlock<P extends TimelinePart = TimelinePart> =
  | { kind: 'activity'; parts: P[] }
  | { kind: 'text'; part: P }
  | { kind: 'thinking'; part: P }

/**
 * Fold consecutive assistant steps into one turn stream. Tools and non-empty thoughts
 * share an activity block across steps until a non-empty text part; text stays standalone.
 * A live trailing thought is peeled into its own Thinking block after the activity group,
 * as opencode shows the streaming thought at the tail of a running turn.
 */
export function foldAssistantParts<P extends TimelinePart>(
  partLists: ReadonlyArray<ReadonlyArray<P>>,
  liveThought = false,
): TimelineBlock<P>[] {
  const flat: P[] = []
  for (const list of partLists) flat.push(...list)
  let live: P | undefined
  if (liveThought && flat[flat.length - 1]?.type === 'reasoning') live = flat.pop()
  const blocks: TimelineBlock<P>[] = []
  let group: P[] = []
  const flush = () => {
    if (group.length > 0) blocks.push({ kind: 'activity', parts: group })
    group = []
  }

  for (const part of flat) {
    if (part.type === 'tool') {
      group.push(part)
    } else if (part.type === 'reasoning') {
      if (!(part.text ?? '').trim()) continue
      group.push(part)
    } else if (part.type === 'text') {
      if (!(part.text ?? '').trim()) continue
      flush()
      blocks.push({ kind: 'text', part })
    }
  }
  flush()
  if (live) blocks.push({ kind: 'thinking', part: live })
  return blocks
}

const TIMELINE_TOOL_TITLES: Record<string, string> = {
  bash: 'Shell',
  shell: 'Shell',
  browser: 'Browser',
  execute: 'Execute',
  read: 'Read',
  list: 'List',
  glob: 'Glob',
  grep: 'Grep',
  webfetch: 'Webfetch',
  websearch: 'Web Search',
  edit: 'Edit',
  multiedit: 'Edit',
  write: 'Write',
  patch: 'Patch',
  apply_patch: 'Patch',
  subagent: 'Agent',
  task: 'Agent',
  skill: 'Skill',
  question: 'Questions',
  todowrite: 'Todos',
}

/** Display title for a tool name, matching opencode's tool titles. */
export function timelineToolTitle(tool: string | undefined): string {
  const name = (tool ?? '').trim()
  if (!name) return 'Tool'
  return TIMELINE_TOOL_TITLES[name.toLowerCase()] ?? name
}

/** OpenCode's "Used" summary title: tool type counts in first-seen order, e.g. "2 Shell, 1 Edit". */
export function toolSummaryLabel(toolNames: ReadonlyArray<string | undefined>): string {
  const counts = new Map<string, number>()
  for (const name of toolNames) {
    const title = timelineToolTitle(name)
    counts.set(title, (counts.get(title) ?? 0) + 1)
  }
  return [...counts].map(([title, count]) => `${count} ${title}`).join(', ')
}

/** Hide messages at or after a staged revert boundary, matching opencode's client. */
export function filterVisibleMessages<T extends { id: string }>(
  messages: T[],
  revertMessageID?: string | null,
): T[] {
  if (!revertMessageID) return messages
  const index = messages.findIndex((message) => message.id === revertMessageID)
  return index === -1 ? messages : messages.slice(0, index)
}

export function countRevertedUserMessages<T extends { id: string; role: string }>(
  messages: T[],
  revertMessageID?: string | null,
): number {
  if (!revertMessageID) return 0
  const index = messages.findIndex((message) => message.id === revertMessageID)
  if (index === -1) return 0
  return messages.slice(index).filter((message) => message.role === 'user').length
}
