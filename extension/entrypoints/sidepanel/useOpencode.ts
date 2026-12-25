import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { OpenCode } from '@opencode/client'
import { browser } from 'wxt/browser'
import type {
  FormField,
  FormInfo,
  ModelInfo,
  PermissionRequest,
  SessionInboxDelivery,
  SessionInboxInfo,
  SessionInfo,
  SessionMessageInfo,
  SessionRevert,
  TokenUsageInfo,
  V2Event,
} from '@opencode/client'
import { basicAuthHeader } from '../../lib/auth'
import { isAutomationWindowId } from '../../lib/automation-windows'
import {
  sessionForWindow,
  sessionsBoundToOtherWindows,
  watchSessionWindows,
  windowForSession,
} from '../../lib/routing'
import { settings } from '../../lib/settings'
import type { AttachedFile } from './attachments'
import {
  cleanUserText,
  countRevertedUserMessages,
  filterVisibleMessages,
  isBuiltinCommand,
  mapInboxItems,
  mergeCommands,
  restoreAttachments,
  type PendingPromptItem,
} from './chat/session-helpers'
import { callBackground, getWindowId } from './rpc'

export type { PendingPromptItem } from './chat/session-helpers'

export interface RestoredPrompt {
  text: string
  files: AttachedFile[]
}

export type DraftPatch =
  | { kind: 'restore'; nonce: number; sessionId: string; text: string; files: AttachedFile[] }
  | { kind: 'undo-restore'; nonce: number; sessionId: string }

export interface SideAnswerState {
  question: string
  answer: string | null
  error?: string
}

export type SessionRunStatus = 'idle' | 'busy' | 'retry'

/** A session is "working" while it is running or retrying a failed model call. */
export function isRunActive(status: SessionRunStatus | undefined): boolean {
  return status === 'busy' || status === 'retry'
}

type BindResult = 'ok' | 'no-window' | 'other-window' | 'failed'

const NO_WINDOW_ERROR = 'This panel has not found its Chrome window yet. Click inside the panel and try again.'
const OTHER_WINDOW_ERROR = 'This session belongs to another Chrome window. Start a new session for this window.'

/**
 * Sent with the first message after a session that started elsewhere (the
 * desktop app, the CLI) is attached to this Chrome window, so the agent knows
 * it can now drive the browser and only this window.
 */
const BROWSER_ATTACH_NOTE = [
  'The user continued this session in their Chrome browser so you can act on their behalf here.',
  "The browser_* tools now work in this panel's Chrome window only; other Chrome windows belong to other sessions and are never available to you.",
  'Take a fresh browser_snapshot before acting, because the page may differ from anything discussed earlier.',
].join(' ')
const BIND_FAILED_ERROR = 'Could not bind this session to this Chrome window. Try again.'

/** Ask the background worker to bind this session to the panel's window. */
async function bindSessionToWindow(sessionID: string, windowId?: number | null): Promise<BindResult> {
  const targetWindowId = windowId === undefined ? await getWindowId() : windowId
  if (targetWindowId == null) return 'no-window'
  try {
    return (await callBackground<boolean>('session.bind', { sessionID }, targetWindowId))
      ? 'ok'
      : 'other-window'
  } catch {
    return 'failed'
  }
}

function bindErrorMessage(result: Exclude<BindResult, 'ok'>): string {
  if (result === 'no-window') return NO_WINDOW_ERROR
  if (result === 'failed') return BIND_FAILED_ERROR
  return OTHER_WINDOW_ERROR
}

export interface ModelOption {
  value: string
  label: string
  providerID: string
  providerName: string
  modelID: string
  /** Display name exactly as opencode lists it. */
  name: string
  /** Variant keys (reasoning effort / context modes) the model supports. */
  variants: string[]
  /** Whether the model accepts image input (enables context screenshots). */
  supportsImages: boolean
  limit?: number
}

export interface SkillOption {
  id: string
  name: string
  description?: string
}

export interface MentionAgentOption {
  id: string
  name: string
  description?: string
}

export interface MentionRange {
  start: number
  end: number
  text: string
}

export interface MentionAttachments {
  skills: Array<{ id: string; mention: MentionRange }>
  agents: Array<{ name: string; mention: MentionRange }>
}

/** Parse the leading slash command the same way opencode does. */
export function parseSlashCommand(raw: string): { name: string; args: string } | null {
  if (!raw.startsWith('/')) return null
  const whitespace = raw.search(/\s/)
  const name = raw.slice(1, whitespace === -1 ? undefined : whitespace)
  if (!name) return null
  const args = whitespace === -1 ? '' : raw.slice(whitespace).trim()
  return { name, args }
}

/** Find selected @skill and @agent mentions in submitted text. */
export function buildMentionAttachments(
  text: string,
  skills: SkillOption[],
  agents: MentionAgentOption[],
  offset = 0,
): MentionAttachments {
  const candidates = [
    ...skills
      .filter((skill) => skill.id)
      .map((skill) => ({ kind: 'skill' as const, token: skill.id })),
    ...agents
      .filter((agent) => agent.name)
      .map((agent) => ({ kind: 'agent' as const, token: agent.name })),
  ].sort((a, b) => b.token.length - a.token.length)
  const result: MentionAttachments = { skills: [], agents: [] }
  let index = 0
  while (index < text.length) {
    const at = text.indexOf('@', index)
    if (at < 0) break
    if (at > 0 && !/\s/.test(text[at - 1] ?? '')) {
      index = at + 1
      continue
    }
    const rest = text.slice(at + 1)
    const match = candidates.find((candidate) => {
      if (!rest.startsWith(candidate.token)) return false
      const next = rest[candidate.token.length]
      return next == null || !/[A-Za-z0-9_.-]/.test(next)
    })
    if (!match) {
      index = at + 1
      continue
    }
    const end = at + 1 + match.token.length
    const mention: MentionRange = {
      start: at + offset,
      end: end + offset,
      text: text.slice(at, end),
    }
    if (match.kind === 'skill') result.skills.push({ id: match.token, mention })
    else result.agents.push({ name: match.token, mention })
    index = end
  }
  return result
}

export interface UiMessage {
  id: string
  role: 'user' | 'assistant'
  time: { created: number; completed?: number }
  error?: { message?: string }
  cost?: number
  tokens?: TokenUsageInfo
  providerID?: string
  modelID?: string
}

export interface UiPart {
  id: string
  type: 'text' | 'reasoning' | 'tool' | 'file'
  text?: string
  tool?: string
  filename?: string
  /** Reasoning timings used for OpenCode-style Thinking/Thought labels. */
  created?: number
  completed?: number
  state?: {
    status: string
    input?: unknown
    output?: string
    error?: string
    title?: string
  }
}

export interface PendingPermission {
  id: string
  sessionID: string
  action: string
  resources: string[]
  save?: string[]
  metadata?: Record<string, unknown>
  message?: string
}

export interface PendingForm {
  id: string
  sessionID: string
  title: string
  fields: FormField[]
}

export interface ContextUsage {
  tokens: number
  limit: number | null
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms))
}

function errorMessage(error: unknown): string {
  if (error instanceof Error) return error.message
  if (error && typeof error === 'object' && 'message' in error) return String((error as { message: unknown }).message)
  return String(error)
}

function sessionLabel(sessions: SessionInfo[], sessionID: string | null | undefined): string {
  const session = sessionID ? sessions.find((entry) => entry.id === sessionID) : undefined
  const title = (session?.title ?? '').trim()
  return title && !title.startsWith('ses_') ? title : 'New session'
}

function supportsImages(model: ModelInfo): boolean {
  const input = model.capabilities?.input as unknown
  if (Array.isArray(input)) return input.includes('image')
  if (typeof input === 'string') return input.split(/\s+/).includes('image')
  return false
}

function toPermission(request: PermissionRequest): PendingPermission {
  return {
    id: request.id,
    sessionID: request.sessionID,
    action: request.action,
    resources: request.resources ?? [],
    save: request.save,
    metadata: request.metadata as Record<string, unknown> | undefined,
    message: request.message,
  }
}

function toForm(form: FormInfo): PendingForm {
  return {
    id: form.id,
    sessionID: form.sessionID,
    title: form.title,
    fields: form.fields as unknown as FormField[],
  }
}

