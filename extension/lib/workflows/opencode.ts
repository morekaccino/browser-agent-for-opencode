import { OpenCode } from '@opencode/client'
import type { SessionInfo, SessionMessageInfo } from '@opencode/client'
import { basicAuthHeader } from '../auth'
import { settings } from '../settings'

export interface SessionStatusEntry {
  type: 'idle' | 'busy' | 'retry'
  attempt?: number
  message?: string
}

export interface PermissionRequest {
  id: string
  sessionID: string
  permission?: string
  patterns?: string[]
  metadata?: Record<string, unknown>
}

export interface FormRequest {
  id: string
  sessionID: string
}

export interface SessionMessageRow {
  info: {
    id: string
    role: 'user' | 'assistant'
    time?: { created?: number; completed?: number }
    summary?: boolean
    error?: { name?: string; message?: string; data?: { message?: string } }
    cost?: number
    tokens?: {
      input?: number
      output?: number
      reasoning?: number
      cache?: { read?: number; write?: number }
    }
    providerID?: string
    modelID?: string
  }
  parts: {
    type: string
    text?: string
    synthetic?: boolean
  }[]
}

export interface PromptBody {
  messageID?: string
  model?: { providerID: string; modelID: string }
  agent?: string
  system?: string
  variant?: string
  tools?: Record<string, boolean>
  parts: { type: 'text'; text: string }[]
}

export interface CreatedSession {
  id: string
  title?: string
}

async function client() {
  const [url, username, password] = await Promise.all([
    settings.opencodeUrl.getValue(),
    settings.opencodeUsername.getValue(),
    settings.opencodePassword.getValue(),
  ])
  const headers =
    username || password
      ? { Authorization: basicAuthHeader(username || 'opencode', password) }
      : undefined
  return OpenCode.make({
    baseUrl: url.replace(/\/$/, ''),
    ...(headers ? { headers } : {}),
  })
}

function adaptMessage(row: SessionMessageInfo): SessionMessageRow | null {
  if (row.type === 'user') {
    return {
      info: {
        id: row.id,
        role: 'user',
        time: { created: row.time?.created },
      },
      parts: [{ type: 'text', text: row.text }],
    }
  }
  if (row.type !== 'assistant') return null

  const parts: SessionMessageRow['parts'] = []
  for (const item of row.content ?? []) {
    if (item.type === 'text') parts.push({ type: 'text', text: item.text })
    else if (item.type === 'reasoning') parts.push({ type: 'reasoning', text: item.text })
    else if (item.type === 'tool') parts.push({ type: 'tool', text: '' })
  }

  return {
    info: {
      id: row.id,
      role: 'assistant',
      time: { created: row.time?.created, completed: row.time?.completed },
      error: row.error ? { name: row.error.type, message: row.error.message } : undefined,
      cost: row.cost,
      tokens: row.tokens
        ? {
            input: row.tokens.input,
            output: row.tokens.output,
            reasoning: row.tokens.reasoning,
            cache: row.tokens.cache,
          }
        : undefined,
      providerID: row.model?.providerID,
      modelID: row.model?.id,
    },
    parts,
  }
}

export async function health(): Promise<boolean> {
  try {
    const api = await client()
    await api.server.info({ signal: AbortSignal.timeout(4_000) })
    return true
  } catch {
    return false
  }
}

export async function createSession(title: string): Promise<CreatedSession> {
  const api = await client()
  // No directory from the shared bridge: a workflow must not run in whichever
  // project happened to own the bridge.
  const session: SessionInfo = await api.session.create(
    { title },
    { signal: AbortSignal.timeout(20_000) },
  )
  return { id: session.id, title: session.title }
}

/** Pick the requested model, or the server default when the catalog no longer has it. */
async function resolveModel(
  api: Awaited<ReturnType<typeof client>>,
  preferred: { providerID: string; modelID: string },
): Promise<{ providerID: string; modelID: string; variants: string[] }> {
  try {
    const result = await api.model.list(undefined, { signal: AbortSignal.timeout(10_000) })
    const available = (result.data ?? []).filter((entry) => entry.enabled !== false)
    const match = available.find(
      (entry) => entry.providerID === preferred.providerID && entry.modelID === preferred.modelID,
    )
    if (match) {
      return {
        providerID: match.providerID,
        modelID: match.modelID,
        variants: (match.variants ?? []).map((item) => item.id),
      }
    }
    const fallback = await api.model.default(undefined, { signal: AbortSignal.timeout(10_000) }).catch(() => null)
    const fallbackModel = fallback?.data
    const preferredFallback = fallbackModel
      ? available.find(
          (entry) =>
            entry.providerID === fallbackModel.providerID && entry.modelID === fallbackModel.modelID,
        )
      : undefined
    const pick = preferredFallback ?? available[0]
    if (!pick) return { ...preferred, variants: [] }
    return {
      providerID: pick.providerID,
      modelID: pick.modelID,
      variants: (pick.variants ?? []).map((item) => item.id),
    }
  } catch {
    return { ...preferred, variants: [] }
  }
}

