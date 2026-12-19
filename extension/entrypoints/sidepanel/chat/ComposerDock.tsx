import { useEffect, useRef, useState } from 'react'
import type { AttachedFile } from '../attachments'
import type { DraftPatch, MentionAgentOption, ModelOption, SkillOption } from '../useOpencode'
import type { LayoutMode } from '../design/useLayoutMode'
import { Chip, IconButton } from '../design/primitives'
import { ModelSheet } from './ModelSheet'
import { ComposerOptionsSheet } from './ComposerOptionsSheet'
import { ProviderAvatar } from './ProviderAvatar'
import { Icon } from '../design/Icon'

const MAX_FILE_BYTES = 8 * 1024 * 1024

interface ComposerDraft {
  text: string
  files: AttachedFile[]
}

const DRAFT_LIMIT = 10
const NO_SESSION_KEY = '__no_session__'
const drafts = new Map<string, ComposerDraft>()

function draftKey(sessionId: string | null): string {
  return sessionId ?? NO_SESSION_KEY
}

function readDraft(key: string): ComposerDraft | undefined {
  const draft = drafts.get(key)
  if (!draft) return undefined
  // Refresh LRU order without copying the attachments.
  drafts.delete(key)
  drafts.set(key, draft)
  return draft
}

function saveDraft(key: string, draft: ComposerDraft): void {
  drafts.delete(key)
  if (!draft.text && draft.files.length === 0) return
  drafts.set(key, draft)
  while (drafts.size > DRAFT_LIMIT) {
    const oldest = drafts.keys().next().value
    if (oldest === undefined) break
    drafts.delete(oldest)
  }
}

function readFileAsAttachment(file: File): Promise<AttachedFile | null> {
  if (file.size > MAX_FILE_BYTES) return Promise.resolve(null)
  return new Promise((resolve) => {
    const reader = new FileReader()
    reader.onload = () =>
      resolve({
        mime: file.type || 'application/octet-stream',
        filename: file.name,
        dataUrl: String(reader.result),
        size: file.size,
      })
    reader.onerror = () => resolve(null)
    reader.readAsDataURL(file)
  })
}