/** Convert V2's assistant `content[]` / user messages into the panel's message+parts UI shape. */
function adaptMessages(rows: SessionMessageInfo[]): {
  messages: UiMessage[]
  parts: Record<string, UiPart[]>
} {
  const messages: UiMessage[] = []
  const parts: Record<string, UiPart[]> = {}

  for (const row of rows) {
    if (row.type === 'user') {
      const list: UiPart[] = []
      const text = cleanUserText(row.text)
      if (text) list.push({ id: `${row.id}:text`, type: 'text', text })
      for (const [index, file] of (row.files ?? []).entries()) {
        const uri = file.source?.type === 'uri' ? file.source.uri : undefined
        const name = file.name ?? uri?.split(/[\\/]/).pop() ?? 'attachment'
        list.push({ id: `${row.id}:file:${index}`, type: 'file', filename: name })
      }
      messages.push({ id: row.id, role: 'user', time: row.time })
      parts[row.id] = list
      continue
    }

    if (row.type !== 'assistant') continue

    const list: UiPart[] = []
    for (const [index, item] of (row.content ?? []).entries()) {
      if (item.type === 'text') {
        list.push({ id: `${row.id}:${index}`, type: 'text', text: item.text })
        continue
      }
      if (item.type === 'reasoning') {
        list.push({
          id: `${row.id}:${index}`,
          type: 'reasoning',
          text: item.text,
          created: item.time?.created,
          completed: item.time?.completed,
        })
        continue
      }
      if (item.type === 'tool') {
        const state = item.state as any
        const status = state?.status === 'streaming' ? 'running' : (state?.status ?? 'running')
        let output = ''
        if (state?.status === 'completed') {
          output = (state.content ?? [])
            .map((content: any) => (content.type === 'text' ? content.text : `[file: ${content.name ?? content.uri}]`))
            .join('\n')
        }
        if (state?.status === 'error') output = state.error?.message ?? 'tool failed'
        list.push({
          id: `${row.id}:${index}`,
          type: 'tool',
          tool: item.name,
          state: {
            status,
            input: state?.input,
            output: output || undefined,
            error: state?.status === 'error' ? (state.error?.message ?? 'tool failed') : undefined,
          },
        })
      }
    }

    messages.push({
      id: row.id,
      role: 'assistant',
      time: row.time,
      ...(row.error ? { error: { message: row.error.message } } : {}),
      cost: row.cost,
      tokens: row.tokens,
      providerID: row.model?.providerID,
      modelID: row.model?.id,
    })
    parts[row.id] = list
  }

  return { messages, parts }
}

/** Remember the editable prompt behind each delivered user message. */
function collectRestorablePrompts(rows: SessionMessageInfo[], target: Map<string, RestoredPrompt>): void {
  for (const row of rows) {
    if (row.type !== 'user') continue
    target.set(row.id, {
      text: cleanUserText(row.text),
      files: restoreAttachments(row.files as unknown as Parameters<typeof restoreAttachments>[0]),
    })
  }
}