/** Pick the requested agent, or a primary agent when the catalog no longer has it. */
async function resolveAgent(
  api: Awaited<ReturnType<typeof client>>,
  preferred: string,
): Promise<string | null> {
  try {
    const result = await api.agent.list(undefined, { signal: AbortSignal.timeout(10_000) })
    const primary = (result.data ?? []).filter((entry) => entry.mode === 'primary' && !entry.hidden)
    if (primary.some((entry) => entry.id === preferred)) return preferred
    const fallback = primary.find((entry) => entry.id === 'build') ?? primary[0]
    return fallback?.id ?? null
  } catch {
    return preferred
  }
}

export async function promptAsync(sessionId: string, body: PromptBody): Promise<void> {
  const api = await client()
  if (body.agent) {
    const resolvedAgent = await resolveAgent(api, body.agent)
    if (resolvedAgent) {
      await api.session.switchAgent(
        { sessionID: sessionId, agent: resolvedAgent },
        { signal: AbortSignal.timeout(15_000) },
      )
    }
  }
  if (body.model) {
    const resolved = await resolveModel(api, body.model)
    const variant = body.variant && resolved.variants.includes(body.variant) ? body.variant : undefined
    await api.session.switchModel(
      {
        sessionID: sessionId,
        model: {
          providerID: resolved.providerID,
          id: resolved.modelID,
          ...(variant ? { variant } : {}),
        },
      },
      { signal: AbortSignal.timeout(15_000) },
    )
  }

  const text = body.parts.map((part) => part.text).join('\n\n')
  let promptText = text
  if (body.system) {
    try {
      // Queue the system prompt without starting its own run; the workflow
      // prompt below starts one run that receives the context first.
      await api.session.synthetic(
        { sessionID: sessionId, text: body.system, description: 'workflow system prompt', resume: false },
        { signal: AbortSignal.timeout(20_000) },
      )
    } catch {
      promptText = `${body.system}\n\n${text}`
    }
  }

  await api.session.prompt({ sessionID: sessionId, text: promptText }, { signal: AbortSignal.timeout(120_000) })
}

export async function sessionStatuses(): Promise<Record<string, SessionStatusEntry>> {
  const api = await client()
  const active = await api.session.active({ signal: AbortSignal.timeout(10_000) })
  const statuses: Record<string, SessionStatusEntry> = {}
  for (const sessionId of Object.keys(active ?? {})) statuses[sessionId] = { type: 'busy' }
  return statuses
}

export async function sessionMessages(sessionId: string): Promise<SessionMessageRow[]> {
  const api = await client()
  const rows: SessionMessageInfo[] = []
  let cursor: string | undefined
  for (let page = 0; page < 10; page++) {
    const result = await api.message.list(
      cursor ? { sessionID: sessionId, cursor } : { sessionID: sessionId, limit: 100, order: 'asc' },
      { signal: AbortSignal.timeout(20_000) },
    )
    rows.push(...result.data)
    cursor = result.cursor.next ?? undefined
    if (!cursor || result.data.length === 0) break
  }
  return rows.map(adaptMessage).filter((row): row is SessionMessageRow => row != null)
}

export async function abortSession(sessionId: string): Promise<void> {
  const api = await client()
  await api.session.interrupt({ sessionID: sessionId }, { signal: AbortSignal.timeout(10_000) })
}

export async function listPermissions(): Promise<PermissionRequest[]> {
  const api = await client()
  const result = await api.permission.request.list(undefined, { signal: AbortSignal.timeout(8_000) })
  return (result.data ?? []).map((request) => ({
    id: request.id,
    sessionID: request.sessionID,
    permission: request.action,
    patterns: request.resources,
    metadata: request.metadata as Record<string, unknown> | undefined,
  }))
}

export async function replyPermission(
  sessionId: string,
  permissionId: string,
  response: 'once' | 'always' | 'reject',
): Promise<void> {
  const api = await client()
  await api.permission.reply(
    { sessionID: sessionId, requestID: permissionId, decision: response },
    { signal: AbortSignal.timeout(10_000) },
  )
}

export async function listForms(sessionId: string): Promise<FormRequest[]> {
  const api = await client()
  const forms = await api.session.form.list({ sessionID: sessionId }, { signal: AbortSignal.timeout(8_000) })
  return (forms ?? []).map((form) => ({ id: form.id, sessionID: form.sessionID }))
}

export async function cancelForm(sessionId: string, formId: string): Promise<void> {
  const api = await client()
  await api.session.form.cancel(
    { sessionID: sessionId, formID: formId },
    { signal: AbortSignal.timeout(10_000) },
  )
}

export function assistantErrorMessage(error: SessionMessageRow['info']['error']): string | null {
  if (!error) return null
  return error.message ?? error.data?.message ?? error.name ?? 'assistant error'
}