export function ComposerDock({
  disabled,
  busy,
  sessionId,
  models,
  modelValue,
  onModelChange,
  onModelsRefresh,
  includeContext,
  contextLabel,
  onOpenContext,
  showContextChip = true,
  commands,
  skills,
  mentionAgents,
  agents,
  agent,
  onAgentChange,
  variant,
  onVariantChange,
  onSend,
  onStop,
  draftPatch,
  mode,
}: {
  disabled: boolean
  busy: boolean
  sessionId: string | null
  models: ModelOption[]
  modelValue: string
  onModelChange: (value: string) => void
  onModelsRefresh: () => void
  includeContext: boolean
  contextLabel: string
  onOpenContext: () => void
  showContextChip?: boolean
  commands: Array<{ name: string; description?: string }>
  skills: SkillOption[]
  mentionAgents: MentionAgentOption[]
  agents: Array<{ id: string; name: string; description?: string }>
  agent: string
  onAgentChange: (value: string) => void
  variant: string | null
  onVariantChange: (value: string | null) => void
  onSend: (text: string, files: AttachedFile[], delivery: 'steer' | 'queue') => Promise<boolean>
  onStop: () => void
  draftPatch?: DraftPatch | null
  mode: LayoutMode
}) {
  const [text, setText] = useState(() => readDraft(draftKey(sessionId))?.text ?? '')
  const [files, setFiles] = useState<AttachedFile[]>(() => readDraft(draftKey(sessionId))?.files ?? [])
  const [suggestIndex, setSuggestIndex] = useState(0)
  const [suggestDismissed, setSuggestDismissed] = useState(false)
  const [cursor, setCursor] = useState(0)
  const [modelOpen, setModelOpen] = useState(false)
  const [optionsOpen, setOptionsOpen] = useState(false)
  const [dragOver, setDragOver] = useState(false)
  const [submitting, setSubmitting] = useState(false)
  const [attachError, setAttachError] = useState<string | null>(null)
  const textareaRef = useRef<HTMLTextAreaElement>(null)
  const fileInputRef = useRef<HTMLInputElement>(null)
  const sessionRef = useRef<string | null | undefined>(undefined)
  const appliedPatchRef = useRef(0)
  const restoredRecords = useRef(
    new Map<string, { text: string; files: AttachedFile[]; hadExistingText: boolean }>(),
  )
  const latestRef = useRef({ text, files })
  latestRef.current = { text, files }

  const currentModel = models.find((model) => model.value === modelValue)
  const currentAgent = agents.find((entry) => entry.id === agent)
  const currentVariants = currentModel?.variants ?? []

  useEffect(() => {
    const previous = sessionRef.current
    const previousKey = previous !== undefined ? draftKey(previous) : undefined
    const next = readDraft(draftKey(sessionId))
    if (!next && previousKey === NO_SESSION_KEY) {
      // A session was just created while a draft existed. Keep that draft
      // instead of dropping it when the composer switches to the new session.
      saveDraft(draftKey(sessionId), latestRef.current)
      drafts.delete(NO_SESSION_KEY)
      setText(latestRef.current.text)
      setCursor(latestRef.current.text.length)
      setFiles(latestRef.current.files)
    } else {
      const nextText = next?.text ?? ''
      setText(nextText)
      setCursor(nextText.length)
      setFiles(next?.files ?? [])
    }
    setSuggestDismissed(false)
    sessionRef.current = sessionId
    return () => {
      if (sessionRef.current !== undefined) {
        saveDraft(draftKey(sessionRef.current), latestRef.current)
      }
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [sessionId])

  useEffect(() => {
    if (!attachError) return
    const timer = setTimeout(() => setAttachError(null), 4000)
    return () => clearTimeout(timer)
  }, [attachError])

  useEffect(() => {
    const element = textareaRef.current
    if (!element) return
    element.style.height = '0px'
    element.style.height = `${Math.min(Math.max(element.scrollHeight, 44), 168)}px`
  }, [text])

  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      if ((event.metaKey || event.ctrlKey) && event.key.toLowerCase() === 'k') {
        event.preventDefault()
        textareaRef.current?.focus()
      }
    }
    document.addEventListener('keydown', onKeyDown)
    return () => document.removeEventListener('keydown', onKeyDown)
  }, [])

  type Suggestion = {
    id: string
    kind: 'command' | 'skill' | 'agent'
    token: string
    label: string
    description?: string
  }
  const suggestionScore = (token: string, description: string | undefined, query: string) => {
    if (!query) return 0
    const value = token.toLowerCase()
    if (value.startsWith(query)) return 0
    if (value.includes(query)) return 1
    if ((description ?? '').toLowerCase().includes(query)) return 2
    return 3
  }

  const beforeCursor = text.slice(0, cursor)
  const mentionMatch = !suggestDismissed ? beforeCursor.match(/(?:^|\s)@([^@]*)$/) : null
  let mentionStart = -1
  let mentionQuery = ''
  if (mentionMatch) {
    const rawQuery = mentionMatch[1] ?? ''
    const trimmed = rawQuery.trim()
    const multiWordPrefix =
      !/\s/.test(rawQuery) ||
      (!/\s$/.test(rawQuery) &&
        !!trimmed &&
        [...skills.map((skill) => skill.id), ...mentionAgents.map((agent) => agent.name)].some((token) =>
          token.toLowerCase().startsWith(trimmed.toLowerCase()),
        ))
    if (multiWordPrefix) {
      mentionStart = cursor - rawQuery.length - 1
      mentionQuery = trimmed.toLowerCase()
    }
  }

  const slashMatch = !suggestDismissed ? text.match(/^\/(\S*)$/) : null
  const slashQuery = slashMatch ? (slashMatch[1] ?? '').toLowerCase() : ''
  const suggestionMode: 'command' | 'mention' | null =
    mentionStart >= 0 ? 'mention' : slashMatch ? 'command' : null
  const suggestions: Suggestion[] =
    suggestionMode === 'mention'
      ? [
          ...skills.map((skill) => ({
            id: `skill:${skill.id}`,
            kind: 'skill' as const,
            token: skill.id,
            label: `@${skill.id}`,
            description: skill.description,
          })),
          ...mentionAgents.map((agent) => ({
            id: `agent:${agent.name}`,
            kind: 'agent' as const,
            token: agent.name,
            label: `@${agent.name}`,
            description: agent.description,
          })),
        ]
          .map((item) => ({ item, score: suggestionScore(item.token, item.description, mentionQuery) }))
          .filter(({ score }) => score < 3)
          .sort((a, b) => a.score - b.score)
          .slice(0, 12)
          .map(({ item }) => item)
      : suggestionMode === 'command'
        ? commands
            .map((command) => ({
              id: `command:${command.name}`,
              kind: 'command' as const,
              token: command.name,
              label: `/${command.name}`,
              description: command.description,
            }))
            .map((item) => ({ item, score: suggestionScore(item.token, item.description, slashQuery) }))
            .filter(({ score }) => score < 3)
            .sort((a, b) => a.score - b.score)
            .slice(0, 12)
            .map(({ item }) => item)
        : []
  const activeSuggestIndex = Math.min(suggestIndex, Math.max(suggestions.length - 1, 0))

  const focusAt = (position: number) => {
    requestAnimationFrame(() => {
      const element = textareaRef.current
      if (!element) return
      element.focus()
      element.setSelectionRange(position, position)
    })
  }

  useEffect(() => {
    if (!draftPatch || draftPatch.sessionId !== sessionId) return
    if (draftPatch.nonce <= appliedPatchRef.current) return
    appliedPatchRef.current = draftPatch.nonce
    const before = latestRef.current
    if (draftPatch.kind === 'restore') {
      const hadExistingText = before.text.length > 0
      const insertedText = draftPatch.text
      const nextText = insertedText ? (before.text ? `${before.text}\n\n${insertedText}` : insertedText) : before.text
      const nextFiles = [...before.files, ...draftPatch.files]
      setText(nextText)
      setFiles(nextFiles)
      setCursor(nextText.length)
      setSuggestDismissed(false)
      restoredRecords.current.set(sessionId, { text: insertedText, files: draftPatch.files, hadExistingText })
      focusAt(nextText.length)
      return
    }
    const record = restoredRecords.current.get(sessionId)
    if (!record) return
    restoredRecords.current.delete(sessionId)
    let nextText = before.text
    let removedText = false
    if (record.text && nextText.endsWith(record.text)) {
      nextText = nextText.slice(0, nextText.length - record.text.length)
      if (record.hadExistingText && nextText.endsWith('\n\n')) nextText = nextText.slice(0, -2)
      removedText = true
    }
    let nextFiles = before.files
    for (let i = record.files.length - 1; i >= 0; i--) {
      const file = record.files[i]
      if (!file) continue
      if (nextFiles[nextFiles.length - 1] !== file) break
      nextFiles = nextFiles.slice(0, -1)
    }
    if (removedText) {
      setText(nextText)
      setCursor(nextText.length)
    }
    if (nextFiles !== before.files) setFiles(nextFiles)
  }, [draftPatch, sessionId])

  const pickCommand = (name: string) => {
    const next = `/${name} `
    setText(next)
    setCursor(next.length)
    setSuggestIndex(0)
    setSuggestDismissed(false)
    focusAt(next.length)
  }

  const pickMention = (token: string) => {
    const start = mentionStart >= 0 ? mentionStart : cursor
    const before = text.slice(0, start)
    const after = text.slice(cursor).replace(/^\s+/, '')
    const inserted = `@${token} `
    const next = `${before}${inserted}${after}`
    const position = before.length + inserted.length
    setText(next)
    setCursor(position)
    setSuggestIndex(0)
    setSuggestDismissed(false)
    focusAt(position)
  }

  const pickSuggestion = (item: Suggestion) => {
    if (item.kind === 'command') pickCommand(item.token)
    else pickMention(item.token)
  }

  const addFiles = async (incoming: File[]) => {
    const attachments = (await Promise.all(incoming.map(readFileAsAttachment))).filter(
      (file): file is AttachedFile => !!file,
    )
    if (attachments.length < incoming.length) setAttachError('Some files were skipped (8 MB limit).')
    if (attachments.length > 0) setFiles((previous) => [...previous, ...attachments])
  }

  const submit = async (delivery: 'steer' | 'queue' = 'steer') => {
    const trimmed = text.trim()
    if ((!trimmed && files.length === 0) || disabled || submitting) return
    const sendingFiles = files
    setText('')
    setCursor(0)
    setFiles([])
    setSuggestDismissed(false)
    setSubmitting(true)
    const ok = await onSend(trimmed, sendingFiles, delivery)
    setSubmitting(false)
    if (!ok) {
      setText(trimmed)
      setCursor(trimmed.length)
      setFiles(sendingFiles)
      textareaRef.current?.focus()
    }
  }

  return (
    <div
      className={`composer-dock${dragOver ? ' is-dragging' : ''}`}
      onDragOver={(event) => {
        event.preventDefault()
        setDragOver(true)
      }}
      onDragLeave={(event) => {
        const next = event.relatedTarget as Node | null
        if (!next || !event.currentTarget.contains(next)) setDragOver(false)
      }}
      onDrop={(event) => {
        event.preventDefault()
        setDragOver(false)
        void addFiles(Array.from(event.dataTransfer.files))
      }}
    >
      {dragOver ? (
        <div className="composer-drop" aria-hidden="true">
          <Icon name="upload_file" className="lg" />
          Drop files to attach
        </div>
      ) : null}

      {suggestions.length > 0 ? (
        <div
          className="composer-suggestions"
          role="listbox"
          aria-label={suggestionMode === 'command' ? 'Commands' : 'Skills and agents'}
        >
          {suggestions.map((item, index) => (
            <button
              key={item.id}
              type="button"
              role="option"
              aria-selected={index === activeSuggestIndex}
              className={`composer-suggestion${index === activeSuggestIndex ? ' is-selected' : ''}`}
              onMouseDown={(event) => {
                event.preventDefault()
                pickSuggestion(item)
              }}
            >
              <code>{item.label}</code>
              <span className="composer-suggestion-kind">{item.kind}</span>
              {item.description ? <span className="composer-suggestion-desc">{item.description}</span> : null}
            </button>
          ))}
        </div>
      ) : null}

      <div className={`composer-surface${busy ? ' is-busy' : ''}`} aria-busy={busy}>
        {files.length > 0 ? (
          <div className="composer-attachments">
            {files.map((file, index) => (
              <Chip
                key={`${file.filename}-${index}`}
                icon="draft"
                label={`${file.filename} · ${Math.max(1, Math.round(file.size / 1024))}KB`}
                trailingIcon="close"
                onTrailingClick={() => setFiles((previous) => previous.filter((_, i) => i !== index))}
                className="attachment-chip"
              />
            ))}
          </div>
        ) : null}
        {attachError ? (
          <div className="composer-attach-error" role="status">
            {attachError}
          </div>
        ) : null}

        <textarea
          ref={textareaRef}
          value={text}
          rows={1}
          className="composer-input"
          aria-label="Message"
          placeholder={
            disabled
              ? 'Connect opencode to start'
              : busy
                ? 'Steer the active run… (Ctrl+Enter to queue)'
                : 'Ask anything… (/ commands · @ skills)'
          }
          disabled={disabled}
          title={
            busy
              ? 'Enter to steer · Ctrl+Enter to queue · Shift+Enter for a new line · Esc to stop'
              : 'Enter to send · Shift+Enter for a new line · / commands · @ skills and agents · ⌘K to focus · Esc to stop while working'
          }
          onSelect={(event) => setCursor(event.currentTarget.selectionStart ?? 0)}
          onClick={(event) => setCursor(event.currentTarget.selectionStart ?? 0)}
          onChange={(event) => {
            setText(event.target.value)
            setCursor(event.target.selectionStart ?? event.target.value.length)
            setSuggestIndex(0)
            setSuggestDismissed(false)
          }}
          onPaste={(event) => {
            const items = event.clipboardData?.items
            if (!items) return
            const pasted: File[] = []
            for (const item of Array.from(items)) {
              if (item.kind !== 'file') continue
              const file = item.getAsFile()
              if (file) pasted.push(file)
            }
            if (pasted.length > 0) {
              event.preventDefault()
              void addFiles(pasted)
            }
          }}
          onKeyDown={(event) => {
            if (suggestions.length > 0) {
              if (event.key === 'ArrowDown') {
                event.preventDefault()
                setSuggestIndex((activeSuggestIndex + 1) % suggestions.length)
                return
              }
              if (event.key === 'ArrowUp') {
                event.preventDefault()
                setSuggestIndex((activeSuggestIndex - 1 + suggestions.length) % suggestions.length)
                return
              }
              if (event.key === 'Tab' || (event.key === 'Enter' && !event.ctrlKey && !event.metaKey)) {
                event.preventDefault()
                const suggestion = suggestions[activeSuggestIndex]
                if (suggestion) pickSuggestion(suggestion)
                return
              }
              if (event.key === 'Escape') {
                event.preventDefault()
                setSuggestDismissed(true)
                return
              }
            }
            if (event.key === 'Escape' && busy) {
              event.preventDefault()
              onStop()
              return
            }
            if (event.key === 'Enter' && !event.shiftKey) {
              event.preventDefault()
              const queue = (event.ctrlKey || event.metaKey) && !event.altKey
              void submit(queue ? 'queue' : 'steer')
            }
          }}
        />

        <div className="composer-controls">
          <input
            ref={fileInputRef}
            type="file"
            multiple
            hidden
            onChange={(event) => {
              void addFiles(Array.from(event.target.files ?? []))
              event.target.value = ''
            }}
          />
          <IconButton
            icon="attach_file"
            label="Attach files"
            variant="ghost"
            onClick={() => fileInputRef.current?.click()}
          />
          <button
            type="button"
            className="composer-chip model-chip"
            onClick={() => {
              onModelsRefresh()
              setModelOpen(true)
            }}
            disabled={disabled}
            title={currentModel?.label ?? 'Choose a model'}
          >
            {currentModel ? <ProviderAvatar providerID={currentModel.providerID} size={16} /> : null}
            <span className="composer-chip-label">{currentModel?.name ?? 'No model'}</span>
            <Icon name="arrow_drop_down" className="sm" />
          </button>

          {showContextChip ? (
            <Chip
              icon={includeContext ? 'web' : 'web_asset_off'}
              label={contextLabel}
              selected={includeContext}
              onClick={onOpenContext}
              className="composer-context-chip"
              title="Page context: active tab, open tabs, and a viewport screenshot for image models"
            />
          ) : null}

          {agents.length > 1 ? (
            <Chip
              icon="smart_toy"
              label={currentAgent?.name ?? agent}
              onClick={() => setOptionsOpen(true)}
              className="composer-agent-chip"
              title="Agent and reasoning options"
            />
          ) : null}

          <div className="composer-spacer" />

          <IconButton
            icon="tune"
            label="Message options"
            variant="ghost"
            onClick={() => setOptionsOpen(true)}
          />

          {busy && (text.trim().length > 0 || files.length > 0) ? (
            <IconButton
              icon="schedule_send"
              label="Queue message (Ctrl+Enter)"
              variant="ghost"
              className="composer-queue"
              disabled={disabled || submitting}
              onClick={() => void submit('queue')}
            />
          ) : null}
          <IconButton
            icon="send"
            label={busy ? 'Steer the active run (Enter)' : 'Send message'}
            variant="filled"
            className="composer-send"
            disabled={disabled || (!text.trim() && files.length === 0) || submitting}
            onClick={() => void submit('steer')}
          />
          {busy ? (
            <IconButton icon="stop" label="Stop" variant="tonal" className="composer-stop" onClick={onStop} />
          ) : null}
        </div>
      </div>

      <ModelSheet
        open={modelOpen}
        onOpenChange={setModelOpen}
        models={models}
        value={modelValue}
        onChange={onModelChange}
        mode={mode}
      />
      <ComposerOptionsSheet
        open={optionsOpen}
        onOpenChange={setOptionsOpen}
        agents={agents}
        agent={agent}
        onAgentChange={onAgentChange}
        variants={currentVariants}
        variant={variant}
        onVariantChange={onVariantChange}
        mode={mode}
      />
    </div>
  )
}