export function useOpencode(
  serverUrl: string,
  auth: { username: string; password: string } | null,
  windowId: number | null = null,
) {
  const authHeaders = useMemo(() => {
    if (auth && (auth.username || auth.password)) {
      return { Authorization: basicAuthHeader(auth.username, auth.password) }
    }
    return undefined
  }, [auth?.username, auth?.password])

  const client = useMemo(
    () =>
      OpenCode.make({
        baseUrl: serverUrl.replace(/\/$/, '') || 'http://localhost:4096',
        ...(authHeaders ? { headers: authHeaders } : {}),
      }),
    [serverUrl, authHeaders],
  )

  const [health, setHealth] = useState<'unknown' | 'ok' | 'down'>('unknown')
  const [sessions, setSessions] = useState<SessionInfo[]>([])
  const [otherWindowSessions, setOtherWindowSessions] = useState<Set<string>>(() => new Set())
  const [sessionsLoaded, setSessionsLoaded] = useState(false)
  const [currentId, setCurrentId] = useState<string | null>(null)
  const [messages, setMessages] = useState<UiMessage[]>([])
  const [parts, setParts] = useState<Record<string, UiPart[]>>({})
  const [statuses, setStatuses] = useState<Record<string, SessionRunStatus>>({})
  const [permissions, setPermissions] = useState<PendingPermission[]>([])
  const [forms, setForms] = useState<PendingForm[]>([])
  const [sessionCost, setSessionCost] = useState(0)
  const [models, setModels] = useState<ModelOption[]>([])
  const [pendingSend, setPendingSend] = useState<{ text: string; files: string[] } | null>(null)
  const [pendingPrompts, setPendingPrompts] = useState<PendingPromptItem[]>([])
  const [revert, setRevert] = useState<SessionRevert | null>(null)
  const [sideAnswer, setSideAnswer] = useState<SideAnswerState | null>(null)
  const [compacting, setCompacting] = useState(false)
  const [draftPatch, setDraftPatch] = useState<DraftPatch | null>(null)
  const [commands, setCommands] = useState<{ name: string; description?: string }[]>([])
  const [skills, setSkills] = useState<SkillOption[]>([])
  const [agents, setAgents] = useState<{ id: string; name: string; description?: string }[]>([])
  const [mentionAgents, setMentionAgents] = useState<MentionAgentOption[]>([])
  const [agent, setAgentState] = useState('build')
  const [variant, setVariantState] = useState<string | null>(null)
  const [model, setModel] = useState<{ providerID: string; modelID: string } | null>(null)
  const [lastError, setLastError] = useState<string | null>(null)

  const currentIdRef = useRef<string | null>(null)
  currentIdRef.current = currentId

  const messagesRef = useRef<UiMessage[]>([])
  messagesRef.current = messages
  const sessionsRef = useRef<SessionInfo[]>([])
  sessionsRef.current = sessions

  const inboxRef = useRef<PendingPromptItem[]>([])
  const inboxKeyRef = useRef('[]')
  const inboxEpoch = useRef(0)
  const revertRef = useRef<SessionRevert | null>(null)
  const revertKeyRef = useRef('null')
  const restoreMap = useRef(new Map<string, RestoredPrompt>())
  const draftNonce = useRef(0)

  const modelsRef = useRef<ModelOption[]>([])
  modelsRef.current = models

  const modelRef = useRef<{ providerID: string; modelID: string } | null>(null)
  modelRef.current = model
  const modelsToken = useRef(0)

  const agentRef = useRef(agent)
  agentRef.current = agent
  const agentsRef = useRef<Array<{ id: string }>>([])
  agentsRef.current = agents
  /** Session that must receive BROWSER_ATTACH_NOTE with its next message. */
  const pendingAttachNotice = useRef<string | null>(null)
  const agentResolved = useRef(false)
  const agentsToken = useRef(0)
  const commandsToken = useRef(0)
  const skillsToken = useRef(0)

  const statusesRef = useRef<Record<string, SessionRunStatus>>({})
  statusesRef.current = statuses

  const refreshTimer = useRef<ReturnType<typeof setTimeout> | null>(null)
  const loadToken = useRef(0)
  const messagesSession = useRef<string | null>(null)
  const creatingSession = useRef<Promise<SessionInfo | null> | null>(null)

  // ---- health ---------------------------------------------------------------------------
  useEffect(() => {
    if (!serverUrl) {
      setHealth('unknown')
      return
    }
    let cancelled = false
    const check = async () => {
      try {
        await client.server.info({ signal: AbortSignal.timeout(4000) })
        if (!cancelled) setHealth('ok')
      } catch {
        if (!cancelled) setHealth('down')
      }
    }
    void check()
    const timer = setInterval(check, 5000)
    return () => {
      cancelled = true
      clearInterval(timer)
    }
  }, [client, serverUrl])

  // ---- sessions ---------------------------------------------------------------------------
  const refreshSessions = useCallback(async () => {
    try {
      const all: SessionInfo[] = []
      let cursor: string | undefined
      for (let page = 0; page < 5; page++) {
        const result = await client.session.list(
          cursor ? { cursor } : { limit: 100, order: 'desc' },
          { signal: AbortSignal.timeout(15000) },
        )
        all.push(...result.data)
        cursor = result.cursor.next ?? undefined
        if (!cursor || result.data.length === 0) break
      }
      const taken = windowId != null ? await sessionsBoundToOtherWindows(windowId) : new Set<string>()
      setOtherWindowSessions(taken)
      setSessions(all)
      setSessionsLoaded(true)
      if (currentIdRef.current && !all.some((session) => session.id === currentIdRef.current)) {
        currentIdRef.current = null
        setCurrentId(null)
      } else if (currentIdRef.current && taken.has(currentIdRef.current)) {
        const owner = await windowForSession(currentIdRef.current)
        if (owner != null && !(await isAutomationWindowId(owner))) {
          currentIdRef.current = null
          setCurrentId(null)
        }
      }
      if (!currentIdRef.current && windowId != null) {
        const saved = await sessionForWindow(windowId)
        const preferred = saved && !taken.has(saved) ? all.find((session) => session.id === saved) : undefined
        // Never adopt an arbitrary session; a window starts with its own saved
        // session or an empty composer that creates a fresh one on send.
        if (preferred) setCurrentId(preferred.id)
      }
    } catch {
      /* server down; health check surfaces it */
    }
  }, [client, windowId])

  useEffect(() => {
    if (windowId == null) {
      setOtherWindowSessions(new Set())
      return
    }
    let cancelled = false
    const update = () => {
      void sessionsBoundToOtherWindows(windowId).then((taken) => {
        if (!cancelled) setOtherWindowSessions(taken)
      })
    }
    update()
    const unwatch = watchSessionWindows(update)
    return () => {
      cancelled = true
      unwatch()
    }
  }, [windowId])

  // Ownership can change while this panel is open (another window just bound
  // a session this panel was viewing). Drop it immediately so this panel
  // cannot act on a session that now belongs to a different Chrome window.
  useEffect(() => {
    const id = currentIdRef.current
    if (!id || !otherWindowSessions.has(id)) return
    let cancelled = false
    void (async () => {
      const owner = await windowForSession(id)
      if (cancelled || currentIdRef.current !== id) return
      if (owner != null && (await isAutomationWindowId(owner))) return
      if (cancelled || currentIdRef.current !== id) return
      if (pendingAttachNotice.current === id) pendingAttachNotice.current = null
      currentIdRef.current = null
      setCurrentId(null)
      setLastError(OTHER_WINDOW_ERROR)
    })()
    return () => {
      cancelled = true
    }
  }, [otherWindowSessions])

  useEffect(() => {
    if (health !== 'ok') return
    void refreshSessions()
  }, [health, refreshSessions])

  // Remember this window's session so browser tools from the agent are routed
  // to the same Chrome window, and so a second side panel gets its own session.
  useEffect(() => {
    if (!currentId) return
    let cancelled = false
    void (async () => {
      // No owner means the session came from outside this browser (the desktop
      // app or the CLI). Attaching it here is a transition the agent must know
      // about before it reaches for a browser tool.
      const previousOwner = await windowForSession(currentId)
      const result = await bindSessionToWindow(currentId)
      if (cancelled || currentIdRef.current !== currentId) return
      if (result === 'other-window') {
        // Workflow run sessions belong to their automation window; viewing one
        // from the panel is allowed, but user windows never share sessions.
        const owner = await windowForSession(currentId)
        if (owner != null && (await isAutomationWindowId(owner))) return
        if (cancelled || currentIdRef.current !== currentId) return
        currentIdRef.current = null
        setCurrentId(null)
        setLastError(OTHER_WINDOW_ERROR)
        return
      }
      if (result === 'ok' && previousOwner == null) pendingAttachNotice.current = currentId
    })()
    return () => {
      cancelled = true
    }
  }, [currentId, windowId])

  // Mark sessions that are already running when the panel opens.
  useEffect(() => {
    if (health !== 'ok') return
    let cancelled = false
    void (async () => {
      try {
        const active = await client.session.active({ signal: AbortSignal.timeout(8000) })
        if (cancelled) return
        setStatuses((prev) => {
          const next = { ...prev }
          for (const id of Object.keys(active ?? {})) next[id] = 'busy'
          return next
        })
      } catch {
        /* ignore */
      }
    })()
    return () => {
      cancelled = true
    }
  }, [health, client])

  // ---- models -----------------------------------------------------------------------------
  const refreshModels = useCallback(async () => {
    const token = ++modelsToken.current
    try {
      const [modelResult, providerResult, defaultResult] = await Promise.all([
        client.model.list(undefined, { signal: AbortSignal.timeout(15000) }),
        client.provider.list(undefined, { signal: AbortSignal.timeout(15000) }).catch(() => ({ data: [] })),
        client.model.default(undefined, { signal: AbortSignal.timeout(15000) }).catch(() => null),
      ])
      if (token !== modelsToken.current) return
      const providerNames = new Map((providerResult.data ?? []).map((provider) => [provider.id, provider.name]))
      const options: ModelOption[] = []
      for (const entry of modelResult.data ?? []) {
        if (entry.enabled === false) continue
        const providerName = providerNames.get(entry.providerID) ?? entry.providerID
        options.push({
          value: `${entry.providerID}/${entry.modelID}`,
          label: `${providerName} · ${entry.name ?? entry.modelID}`,
          providerID: entry.providerID,
          providerName,
          modelID: entry.modelID,
          name: entry.name ?? entry.modelID,
          variants: (entry.variants ?? []).map((item) => item.id),
          supportsImages: supportsImages(entry),
          limit: typeof entry.limit?.context === 'number' ? entry.limit.context : undefined,
        })
      }
      options.sort((a, b) => a.label.localeCompare(b.label))
      setModels(options)

      const saved = await settings.lastModel.getValue()
      if (token !== modelsToken.current) return
      const available = (ref: { providerID: string; modelID: string } | null) =>
        !!ref && options.some((option) => option.providerID === ref.providerID && option.modelID === ref.modelID)
      const current = modelRef.current
      let next = available(current)
        ? current
        : available(saved)
          ? saved
          : null
      if (!next) {
        const fallback = defaultResult?.data
        if (fallback && available({ providerID: fallback.providerID, modelID: fallback.modelID })) {
          next = { providerID: fallback.providerID, modelID: fallback.modelID }
        } else if (options[0]) {
          next = { providerID: options[0].providerID, modelID: options[0].modelID }
        }
        if (next) void settings.lastModel.setValue(next)
      }
      setModel(next)
    } catch {
      /* providers endpoint unavailable */
    }
  }, [client])

  useEffect(() => {
    if (health !== 'ok') return
    void refreshModels()
    return () => {
      modelsToken.current++
    }
  }, [health, refreshModels])

  // ---- message loading ---------------------------------------------------------------------
  const loadMessages = useCallback(
    async (sessionId: string, options: { tail?: boolean } = {}) => {
      // Only a full load starts a new generation. A tail must not invalidate
      // the full load it depends on; otherwise both can return without setting
      // the transcript.
      const token = options.tail ? loadToken.current : ++loadToken.current
      try {
        if (options.tail) {
          const result = await client.message.list(
            { sessionID: sessionId, limit: 200, order: 'desc' },
            { signal: AbortSignal.timeout(15000) },
          )
          if (currentIdRef.current !== sessionId || token !== loadToken.current) return
          if (messagesSession.current !== sessionId) return
          collectRestorablePrompts(result.data, restoreMap.current)
          const adapted = adaptMessages([...result.data].reverse())
          // A tail refresh must not throw away history that was loaded by the
          // initial full page-through. Replace the messages that changed and
          // append the rest after the existing older messages.
          setMessages((previous) => {
            const incoming = new Set(adapted.messages.map((message) => message.id))
            return [...previous.filter((message) => !incoming.has(message.id)), ...adapted.messages]
          })
          setParts((previous) => ({ ...previous, ...adapted.parts }))
          return
        }

        // Block tail refreshes while the full page-through is in flight so an
        // older response cannot overwrite a newer tail.
        messagesSession.current = null
        const all: SessionMessageInfo[] = []
        let cursor: string | undefined
        for (let page = 0; page < 10; page++) {
          const result = await client.message.list(
            cursor ? { sessionID: sessionId, cursor } : { sessionID: sessionId, limit: 100, order: 'asc' },
            { signal: AbortSignal.timeout(20000) },
          )
          all.push(...result.data)
          cursor = result.cursor.next ?? undefined
          if (!cursor || result.data.length === 0) break
        }
        if (currentIdRef.current !== sessionId || token !== loadToken.current) return
        const adapted = adaptMessages(all)
        restoreMap.current = new Map()
        collectRestorablePrompts(all, restoreMap.current)
        messagesSession.current = sessionId
        setMessages(adapted.messages)
        setParts(adapted.parts)
      } catch {
        // If the initial page-through fails for the current session, clear any
        // stale transcript and let later tail refreshes fill the feed.
        if (!options.tail && currentIdRef.current === sessionId && token === loadToken.current) {
          messagesSession.current = sessionId
          restoreMap.current = new Map()
          setMessages([])
          setParts({})
        }
      }
    },
    [client],
  )

  const commitInbox = useCallback((items: PendingPromptItem[]) => {
    const key = JSON.stringify(
      items.map((item) => [item.id, item.type, item.delivery, item.text, item.files, item.createdAt]),
    )
    if (key === inboxKeyRef.current) return
    inboxKeyRef.current = key
    inboxRef.current = items
    setPendingPrompts(items)
  }, [])

  const applyInbox = useCallback(
    (sessionId: string, rows: readonly SessionInboxInfo[], epoch = inboxEpoch.current) => {
      if (currentIdRef.current !== sessionId || epoch !== inboxEpoch.current) return
      commitInbox(mapInboxItems(rows as unknown as Parameters<typeof mapInboxItems>[0]))
    },
    [commitInbox],
  )

  const loadInbox = useCallback(
    async (sessionId: string) => {
      if (currentIdRef.current !== sessionId) return
      const epoch = inboxEpoch.current
      try {
        const rows = await client.session.inbox.list(
          { sessionID: sessionId },
          { signal: AbortSignal.timeout(10000) },
        )
        applyInbox(sessionId, rows ?? [], epoch)
      } catch {
        /* inbox endpoint unavailable; next tick retries */
      }
    },
    [client, applyInbox],
  )

  const applyRevert = useCallback((sessionId: string | null, next: SessionRevert | null | undefined) => {
    if (!sessionId || currentIdRef.current !== sessionId) return
    const value = next ?? null
    const key = JSON.stringify(value)
    if (key === revertKeyRef.current) return
    revertKeyRef.current = key
    revertRef.current = value
    setRevert(value)
  }, [])

  useEffect(() => {
    setLastError(null)
    messagesSession.current = null
    restoreMap.current = new Map()
    inboxKeyRef.current = '[]'
    inboxRef.current = []
    setPendingPrompts([])
    revertKeyRef.current = 'null'
    revertRef.current = null
    setRevert(null)
    setSideAnswer(null)
    setCompacting(false)
    if (!currentId) {
      setMessages([])
      setParts({})
      return
    }
    void loadMessages(currentId)
    void loadInbox(currentId)
    void client.session
      .get({ sessionID: currentId }, { signal: AbortSignal.timeout(8000) })
      .then((session) => applyRevert(currentId, session.revert))
      .catch(() => {})
  }, [currentId, loadMessages, loadInbox, applyRevert, client])

  const scheduleRefresh = useCallback(
    (sessionId: string) => {
      if (sessionId !== currentIdRef.current) return
      if (refreshTimer.current) clearTimeout(refreshTimer.current)
      refreshTimer.current = setTimeout(() => {
        refreshTimer.current = null
        void loadMessages(sessionId, { tail: true })
      }, 250)
    },
    [loadMessages],
  )

  const pushDraftPatch = useCallback((sessionId: string, text: string, files: AttachedFile[] = []) => {
    const nonce = ++draftNonce.current
    setDraftPatch({ kind: 'restore', nonce, sessionId, text, files })
  }, [])

  const takeBackRestoredDraft = useCallback((sessionId: string) => {
    const nonce = ++draftNonce.current
    setDraftPatch({ kind: 'undo-restore', nonce, sessionId })
  }, [])

  const spliceCommittedRevert = useCallback((sessionId: string, boundary: string | null | undefined) => {
    if (!boundary || currentIdRef.current !== sessionId) return
    setMessages((previous) => {
      const index = previous.findIndex((message) => message.id === boundary)
      return index === -1 ? previous : previous.slice(0, index)
    })
  }, [])

  const notifyChatFinished = useCallback(
    async (sessionId: string, outcome: 'done' | 'failed', error?: string) => {
      try {
        if (currentIdRef.current !== sessionId) return
        if (!(await settings.chatNotifications.getValue())) return
        // Match opencode's attention behavior: stay quiet while the user is
        // looking at the panel.
        if (
          typeof document !== 'undefined' &&
          document.visibilityState === 'visible' &&
          typeof document.hasFocus === 'function' &&
          document.hasFocus()
        ) {
          return
        }
        const label = sessionLabel(sessionsRef.current, sessionId)
        const title = outcome === 'failed' ? 'Chat failed' : 'Chat finished'
        const message =
          outcome === 'failed'
            ? error
              ? `${label} · ${error}`
              : `${label} failed.`
            : label === 'New session'
              ? 'Your chat is done.'
              : `${label} is done.`
        await browser.notifications?.create?.(`chat-${windowId ?? 'x'}-${sessionId}`, {
          type: 'basic',
          iconUrl: browser.runtime.getURL('/icon/128.png'),
          title,
          message: message.slice(0, 300),
        })
      } catch {
        /* notifications are optional */
      }
    },
    [windowId],
  )

  // ---- pending permissions + forms --------------------------------------------------------
  useEffect(() => {
    if (health !== 'ok' || !currentId) {
      setPermissions([])
      setForms([])
      return
    }
    let cancelled = false
    const tick = async () => {
      try {
        const [nextPermissions, nextForms] = await Promise.all([
          client.permission.list({ sessionID: currentId }, { signal: AbortSignal.timeout(8000) }),
          client.session.form.list({ sessionID: currentId }, { signal: AbortSignal.timeout(8000) }),
        ])
        if (cancelled) return
        setPermissions((nextPermissions ?? []).map(toPermission))
        setForms((nextForms ?? []).map(toForm))
      } catch {
        /* server hiccup; next tick retries */
      }
    }
    void tick()
    const timer = setInterval(tick, 3000)
    return () => {
      cancelled = true
      clearInterval(timer)
    }
  }, [health, client, currentId])

  // ---- agents (build / plan / …) -----------------------------------------------------------
  const refreshAgents = useCallback(async () => {
    const token = ++agentsToken.current
    try {
      const result = await client.agent.list(undefined, { signal: AbortSignal.timeout(10000) })
      if (token !== agentsToken.current) return
      const entries = result.data ?? []
      if (entries.length === 0) return
      const primary = entries
        .filter((entry) => entry.mode === 'primary' && !entry.hidden)
        .map((entry) => ({ id: entry.id, name: entry.name, description: entry.description }))
      setAgents(primary)
      setMentionAgents(
        entries
          .filter((entry) => entry.mode !== 'primary' && !entry.hidden)
          .map((entry) => ({ id: entry.id, name: entry.name, description: entry.description })),
      )
      const saved = await settings.lastAgent.getValue().catch(() => '')
      if (token !== agentsToken.current) return
      if (primary.length === 0) {
        agentResolved.current = true
        return
      }
      const available = (id: string | undefined): id is string =>
        !!id && primary.some((entry) => entry.id === id)
      const current = agentRef.current
      let next: string | null = null
      let persist = false
      if (!agentResolved.current && available(saved)) {
        next = saved
      } else if (available(current)) {
        next = current
      } else if (available(saved)) {
        next = saved
      } else {
        next = primary.find((entry) => entry.id === 'build')?.id ?? primary[0]?.id ?? null
        persist = true
      }
      agentResolved.current = true
      if (!next) return
      if (persist || !available(saved)) void settings.lastAgent.setValue(next)
      if (next !== current) setAgentState(next)
    } catch {
      /* agents endpoint unavailable */
    }
  }, [client])

  useEffect(() => {
    if (health !== 'ok') return
    void refreshAgents()
    return () => {
      agentsToken.current++
    }
  }, [health, refreshAgents])

  // ---- commands ----------------------------------------------------------------------------
  const refreshCommands = useCallback(async () => {
    const token = ++commandsToken.current
    try {
      const result = await client.command.list(undefined, { signal: AbortSignal.timeout(10000) })
      if (token !== commandsToken.current) return
      setCommands((result.data ?? []).map((command) => ({ name: command.name, description: command.description })))
    } catch {
      /* command endpoint unavailable */
    }
  }, [client])

  useEffect(() => {
    if (health !== 'ok') return
    void refreshCommands()
    return () => {
      commandsToken.current++
    }
  }, [health, refreshCommands])

  // ---- skills ------------------------------------------------------------------------------
  const refreshSkills = useCallback(async () => {
    const token = ++skillsToken.current
    try {
      const result = await client.skill.list(undefined, { signal: AbortSignal.timeout(10000) })
      if (token !== skillsToken.current) return
      setSkills(
        (result.data ?? []).map((skill) => ({
          id: skill.id,
          name: skill.name,
          description: skill.description,
        })),
      )
    } catch {
      /* skill endpoint unavailable */
    }
  }, [client])

  useEffect(() => {
    if (health !== 'ok') return
    void refreshSkills()
    return () => {
      skillsToken.current++
    }
  }, [health, refreshSkills])

  // ---- session cost ------------------------------------------------------------------------
  useEffect(() => {
    if (health !== 'ok' || !currentId) {
      setSessionCost(0)
      return
    }
    let cancelled = false
    const tick = async () => {
      try {
        const session = await client.session.get({ sessionID: currentId }, { signal: AbortSignal.timeout(8000) })
        if (!cancelled && typeof session.cost === 'number') setSessionCost(session.cost)
      } catch {
        /* ignore */
      }
    }
    void tick()
    const timer = setInterval(tick, 5000)
    return () => {
      cancelled = true
      clearInterval(timer)
    }
  }, [health, client, currentId])

  // ---- authoritative status poll ---------------------------------------------------------
  // SSE is the fast path, but a missed completion event must never leave the
  // panel stuck on "working…". Poll the current session as a safety net.
  useEffect(() => {
    if (health !== 'ok' || !currentId) return
    let cancelled = false
    const tick = async () => {
      try {
        const epoch = inboxEpoch.current
        const [active, session, inbox] = await Promise.all([
          client.session.active({ signal: AbortSignal.timeout(8000) }),
          client.session.get({ sessionID: currentId }, { signal: AbortSignal.timeout(8000) }),
          client.session
            .inbox.list({ sessionID: currentId }, { signal: AbortSignal.timeout(8000) })
            .catch(() => null),
        ])
        if (cancelled || currentIdRef.current !== currentId) return
        if (inbox) applyInbox(currentId, inbox, epoch)
        const running = Boolean((active as Record<string, unknown> | undefined)?.[currentId])
        const idle = typeof session.time?.idle === 'number' && session.time.idle >= session.time.updated
        if (running) {
          setStatuses((prev) => (prev[currentId] === 'busy' ? prev : { ...prev, [currentId]: 'busy' }))
        } else if (idle) {
          const wasActive = statusesRef.current[currentId] !== 'idle'
          setStatuses((prev) => (prev[currentId] === 'idle' ? prev : { ...prev, [currentId]: 'idle' }))
          setCompacting(false)
          // A missed completion event must not leave the transcript one reply
          // behind; refresh once when the session becomes idle.
          if (wasActive) scheduleRefresh(currentId)
        }
      } catch {
        /* server hiccup; next tick retries */
      }
    }
    void tick()
    const timer = setInterval(tick, 1500)
    return () => {
      cancelled = true
      clearInterval(timer)
    }
  }, [health, client, currentId, scheduleRefresh, applyInbox])

  const visibleMessages = useMemo(
    () => filterVisibleMessages(messages, revert?.messageID),
    [messages, revert?.messageID],
  )
  const revertedUserCount = useMemo(
    () => countRevertedUserMessages(messages, revert?.messageID),
    [messages, revert?.messageID],
  )
  const canUndo = useMemo(() => {
    const delivered = visibleMessages.some((message) => message.role === 'user')
    const pending = pendingPrompts.some((item) => item.type === 'user' && item.text.trim())
    return delivered || pending
  }, [visibleMessages, pendingPrompts])

  const contextUsage = useMemo<ContextUsage | null>(() => {
    for (let index = visibleMessages.length - 1; index >= 0; index--) {
      const message = visibleMessages[index]
      if (message?.role !== 'assistant' || !message.tokens) continue
      const usage = message.tokens
      const total =
        (usage.input ?? 0) +
        (usage.output ?? 0) +
        (usage.reasoning ?? 0) +
        (usage.cache?.read ?? 0) +
        (usage.cache?.write ?? 0)
      if (total <= 0) continue
      const limit =
        models.find((option) => option.providerID === message.providerID && option.modelID === message.modelID)?.limit ?? null
      return { tokens: total, limit }
    }
    return null
  }, [visibleMessages, models])

  // ---- event stream ------------------------------------------------------------------------
  useEffect(() => {
    if (!serverUrl) return
    let stopped = false
    let controller: AbortController | null = null
    let modelsTimer: ReturnType<typeof setTimeout> | null = null
    let agentsTimer: ReturnType<typeof setTimeout> | null = null
    let commandsTimer: ReturnType<typeof setTimeout> | null = null
    let skillsTimer: ReturnType<typeof setTimeout> | null = null
    const scheduleModelsRefresh = () => {
      if (modelsTimer) clearTimeout(modelsTimer)
      modelsTimer = setTimeout(() => {
        modelsTimer = null
        void refreshModels()
      }, 300)
    }
    const scheduleAgentsRefresh = () => {
      if (agentsTimer) clearTimeout(agentsTimer)
      agentsTimer = setTimeout(() => {
        agentsTimer = null
        void refreshAgents()
      }, 300)
    }
    const scheduleCommandsRefresh = () => {
      if (commandsTimer) clearTimeout(commandsTimer)
      commandsTimer = setTimeout(() => {
        commandsTimer = null
        void refreshCommands()
      }, 300)
    }
    const scheduleSkillsRefresh = () => {
      if (skillsTimer) clearTimeout(skillsTimer)
      skillsTimer = setTimeout(() => {
        skillsTimer = null
        void refreshSkills()
      }, 300)
    }

    const handleEvent = (event: V2Event) => {
      const data = ((event as { data?: unknown }).data ?? {}) as Record<string, any>
      switch (event.type) {
        case 'server.connected': {
          scheduleModelsRefresh()
          scheduleAgentsRefresh()
          scheduleCommandsRefresh()
          scheduleSkillsRefresh()
          if (currentIdRef.current) {
            const id = currentIdRef.current
            void loadInbox(id)
            scheduleRefresh(id)
            void client.session
              .get({ sessionID: id }, { signal: AbortSignal.timeout(8000) })
              .then((session) => applyRevert(id, session.revert))
              .catch(() => {})
          }
          break
        }
        case 'model.updated':
        case 'provider.updated': {
          scheduleModelsRefresh()
          break
        }
        case 'agent.updated': {
          scheduleAgentsRefresh()
          break
        }
        case 'command.updated': {
          scheduleCommandsRefresh()
          break
        }
        case 'skill.updated': {
          scheduleSkillsRefresh()
          break
        }
        case 'session.status': {
          const status = data.status?.type as SessionRunStatus | undefined
          if (data.sessionID && status) setStatuses((prev) => ({ ...prev, [data.sessionID]: status }))
          break
        }
        case 'session.idle': {
          if (data.sessionID) {
            setStatuses((prev) => ({ ...prev, [data.sessionID]: 'idle' }))
            scheduleRefresh(data.sessionID)
          }
          break
        }
        case 'session.deleted': {
          if (data.sessionID) void callBackground('session.forget', { sessionID: data.sessionID }).catch(() => {})
          void refreshSessions()
          break
        }
        case 'session.created':
        case 'session.renamed':
        case 'session.archived':
        case 'session.unarchived':
        case 'session.moved':
        case 'session.forked': {
          void refreshSessions()
          break
        }
        case 'session.execution.started': {
          if (data.sessionID) setStatuses((prev) => ({ ...prev, [data.sessionID]: 'busy' }))
          break
        }
        case 'session.execution.failed': {
          const message = typeof data.error === 'string' ? data.error : (data.error?.message ?? 'session failed')
          if (!data.sessionID || data.sessionID === currentIdRef.current) {
            setLastError(message)
          }
          if (String(message).includes('Model unavailable')) scheduleModelsRefresh()
          if (data.sessionID) {
            setStatuses((prev) => ({ ...prev, [data.sessionID]: 'idle' }))
            scheduleRefresh(data.sessionID)
            void notifyChatFinished(data.sessionID, 'failed', message)
          }
          break
        }
        case 'session.execution.succeeded': {
          if (data.sessionID) {
            setStatuses((prev) => ({ ...prev, [data.sessionID]: 'idle' }))
            scheduleRefresh(data.sessionID)
            void notifyChatFinished(data.sessionID, 'done')
          }
          break
        }
        case 'session.execution.interrupted': {
          if (data.sessionID) {
            setStatuses((prev) => ({ ...prev, [data.sessionID]: 'idle' }))
            scheduleRefresh(data.sessionID)
          }
          break
        }
        case 'session.retry.scheduled': {
          if (data.sessionID) setStatuses((prev) => ({ ...prev, [data.sessionID]: 'retry' }))
          break
        }
        case 'permission.asked': {
          const permission = toPermission(data as PermissionRequest)
          if (permission.sessionID === currentIdRef.current) {
            setPermissions((prev) => (prev.some((item) => item.id === permission.id) ? prev : [...prev, permission]))
          }
          break
        }
        case 'permission.replied': {
          if (data.requestID) setPermissions((prev) => prev.filter((item) => item.id !== data.requestID))
          break
        }
        case 'form.created': {
          const form = toForm(data.form as FormInfo)
          if (form.sessionID === currentIdRef.current) {
            setForms((prev) => (prev.some((item) => item.id === form.id) ? prev : [...prev, form]))
          }
          break
        }
        case 'form.replied':
        case 'form.cancelled': {
          if (data.id) setForms((prev) => prev.filter((item) => item.id !== data.id))
          break
        }
        case 'session.usage.updated': {
          if (data.sessionID === currentIdRef.current && typeof data.cost === 'number') setSessionCost(data.cost)
          break
        }
        case 'session.revert.staged': {
          if (data.sessionID === currentIdRef.current) applyRevert(data.sessionID, data.revert as SessionRevert)
          break
        }
        case 'session.revert.cleared': {
          if (data.sessionID === currentIdRef.current) applyRevert(data.sessionID, null)
          break
        }
        case 'session.revert.committed': {
          if (data.sessionID === currentIdRef.current) {
            applyRevert(data.sessionID, null)
            void loadMessages(data.sessionID)
          }
          break
        }
        case 'session.inbox.enqueued':
        case 'session.inbox.cancelled':
        case 'session.inbox.delivery.changed': {
          if (data.sessionID === currentIdRef.current) void loadInbox(data.sessionID)
          break
        }
        case 'session.inbox.delivered': {
          if (data.sessionID === currentIdRef.current) {
            setPendingSend(null)
            void loadInbox(data.sessionID)
            scheduleRefresh(data.sessionID)
          }
          break
        }
        case 'session.compaction.started': {
          if (data.sessionID) {
            if (data.sessionID === currentIdRef.current) setCompacting(true)
            scheduleRefresh(data.sessionID)
          }
          break
        }
        case 'session.compaction.ended':
        case 'session.compaction.failed': {
          if (data.sessionID) {
            if (data.sessionID === currentIdRef.current) {
              setCompacting(false)
              if (event.type === 'session.compaction.failed') {
                const message = data.error?.message ?? data.message
                if (typeof message === 'string' && message) setLastError(message)
              }
            }
            scheduleRefresh(data.sessionID)
          }
          break
        }
        case 'session.text.delta':
        case 'session.reasoning.delta':
        case 'session.tool.called':
        case 'session.tool.success':
        case 'session.tool.failed':
        case 'session.tool.progress':
        case 'session.step.started':
        case 'session.step.ended':
        case 'session.step.streamed':
        case 'session.synthetic': {
          if (data.sessionID) scheduleRefresh(data.sessionID)
          break
        }
      }
    }

    void (async () => {
      while (!stopped) {
        controller = new AbortController()
        try {
          for await (const event of client.event.subscribe({ signal: controller.signal })) {
            if (stopped) return
            handleEvent(event as V2Event)
          }
        } catch {
          /* stream error; retry */
        }
        if (!stopped) await sleep(2500)
      }
    })()

    return () => {
      stopped = true
      controller?.abort()
      if (modelsTimer) clearTimeout(modelsTimer)
      if (agentsTimer) clearTimeout(agentsTimer)
      if (commandsTimer) clearTimeout(commandsTimer)
      if (skillsTimer) clearTimeout(skillsTimer)
      if (refreshTimer.current) {
        clearTimeout(refreshTimer.current)
        refreshTimer.current = null
      }
    }
  }, [
    client,
    serverUrl,
    refreshSessions,
    scheduleRefresh,
    refreshModels,
    refreshAgents,
    refreshCommands,
    refreshSkills,
    loadInbox,
    applyRevert,
    loadMessages,
    notifyChatFinished,
  ])

  // ---- actions -----------------------------------------------------------------------------
  const newSession = useCallback(
    async (windowIdOverride?: number | null): Promise<SessionInfo | null> => {
      try {
        // Resolve the host window now: a new session must bind to the window
        // that asked for it, not to a stale id from an earlier focus.
        const targetWindowId = windowIdOverride === undefined ? await getWindowId() : windowIdOverride
        if (targetWindowId == null) {
          setLastError(NO_WINDOW_ERROR)
          return null
        }
        // Use the project of the session this window is viewing, or the last
        // session this window owned. Never use a directory reported by the
        // shared bridge: the bridge owner may belong to a different project and
        // would bleed its context into this window.
        const current = currentIdRef.current
        const previous = current ?? (await sessionForWindow(targetWindowId))
        let directory: string | undefined
        if (previous) {
          try {
            const previousSession = await client.session.get(
              { sessionID: previous },
              { signal: AbortSignal.timeout(8000) },
            )
            directory = previousSession.location?.directory
          } catch {
            /* fall back to the server's default location */
          }
        }
        // no explicit title: opencode auto-generates a meaningful one after the first message
        const session = await client.session.create(
          { ...(directory ? { location: { directory } } : {}) },
          { signal: AbortSignal.timeout(20000) },
        )
        if (!session) return null
        const binding = await bindSessionToWindow(session.id, targetWindowId)
        if (binding !== 'ok') {
          // An unbound session would let browser tools open a stray automation
          // window instead of acting in this panel's window, and another live
          // window must never supply the context for this panel's prompt.
          setLastError(bindErrorMessage(binding))
          await refreshSessions()
          return null
        }
        await refreshSessions()
        setCurrentId(session.id)
        return session
      } catch (error) {
        setLastError(errorMessage(error))
        return null
      }
    },
    [client, refreshSessions],
  )

  const stageRevert = useCallback(
    async (sessionId: string, messageId: string): Promise<SessionRevert | null> => {
      try {
        // Rollback operations are rejected while a run is active, so stop the
        // current execution first (the same sequence opencode's /undo uses).
        await client.session
          .interrupt({ sessionID: sessionId }, { signal: AbortSignal.timeout(10000) })
          .catch(() => {})
        await client.session
          .wait({ sessionID: sessionId }, { signal: AbortSignal.timeout(60000) })
          .catch(() => {})
        if (currentIdRef.current === sessionId) {
          setStatuses((prev) => (prev[sessionId] === 'idle' ? prev : { ...prev, [sessionId]: 'idle' }))
        }
        const result = await client.session.revert.stage(
          { sessionID: sessionId, messageID: messageId },
          { signal: AbortSignal.timeout(20000) },
        )
        applyRevert(sessionId, result)
        return result
      } catch (error) {
        setLastError(errorMessage(error))
        return null
      }
    },
    [client, applyRevert],
  )

  const cancelPending = useCallback(
    async (inboxID: string): Promise<boolean> => {
      const id = currentIdRef.current
      if (!id) return false
      const previous = inboxRef.current
      inboxEpoch.current += 1
      commitInbox(previous.filter((item) => item.id !== inboxID))
      try {
        await client.session.inbox.cancel(
          { sessionID: id, inboxID },
          { signal: AbortSignal.timeout(10000) },
        )
        void loadInbox(id)
        return true
      } catch (error) {
        setLastError(errorMessage(error))
        inboxEpoch.current += 1
        commitInbox(previous)
        void loadInbox(id)
        return false
      }
    },
    [client, commitInbox, loadInbox],
  )

  const updatePendingDelivery = useCallback(
    async (inboxID: string, delivery: SessionInboxDelivery): Promise<boolean> => {
      const id = currentIdRef.current
      if (!id) return false
      const previous = inboxRef.current
      inboxEpoch.current += 1
      commitInbox(previous.map((item) => (item.id === inboxID ? { ...item, delivery } : item)))
      try {
        await client.session.inbox.update(
          { sessionID: id, inboxID, delivery },
          { signal: AbortSignal.timeout(10000) },
        )
        void loadInbox(id)
        return true
      } catch (error) {
        setLastError(errorMessage(error))
        inboxEpoch.current += 1
        commitInbox(previous)
        void loadInbox(id)
        return false
      }
    },
    [client, commitInbox, loadInbox],
  )

  const editMessage = useCallback(
    async (messageId: string): Promise<boolean> => {
      const id = currentIdRef.current
      if (!id) return false
      const pending = inboxRef.current.find((item) => item.id === messageId && item.type === 'user')
      if (pending) {
        if (!(await cancelPending(messageId))) return false
        pushDraftPatch(id, pending.text, pending.restoreFiles)
        return true
      }
      const staged = await stageRevert(id, messageId)
      if (!staged) return false
      const restored = restoreMap.current.get(messageId)
      if (restored) pushDraftPatch(id, restored.text, restored.files)
      return true
    },
    [cancelPending, pushDraftPatch, stageRevert],
  )

  const revertMessage = useCallback(
    async (messageId: string): Promise<boolean> => {
      const id = currentIdRef.current
      if (!id) return false
      const pending = inboxRef.current.find((item) => item.id === messageId)
      if (pending) return cancelPending(messageId)
      return (await stageRevert(id, messageId)) != null
    },
    [cancelPending, stageRevert],
  )

  const undo = useCallback(async (): Promise<boolean> => {
    const id = currentIdRef.current
    if (!id) {
      setLastError('Open a session to undo')
      return false
    }
    const visible = filterVisibleMessages(messagesRef.current, revertRef.current?.messageID)
    const delivered = [...visible]
      .reverse()
      .find((message) => {
        if (message.role !== 'user') return false
        const restored = restoreMap.current.get(message.id)
        return !restored || !!restored.text.trim() || restored.files.length > 0
      })
    const pending = [...inboxRef.current]
      .filter((item) => item.type === 'user' && item.text.trim())
      .sort((a, b) => b.createdAt - a.createdAt)[0]
    const deliveredTime = delivered?.time?.created ?? -1
    if (pending && pending.createdAt >= deliveredTime) return editMessage(pending.id)
    if (delivered) return editMessage(delivered.id)
    setLastError('Nothing to undo')
    return false
  }, [editMessage])

  const redo = useCallback(async (): Promise<boolean> => {
    const id = currentIdRef.current
    if (!id || !revertRef.current?.messageID) {
      setLastError('Nothing to redo')
      return false
    }
    try {
      await client.session.revert.clear({ sessionID: id }, { signal: AbortSignal.timeout(15000) })
      applyRevert(id, null)
      takeBackRestoredDraft(id)
      return true
    } catch (error) {
      setLastError(errorMessage(error))
      return false
    }
  }, [client, applyRevert, takeBackRestoredDraft])

  const forkSession = useCallback(
    async (fromMessageId?: string): Promise<boolean> => {
      const id = currentIdRef.current
      if (!id) {
        setLastError('Open a session before forking')
        return false
      }
      const restore = fromMessageId ? restoreMap.current.get(fromMessageId) : undefined
      try {
        const session = await client.session.fork(
          { sessionID: id, ...(fromMessageId ? { before: fromMessageId } : {}) },
          { signal: AbortSignal.timeout(20000) },
        )
        if (!session?.id) return false
        const binding = await bindSessionToWindow(session.id)
        if (binding !== 'ok') {
          setLastError(bindErrorMessage(binding))
          await refreshSessions()
          return false
        }
        await refreshSessions()
        setCurrentId(session.id)
        if (restore) pushDraftPatch(session.id, restore.text, restore.files)
        return true
      } catch (error) {
        setLastError(errorMessage(error))
        return false
      }
    },
    [client, refreshSessions, pushDraftPatch],
  )

  const compactSession = useCallback(
    async (delivery: SessionInboxDelivery = 'steer'): Promise<boolean> => {
      const id = currentIdRef.current
      if (!id) {
        setLastError('Open a session before compacting')
        return false
      }
      try {
        await client.session.compact(
          { sessionID: id, delivery },
          { signal: AbortSignal.timeout(15000) },
        )
        await loadInbox(id)
        return true
      } catch (error) {
        setLastError(errorMessage(error))
        return false
      }
    },
    [client, loadInbox],
  )

  const askSideQuestion = useCallback(
    (question: string): boolean => {
      const id = currentIdRef.current
      if (!id) {
        setLastError('Open a session before asking a side question')
        return false
      }
      setSideAnswer({ question, answer: null })
      void (async () => {
        try {
          const result = await client.session.generate(
            { sessionID: id, prompt: question },
            { signal: AbortSignal.timeout(180000) },
          )
          if (currentIdRef.current !== id) return
          setSideAnswer({ question, answer: result?.text ?? '' })
        } catch (error) {
          if (currentIdRef.current !== id) return
          setSideAnswer({ question, answer: null, error: errorMessage(error) })
        }
      })()
      return true
    },
    [client],
  )

  const clearSideAnswer = useCallback(() => setSideAnswer(null), [])

  const runCommand = useCallback(
    async (
      raw: string,
      attachedFiles?: Array<{ mime: string; filename: string; dataUrl: string }>,
      delivery: SessionInboxDelivery = 'steer',
      windowIdOverride?: number | null,
    ): Promise<boolean> => {
      const parsed = parseSlashCommand(raw)
      if (!parsed) return false
      const remote = commands.some((command) => command.name === parsed.name)
      if (!remote && isBuiltinCommand(parsed.name)) {
        switch (parsed.name) {
          case 'undo':
            return undo()
          case 'redo':
            return redo()
          case 'compact':
            return compactSession(delivery)
          case 'fork':
            return forkSession()
          case 'btw': {
            const question = parsed.args.trim()
            if (!question) {
              setLastError('Ask a question after /btw')
              return false
            }
            return askSideQuestion(question)
          }
          case 'rename': {
            const title = parsed.args.trim()
            const id = currentIdRef.current
            if (!title) {
              setLastError('Type /rename followed by a session title')
              return false
            }
            if (!id) {
              setLastError('Open a session before renaming it')
              return false
            }
            try {
              await client.session.update({ sessionID: id, title }, { signal: AbortSignal.timeout(10000) })
              await refreshSessions()
              return true
            } catch (error) {
              setLastError(errorMessage(error))
              return false
            }
          }
        }
      }
      if (!remote) return false
      const targetWindowId = windowIdOverride === undefined ? await getWindowId() : windowIdOverride
      if (targetWindowId == null) {
        setLastError(NO_WINDOW_ERROR)
        return false
      }
      let id = currentIdRef.current
      if (!id) {
        let creation = creatingSession.current
        if (!creation) {
          creation = newSession(targetWindowId)
          creatingSession.current = creation
          void creation.finally(() => {
            if (creatingSession.current === creation) creatingSession.current = null
          })
        }
        const session = await creation
        if (!session) return false
        id = session.id
        currentIdRef.current = id
      }
      const binding = await bindSessionToWindow(id, targetWindowId)
      if (binding !== 'ok') {
        setLastError(bindErrorMessage(binding))
        return false
      }
      const args = parsed.args
      const files = (attachedFiles ?? []).map((file) => ({ uri: file.dataUrl, name: file.filename }))
      const mentions = buildMentionAttachments(args, skills, mentionAgents)
      const attachNote = pendingAttachNotice.current === id ? BROWSER_ATTACH_NOTE : null
      if (attachNote) pendingAttachNotice.current = null
      setLastError(null)
      const wasBusy = isRunActive(statusesRef.current[id])
      if (!wasBusy) setStatuses((prev) => (prev[id] === 'busy' ? prev : { ...prev, [id]: 'busy' }))
      let committedRevert = false
      try {
        if (agent) {
          await client.session.switchAgent({ sessionID: id, agent }, { signal: AbortSignal.timeout(15000) })
        }
        if (model) {
          await client.session.switchModel(
            {
              sessionID: id,
              model: {
                providerID: model.providerID,
                id: model.modelID,
                ...(variant ? { variant } : {}),
              },
            },
            { signal: AbortSignal.timeout(15000) },
          )
        }
        if (revertRef.current?.messageID) {
          const boundary = revertRef.current.messageID
          await client.session.revert.commit({ sessionID: id }, { signal: AbortSignal.timeout(15000) })
          spliceCommittedRevert(id, boundary)
          applyRevert(id, null)
          committedRevert = true
        }
        if (attachNote) {
          // Commands cannot carry a synthetic block of their own, so queue the
          // notice without resuming; the command starts the run that reads it.
          await client.session
            .synthetic(
              { sessionID: id, text: attachNote, description: 'browser attachment', resume: false, delivery },
              { signal: AbortSignal.timeout(20000) },
            )
            .catch(() => {})
        }
        await client.session.command(
          {
            sessionID: id,
            name: parsed.name,
            text: args,
            delivery,
            ...(files.length > 0 ? { files } : {}),
            ...(mentions.agents.length > 0 ? { agents: mentions.agents } : {}),
            ...(mentions.skills.length > 0 ? { skills: mentions.skills } : {}),
          },
          { signal: AbortSignal.timeout(30000) },
        )
        inboxEpoch.current += 1
        return true
      } catch (error) {
        setLastError(errorMessage(error))
        if (!wasBusy) setStatuses((prev) => (prev[id] === 'idle' ? prev : { ...prev, [id]: 'idle' }))
        return false
      } finally {
        if (currentIdRef.current === id) {
          void loadMessages(id, committedRevert ? {} : { tail: true })
          void loadInbox(id)
        }
      }
    },
    [
      client,
      agent,
      model,
      variant,
      commands,
      skills,
      mentionAgents,
      newSession,
      loadMessages,
      undo,
      redo,
      compactSession,
      forkSession,
      askSideQuestion,
      refreshSessions,
      applyRevert,
      loadInbox,
      spliceCommittedRevert,
    ],
  )

  const setAgent = useCallback((name: string) => {
    setAgentState(name)
    void settings.lastAgent.setValue(name)
  }, [])

  const renameSession = useCallback(
    async (sessionId: string, title: string) => {
      try {
        await client.session.update({ sessionID: sessionId, title }, { signal: AbortSignal.timeout(10000) })
        await refreshSessions()
      } catch (error) {
        setLastError(errorMessage(error))
      }
    },
    [client, refreshSessions],
  )

  const deleteSession = useCallback(
    async (sessionId: string) => {
      try {
        await client.session.remove({ sessionID: sessionId }, { signal: AbortSignal.timeout(15000) })
        await callBackground('session.forget', { sessionID: sessionId }).catch(() => {})
        if (currentIdRef.current === sessionId) {
          currentIdRef.current = null
          setCurrentId(null)
        }
        await refreshSessions()
      } catch (error) {
        setLastError(errorMessage(error))
      }
    },
    [client, refreshSessions],
  )

  const send = useCallback(
    async (
      text: string,
      opts?: {
        system?: string
        files?: { mime: string; filename: string; dataUrl: string }[]
        delivery?: SessionInboxDelivery
        windowId?: number | null
      },
    ): Promise<boolean> => {
      const delivery = opts?.delivery ?? 'steer'
      if (!text.trim() && (opts?.files?.length ?? 0) === 0) return true
      const targetWindowId = opts?.windowId === undefined ? await getWindowId() : opts.windowId
      if (targetWindowId == null) {
        setLastError(NO_WINDOW_ERROR)
        return false
      }
      let id = currentIdRef.current
      if (!id) {
        let creation = creatingSession.current
        if (!creation) {
          creation = newSession(targetWindowId)
          creatingSession.current = creation
          void creation.finally(() => {
            if (creatingSession.current === creation) creatingSession.current = null
          })
        }
        const session = await creation
        if (!session) return false
        id = session.id
        currentIdRef.current = id
      }
      const binding = await bindSessionToWindow(id, targetWindowId)
      if (binding !== 'ok') {
        setLastError(bindErrorMessage(binding))
        return false
      }
      const files = (opts?.files ?? []).map((file) => ({ uri: file.dataUrl, name: file.filename }))
      const attachNote = pendingAttachNotice.current === id ? BROWSER_ATTACH_NOTE : null
      if (attachNote) pendingAttachNotice.current = null
      const system = [attachNote, opts?.system].filter(Boolean).join('\n\n')
      setLastError(null)
      setPendingSend({ text, files: (opts?.files ?? []).map((file) => file.filename) })
      const wasBusy = isRunActive(statusesRef.current[id])
      if (!wasBusy) setStatuses((prev) => (prev[id] === 'busy' ? prev : { ...prev, [id]: 'busy' }))
      let promptText = text
      let contextInboxID: string | null = null
      let committedRevert = false
      try {
        if (agent) {
          await client.session.switchAgent({ sessionID: id, agent }, { signal: AbortSignal.timeout(15000) })
        }
        if (model) {
          await client.session.switchModel(
            {
              sessionID: id,
              model: {
                providerID: model.providerID,
                id: model.modelID,
                ...(variant ? { variant } : {}),
              },
            },
            { signal: AbortSignal.timeout(15000) },
          )
        }
        if (revertRef.current?.messageID) {
          const boundary = revertRef.current.messageID
          await client.session.revert.commit({ sessionID: id }, { signal: AbortSignal.timeout(15000) })
          spliceCommittedRevert(id, boundary)
          applyRevert(id, null)
          committedRevert = true
        }
        if (system) {
          // A queued prompt should carry its context with it, so fold inline
          // instead of admitting a separate synthetic item that could land
          // while the current run is still working.
          if (delivery === 'steer') {
            try {
              // resume:false queues the context without starting a run of its
              // own. The prompt below starts one run that delivers the context
              // first, then the user's message.
              const context = await client.session.synthetic(
                {
                  sessionID: id,
                  text: system,
                  description: attachNote ? 'browser attachment' : 'browser page context',
                  resume: false,
                  delivery,
                },
                { signal: AbortSignal.timeout(20000) },
              )
              contextInboxID = context.id
            } catch {
              promptText = `<browser-context>\n${system}\n</browser-context>\n\n${text}`
            }
          } else {
            promptText = `<browser-context>\n${system}\n</browser-context>\n\n${text}`
          }
        }
        const mentions = buildMentionAttachments(text, skills, mentionAgents, promptText.length - text.length)
        await client.session.prompt(
          {
            sessionID: id,
            text: promptText,
            delivery,
            ...(files.length > 0 ? { files } : {}),
            ...(mentions.agents.length > 0 ? { agents: mentions.agents } : {}),
            ...(mentions.skills.length > 0 ? { skills: mentions.skills } : {}),
          },
          { signal: AbortSignal.timeout(120000) },
        )
        inboxEpoch.current += 1
        await loadInbox(id)
        return true
      } catch (error) {
        if (contextInboxID) {
          void client.session.inbox
            .cancel({ sessionID: id, inboxID: contextInboxID }, { signal: AbortSignal.timeout(10000) })
            .catch(() => {})
        }
        setLastError(errorMessage(error))
        if (!wasBusy) setStatuses((prev) => (prev[id] === 'idle' ? prev : { ...prev, [id]: 'idle' }))
        return false
      } finally {
        setPendingSend(null)
        if (currentIdRef.current === id) {
          void loadMessages(id, committedRevert ? {} : { tail: true })
        }
      }
    },
    [
      client,
      model,
      agent,
      variant,
      loadMessages,
      newSession,
      windowId,
      skills,
      mentionAgents,
      loadInbox,
      applyRevert,
      spliceCommittedRevert,
    ],
  )

  const abort = useCallback(async () => {
    const id = currentIdRef.current
    if (!id) return
    // Make the stop button immediate: the V2 event arrives a moment later.
    setStatuses((prev) => ({ ...prev, [id]: 'idle' }))
    setPendingSend(null)
    try {
      await client.session.interrupt({ sessionID: id }, { signal: AbortSignal.timeout(10000) })
    } catch (error) {
      setLastError(errorMessage(error))
      setStatuses((prev) => ({ ...prev, [id]: 'busy' }))
    } finally {
      if (currentIdRef.current === id) void loadMessages(id, { tail: true })
    }
  }, [client, loadMessages])

  const replyPermission = useCallback(
    async (permission: PendingPermission, response: 'once' | 'always' | 'reject') => {
      setPermissions((prev) => prev.filter((item) => item.id !== permission.id))
      try {
        await client.permission.reply(
          { sessionID: permission.sessionID, requestID: permission.id, decision: response },
          { signal: AbortSignal.timeout(10000) },
        )
      } catch (error) {
        setLastError(errorMessage(error))
      }
    },
    [client],
  )

  const replyForm = useCallback(
    async (form: PendingForm, answer: Record<string, string | number | boolean | string[]>) => {
      setForms((prev) => prev.filter((item) => item.id !== form.id))
      try {
        await client.session.form.reply(
          { sessionID: form.sessionID, formID: form.id, answer },
          { signal: AbortSignal.timeout(15000) },
        )
      } catch (error) {
        setLastError(errorMessage(error))
      }
    },
    [client],
  )

  const cancelForm = useCallback(
    async (form: PendingForm) => {
      setForms((prev) => prev.filter((item) => item.id !== form.id))
      try {
        await client.session.form.cancel(
          { sessionID: form.sessionID, formID: form.id },
          { signal: AbortSignal.timeout(10000) },
        )
      } catch (error) {
        setLastError(errorMessage(error))
      }
    },
    [client],
  )

  const chooseModel = useCallback((value: string) => {
    const option = modelsRef.current.find((item) => item.value === value)
    if (!option) return
    setModel({ providerID: option.providerID, modelID: option.modelID })
    void settings.lastModel.setValue({ providerID: option.providerID, modelID: option.modelID })
  }, [])

  // restore the saved effort/variant per model
  useEffect(() => {
    if (!model) {
      setVariantState(null)
      return
    }
    let cancelled = false
    void (async () => {
      const option = modelsRef.current.find(
        (item) => item.providerID === model.providerID && item.modelID === model.modelID,
      )
      const map = await settings.variantByModel.getValue()
      const saved = map[`${model.providerID}/${model.modelID}`]
      if (cancelled) return
      setVariantState(saved && option?.variants.includes(saved) ? saved : null)
    })()
    return () => {
      cancelled = true
    }
  }, [model?.providerID, model?.modelID, models])

  const chooseVariant = useCallback(
    async (value: string | null) => {
      setVariantState(value)
      if (!model) return
      const key = `${model.providerID}/${model.modelID}`
      const map = await settings.variantByModel.getValue()
      const next = { ...map }
      if (value) next[key] = value
      else delete next[key]
      await settings.variantByModel.setValue(next)
    },
    [model],
  )

  /**
   * Switch this panel to a session. Sessions owned by another live Chrome
   * window are refused, except run sessions that belong to an automation
   * window, which stay readable here.
   */
  const selectSession = useCallback(
    async (sessionId: string) => {
      if (!sessionId) return
      const targetWindowId = (await getWindowId()) ?? windowId
      if (targetWindowId != null) {
        const taken = await sessionsBoundToOtherWindows(targetWindowId)
        if (taken.has(sessionId)) {
          const owner = await windowForSession(sessionId)
          if (owner != null && !(await isAutomationWindowId(owner))) {
            setLastError(OTHER_WINDOW_ERROR)
            return
          }
        }
      }
      setLastError(null)
      // An unowned session came from outside this browser (the desktop app or
      // the CLI). The agent must learn it can now drive this window, so queue
      // the notice for the next message sent from this panel.
      if ((await windowForSession(sessionId).catch(() => undefined)) == null) {
        pendingAttachNotice.current = sessionId
      }
      // A session that started in the desktop app or the CLI already has a
      // model, agent, and reasoning variant. Adopt them so continuing it here
      // does not silently switch the conversation to this panel's defaults.
      try {
        const info = await client.session.get({ sessionID: sessionId }, { signal: AbortSignal.timeout(8000) })
        const option = info.model
          ? modelsRef.current.find(
              (item) => item.providerID === info.model?.providerID && item.modelID === info.model?.id,
            )
          : undefined
        if (option) {
          const sessionVariant = info.model?.variant
          if (sessionVariant && sessionVariant !== 'default' && option.variants.includes(sessionVariant)) {
            const key = `${option.providerID}/${option.modelID}`
            const map = await settings.variantByModel.getValue().catch(() => ({}))
            await settings.variantByModel.setValue({ ...map, [key]: sessionVariant }).catch(() => {})
            setVariantState(sessionVariant)
          }
          setModel({ providerID: option.providerID, modelID: option.modelID })
          void settings.lastModel.setValue({ providerID: option.providerID, modelID: option.modelID })
        }
        if (info.agent && agentsRef.current.some((entry) => entry.id === info.agent)) {
          setAgentState(info.agent)
          void settings.lastAgent.setValue(info.agent)
        }
      } catch {
        /* keep this panel's current selection */
      }
      setCurrentId(sessionId)
    },
    [client, windowId],
  )

  const clearError = useCallback(() => setLastError(null), [])

  const visibleSessions = useMemo(
    () => sessions.filter((session) => !otherWindowSessions.has(session.id) || session.id === currentId),
    [sessions, otherWindowSessions, currentId],
  )

  const mergedCommands = useMemo(() => mergeCommands(commands), [commands])

  return {
    health,
    sessions: visibleSessions,
    sessionsLoaded,
    currentId,
    setCurrentId,
    selectSession,
    messages: visibleMessages,
    parts,
    statuses,
    permissions,
    forms,
    sessionCost,
    contextUsage,
    models,
    refreshModels,
    commands: mergedCommands,
    skills,
    agents,
    mentionAgents,
    agent,
    setAgent,
    variant,
    chooseVariant,
    model,
    chooseModel,
    lastError,
    clearError,
    newSession,
    send,
    pendingSend,
    pendingPrompts,
    revert,
    revertedUserCount,
    canUndo,
    sideAnswer,
    compacting,
    draftPatch,
    undo,
    redo,
    editMessage,
    revertMessage,
    forkSession,
    compactSession,
    askSideQuestion,
    clearSideAnswer,
    updatePendingDelivery,
    cancelPending,
    renameSession,
    deleteSession,
    runCommand,
    abort,
    replyPermission,
    replyForm,
    cancelForm,
    refreshSessions,
  }
}
