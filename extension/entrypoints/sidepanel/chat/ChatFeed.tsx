import { useEffect, useMemo, useRef, useState, type ReactNode } from 'react'
import type { FileDiffInfo } from '@opencode/client'
import type { PendingPromptItem, SideAnswerState, UiMessage, UiPart } from '../useOpencode'
import { Markdown } from '../components/Markdown'
import { Badge, Button, Chip, EmptyState, IconButton } from '../design/primitives'
import { Icon } from '../design/Icon'
import { foldAssistantParts, formatElapsed, reasoningHeading, toolSummaryLabel } from './session-helpers'

async function copy(text: string): Promise<void> {
  try {
    await navigator.clipboard.writeText(text)
  } catch {
    /* clipboard unavailable */
  }
}

function replyText(parts: UiPart[]): string {
  return parts
    .filter((part) => part.type === 'text')
    .map((part) => part.text ?? '')
    .filter(Boolean)
    .join('\n\n')
    .trim()
}

function toolIcon(tool?: string): string {
  switch (tool) {
    case 'browser_snapshot':
      return 'capture'
    case 'browser_click':
      return 'ads_click'
    case 'browser_type':
      return 'keyboard'
    case 'browser_navigate':
      return 'explore'
    case 'browser_screenshot':
      return 'photo_camera'
    case 'browser_console':
      return 'terminal'
    case 'browser_tabs':
      return 'tab'
    case 'browser_downloads':
      return 'download'
    case 'browser_upload':
      return 'upload_file'
    default:
      return 'build'
  }
}

function ActivityRow({ part }: { part: UiPart }) {
  const state = (part.state ?? {}) as NonNullable<UiPart['state']>
  const status = state.status ?? 'running'
  const isRunning = status === 'running' || status === 'streaming' || status === 'pending'
  const hasDetails = !!state.input || !!state.output || !!state.error
  return (
    <div className={`tool-row tool-row-${status}`}>
      <span className="tool-row-icon">
        <Icon name={toolIcon(part.tool)} className="sm" />
      </span>
      <div className="tool-row-main">
        <div className="tool-row-head">
          <code className={isRunning ? 'text-shimmer' : undefined}>{part.tool}</code>
          {isRunning ? (
            <Badge tone="primary" icon="progress_activity">running</Badge>
          ) : status === 'error' ? (
            <Badge tone="error" icon="error">failed</Badge>
          ) : null}
          {hasDetails ? (
            <IconButton
              icon="content_copy"
              label="Copy tool output"
              variant="ghost"
              size="sm"
              onClick={() => void copy(String(state.output ?? state.error ?? JSON.stringify(state.input ?? {}, null, 2)))}
            />
          ) : null}
        </div>
        {state.title ? <div className="tool-row-title">{state.title}</div> : null}
        {hasDetails ? (
          <details className="tool-row-details">
            <summary>Details</summary>
            {state.input ? (
              <pre className="tool-pre">{JSON.stringify(state.input, null, 2)}</pre>
            ) : null}
            {state.output ? <pre className="tool-pre">{state.output}</pre> : null}
            {state.error ? <pre className="tool-pre tool-pre-error">{state.error}</pre> : null}
          </details>
        ) : null}
      </div>
    </div>
  )
}

function TimelineChevron({ open }: { open: boolean }) {
  return <Icon name="expand_more" className={`sm timeline-group-chevron${open ? ' is-open' : ''}`} />
}

/** OpenCode's "Used 2 Shell, 1 Edit >" disclosure over a turn's tools and thoughts. */
function ActivityGroup({ parts }: { parts: UiPart[] }) {
  const [open, setOpen] = useState(false)
  const label = useMemo(
    () => toolSummaryLabel(parts.filter((part) => part.type === 'tool').map((part) => part.tool)),
    [parts],
  )
  return (
    <div className={`timeline-group timeline-group-tools${open ? ' is-open' : ''}`}>
      <button
        type="button"
        className="timeline-group-head"
        onClick={() => setOpen((value) => !value)}
        aria-expanded={open}
        title={`Used ${label}`}
      >
        <span className="timeline-group-label">
          <span className="timeline-group-verb">Used</span>
          <span className="timeline-group-title">{label}</span>
        </span>
        <TimelineChevron open={open} />
      </button>
      {open ? (
        <div className="timeline-group-body">
          {parts.map((part) =>
            part.type === 'reasoning' ? (
              <ReasoningGroup key={part.id} parts={[part]} thinking={false} />
            ) : (
              <ActivityRow key={part.id} part={part} />
            ),
          )}
        </div>
      ) : null}
    </div>
  )
}

/** OpenCode's Thought/Thinking disclosure; reads Thinking while the model is streaming it. */
function ReasoningGroup({ parts, thinking }: { parts: UiPart[]; thinking: boolean }) {
  const [open, setOpen] = useState(false)
  const text = parts
    .map((part) => part.text ?? '')
    .filter(Boolean)
    .join('\n\n')
    .trim()
  if (!text && !thinking) return null
  const latest = parts[parts.length - 1]
  const heading = reasoningHeading(latest?.text)
  const steps = parts.length
  const durationMs = parts.reduce((total, part) => {
    if (part.created == null || part.completed == null || part.completed < part.created) return total
    return total + (part.completed - part.created)
  }, 0)
  const duration = !thinking && durationMs >= 1000 ? formatElapsed(durationMs) : null
  return (
    <div className={`timeline-group timeline-group-reasoning${open ? ' is-open' : ''}`}>
      <button
        type="button"
        className="timeline-group-head"
        onClick={() => setOpen((value) => !value)}
        aria-expanded={open}
      >
        <span className="timeline-group-label">
          {thinking ? <span className="text-shimmer">Thinking</span> : <span className="timeline-group-verb">Thought</span>}
          {heading ? (
            <span className="timeline-group-heading">{thinking ? `- ${heading}` : heading}</span>
          ) : null}
          {!thinking && steps > 1 ? <span className="timeline-group-meta">· {steps} steps</span> : null}
          {duration ? <span className="timeline-group-meta">· {duration}</span> : null}
        </span>
        <TimelineChevron open={open} />
      </button>
      {open ? (
        <div className="timeline-group-body">
          {parts.map((part) =>
            part.text ? (
              <div key={part.id} className="thought-text">
                <Markdown text={part.text} />
              </div>
            ) : null,
          )}
        </div>
      ) : null}
    </div>
  )
}

/** OpenCode's live turn status line ("Working", "Waiting for approval", …). */
function TurnStatus({ label }: { label: string }) {
  return (
    <div className="turn-status" role="status">
      <span className="text-shimmer">{label}</span>
    </div>
  )
}

function UserMessage({
  parts,
  pending,
  actions,
}: {
  parts: UiPart[]
  pending?: boolean
  actions?: ReactNode
}) {
  return (
    <div className={`message message-user${pending ? ' is-pending' : ''}`}>
      <div className="user-bubble">
        {parts.map((part) =>
          part.type === 'file' ? (
            <Chip key={part.id} icon="draft" label={part.filename ?? 'attachment'} className="user-file" />
          ) : part.type === 'text' && part.text ? (
            <Markdown key={part.id} text={part.text} />
          ) : null,
        )}
        {pending ? <span className="pending-dot" aria-label="Sending" /> : null}
      </div>
      {actions ? <div className="user-actions">{actions}</div> : null}
    </div>
  )
}

function PendingPromptMessage({
  item,
  onDelivery,
  onEdit,
  onCancel,
}: {
  item: PendingPromptItem
  onDelivery?: (id: string, delivery: 'steer' | 'queue') => void
  onEdit?: (item: PendingPromptItem) => void
  onCancel?: (id: string) => void
}) {
  const steering = item.delivery === 'steer'
  return (
    <div className="message message-user message-pending-item">
      <div className="user-bubble user-bubble-pending">
        {item.text ? <Markdown text={item.text} /> : null}
        {item.files.map((filename, index) => (
          <Chip key={`${filename}-${index}`} icon="draft" label={filename} className="user-file" />
        ))}
      </div>
      <div className="pending-message-bar">
        <Badge tone={steering ? 'primary' : 'neutral'} icon={steering ? 'send' : 'schedule'}>
          {steering ? 'steer' : 'queued'}
        </Badge>
        {onDelivery ? (
          <IconButton
            icon={steering ? 'schedule_send' : 'send'}
            label={steering ? 'Move to queue' : 'Steer now'}
            variant="ghost"
            size="sm"
            onClick={() => onDelivery(item.id, steering ? 'queue' : 'steer')}
          />
        ) : null}
        {onEdit ? (
          <IconButton icon="edit" label="Edit pending message" variant="ghost" size="sm" onClick={() => onEdit(item)} />
        ) : null}
        {onCancel ? (
          <IconButton
            icon="close"
            label="Cancel pending message"
            variant="ghost"
            size="sm"
            onClick={() => onCancel(item.id)}
          />
        ) : null}
      </div>
    </div>
  )
}

function PendingControl({ item, onCancel }: { item: PendingPromptItem; onCancel?: (id: string) => void }) {
  return (
    <div className="pending-control-row">
      <Icon name="auto_awesome" className="sm" />
      <span>{item.delivery === 'steer' ? 'Compaction will run at the next step' : 'Compaction queued'}</span>
      {onCancel ? (
        <IconButton
          icon="close"
          label="Cancel pending compaction"
          variant="ghost"
          size="sm"
          onClick={() => onCancel(item.id)}
        />
      ) : null}
    </div>
  )
}

function RevertBanner({
  count,
  files,
  onRedo,
}: {
  count: number
  files?: FileDiffInfo[]
  onRedo?: () => void
}) {
  return (
    <div className="revert-banner" role="status">
      <div className="revert-banner-head">
        <Icon name="history" className="sm" />
        <span>
          {count} message{count === 1 ? '' : 's'} reverted
        </span>
      </div>
      {files && files.length > 0 ? (
        <div className="revert-files">
          {files.map((file, index) => {
            const label = file.status === 'added' ? 'added' : file.status === 'deleted' ? 'deleted' : 'modified'
            return (
              <div className="revert-file" key={`${file.file}-${index}`}>
                <span className="revert-file-status">{label}</span>
                <span className="revert-file-name" title={file.file}>
                  {file.file}
                </span>
                {file.additions > 0 ? <span className="revert-file-add">+{file.additions}</span> : null}
                {file.deletions > 0 ? <span className="revert-file-del">-{file.deletions}</span> : null}
              </div>
            )
          })}
        </div>
      ) : null}
      <div className="revert-banner-foot">
        <span>Send a new message to keep the rollback, or redo to restore it.</span>
        {onRedo ? (
          <Button variant="tonal" size="sm" icon="done_all" onClick={onRedo}>
            Redo
          </Button>
        ) : null}
      </div>
    </div>
  )
}

function SideAnswerCard({
  answer,
  onDismiss,
}: {
  answer: SideAnswerState
  onDismiss?: () => void
}) {
  return (
    <div className="side-answer" role="note" aria-label="Side question answer">
      <div className="side-answer-head">
        <Icon name="auto_awesome" className="sm" />
        <span className="side-answer-eyebrow">Side question · not added to the conversation</span>
        <span className="composer-spacer" />
        {answer.answer ? (
          <IconButton
            icon="content_copy"
            label="Copy answer"
            variant="ghost"
            size="sm"
            onClick={() => void copy(answer.answer ?? '')}
          />
        ) : null}
        {onDismiss ? (
          <IconButton icon="close" label="Dismiss side answer" variant="ghost" size="sm" onClick={onDismiss} />
        ) : null}
      </div>
      <div className="side-answer-question">{answer.question}</div>
      {answer.error ? (
        <div className="message-error" role="alert">
          <Icon name="error" className="sm" />
          <span>{answer.error}</span>
        </div>
      ) : answer.answer == null ? (
        <div className="side-answer-loading">
          <span className="ui-spinner" aria-hidden="true" />
          <span>Thinking…</span>
        </div>
      ) : (
        <div className="side-answer-body">{answer.answer ? <Markdown text={answer.answer} /> : 'No answer.'}</div>
      )}
    </div>
  )
}

function AssistantTurn({
  messages,
  parts,
  busy,
  statusLabel,
  onRevertMessage,
}: {
  messages: UiMessage[]
  parts: Record<string, UiPart[]>
  busy: boolean
  statusLabel?: string | null
  onRevertMessage?: (id: string) => void
}) {
  const messageParts = useMemo(
    () => messages.map((message) => parts[message.id] ?? []),
    [messages, parts],
  )
  const lastMessage = messages[messages.length - 1]
  const lastParts = messageParts[messageParts.length - 1] ?? []
  const lastPart = lastParts[lastParts.length - 1]
  const liveThought =
    busy &&
    !lastMessage?.error &&
    lastMessage?.time.completed === undefined &&
    lastPart?.type === 'reasoning' &&
    lastPart.completed === undefined
  const blocks = useMemo(() => foldAssistantParts(messageParts, liveThought), [messageParts, liveThought])
  const text = replyText(messageParts.flat())
  const errors = messages.filter((message) => message.error)
  const hasLiveThinking = blocks.some((block) => block.kind === 'thinking')
  return (
    <div className="message message-assistant">
      <div className="message-parts">
        {blocks.map((block) => {
          if (block.kind === 'text') {
            return block.part.text ? <Markdown key={block.part.id} text={block.part.text} /> : null
          }
          if (block.kind === 'thinking') {
            return <ReasoningGroup key={block.part.id} parts={[block.part]} thinking />
          }
          const hasTools = block.parts.some((part) => part.type === 'tool')
          if (!hasTools) {
            return (
              <ReasoningGroup
                key={block.parts[0]?.id ?? 'reasoning'}
                parts={block.parts}
                thinking={false}
              />
            )
          }
          return <ActivityGroup key={block.parts[0]?.id ?? 'tools'} parts={block.parts} />
        })}
      </div>
      {errors.map((message) => (
        <div key={message.id} className="message-error" role="alert">
          <Icon name="error" className="sm" />
          <span>{message.error?.message ?? 'The run failed.'}</span>
        </div>
      ))}
      {statusLabel && !(hasLiveThinking && statusLabel === 'Working') ? (
        <TurnStatus label={statusLabel} />
      ) : null}
      {!busy && (text || (onRevertMessage && lastMessage)) ? (
        <div className="assistant-actions">
          {text ? (
            <IconButton icon="content_copy" label="Copy reply" variant="ghost" size="sm" onClick={() => void copy(text)} />
          ) : null}
          {onRevertMessage && lastMessage ? (
            <IconButton
              icon="history"
              label="Revert from here"
              variant="ghost"
              size="sm"
              onClick={() => onRevertMessage(lastMessage.id)}
            />
          ) : null}
        </div>
      ) : null}
    </div>
  )
}

export function ChatFeed({
  messages,
  parts,
  busy,
  error,
  pendingText,
  pendingFiles,
  pendingPrompts = [],
  revert = null,
  sideAnswer = null,
  compacting = false,
  waiting = null,
  onRetry,
  onDismissError,
  onSuggestion,
  onEditMessage,
  onRevertMessage,
  onForkMessage,
  onRedo,
  onPendingDelivery,
  onPendingCancel,
  onPendingEdit,
  onDismissSideAnswer,
}: {
  messages: UiMessage[]
  parts: Record<string, UiPart[]>
  busy: boolean
  error: string | null
  pendingText?: string
  pendingFiles?: Array<{ filename: string }>
  pendingPrompts?: PendingPromptItem[]
  revert?: { count: number; files?: FileDiffInfo[] } | null
  sideAnswer?: SideAnswerState | null
  compacting?: boolean
  waiting?: 'approval' | 'answer' | null
  onRetry?: () => void
  onDismissError?: () => void
  onSuggestion?: (text: string) => void
  onEditMessage?: (id: string) => void
  onRevertMessage?: (id: string) => void
  onForkMessage?: (id: string) => void
  onRedo?: () => void
  onPendingDelivery?: (id: string, delivery: 'steer' | 'queue') => void
  onPendingCancel?: (id: string) => void
  onPendingEdit?: (item: PendingPromptItem) => void
  onDismissSideAnswer?: () => void
}) {
  const scrollRef = useRef<HTMLDivElement>(null)
  const pinned = useRef(true)
  const [showJump, setShowJump] = useState(false)

  const scrollToBottom = (smooth = false) => {
    const element = scrollRef.current
    if (!element) return
    element.scrollTo({ top: element.scrollHeight, behavior: smooth ? 'smooth' : 'auto' })
    pinned.current = true
    setShowJump(false)
  }

  useEffect(() => {
    if (pinned.current) {
      requestAnimationFrame(() => scrollToBottom())
    }
  }, [messages, parts, busy, pendingText, pendingPrompts, revert, sideAnswer, compacting])

  const onScroll = () => {
    const element = scrollRef.current
    if (!element) return
    const distance = element.scrollHeight - element.scrollTop - element.clientHeight
    pinned.current = distance < 90
    setShowJump(distance > 180)
  }

  const hasPending = !!pendingText || (pendingFiles?.length ?? 0) > 0
  const isEmpty =
    messages.length === 0 &&
    !hasPending &&
    pendingPrompts.length === 0 &&
    !revert &&
    !sideAnswer &&
    !compacting &&
    !busy &&
    !error
  const lastMessage = messages[messages.length - 1]
  const lastIsAssistant = lastMessage?.role === 'assistant'
  const feedItems = useMemo(() => {
    const items: Array<{ kind: 'user'; message: UiMessage } | { kind: 'turn'; messages: UiMessage[] }> = []
    for (const message of messages) {
      if (message.role === 'user') {
        items.push({ kind: 'user', message })
        continue
      }
      const previous = items[items.length - 1]
      if (previous?.kind === 'turn') previous.messages.push(message)
      else items.push({ kind: 'turn', messages: [message] })
    }
    return items
  }, [messages])
  const statusLabel =
    waiting === 'approval'
      ? 'Waiting for approval'
      : waiting === 'answer'
        ? 'Waiting for your answer'
        : 'Working'
  const showWorking = busy && !compacting
  // A failed run is already shown on its assistant message. Do not repeat the
  // same failure as a second banner at the bottom of the feed.
  const showGlobalError =
    !!error && !(lastMessage?.role === 'assistant' && lastMessage.error?.message === error)

  return (
    <div className="chat-feed-wrap">
      <div className="chat-feed" ref={scrollRef} onScroll={onScroll}>
        {isEmpty ? (
          <EmptyState
            icon="forum"
            title="Ask about this page"
            description="The agent can read the page, click, type, navigate, and explain what it finds."
            action={
              <div className="suggestion-row">
                <Chip icon="summarize" label="Summarize this page" onClick={() => onSuggestion?.('Summarize this page and give me the key points.')} />
                <Chip icon="search" label="Find something" onClick={() => onSuggestion?.('Help me find something on this page. What can you see?')} />
                <Chip icon="edit_note" label="Fill a form" onClick={() => onSuggestion?.('Find the form on this page and help me fill it out.')} />
              </div>
            }
          />
        ) : (
          <div className="chat-feed-inner">
            {feedItems.map((item, index) => {
              if (item.kind === 'user') {
                const message = item.message
                const messageParts = parts[message.id] ?? []
                const messageText = replyText(messageParts)
                return (
                  <UserMessage
                    key={message.id}
                    parts={messageParts}
                    actions={
                      messageText || onEditMessage || onForkMessage ? (
                        <>
                          {messageText ? (
                            <IconButton
                              icon="content_copy"
                              label="Copy message"
                              variant="ghost"
                              size="sm"
                              onClick={() => void copy(messageText)}
                            />
                          ) : null}
                          {onEditMessage ? (
                            <IconButton
                              icon="edit"
                              label="Edit message"
                              variant="ghost"
                              size="sm"
                              onClick={() => onEditMessage(message.id)}
                            />
                          ) : null}
                          {onForkMessage ? (
                            <IconButton
                              icon="hub"
                              label="Fork from here"
                              variant="ghost"
                              size="sm"
                              onClick={() => onForkMessage(message.id)}
                            />
                          ) : null}
                        </>
                      ) : null
                    }
                  />
                )
              }
              const last = item.messages[item.messages.length - 1]
              const active = busy && index === feedItems.length - 1 && last?.id === lastMessage?.id
              return (
                <AssistantTurn
                  key={item.messages[0]?.id ?? `turn-${index}`}
                  messages={item.messages}
                  parts={parts}
                  busy={active}
                  statusLabel={active && !compacting ? statusLabel : null}
                  onRevertMessage={onRevertMessage}
                />
              )
            })}
            {showWorking && !lastIsAssistant && !hasPending ? (
              <div className="message message-assistant">
                <TurnStatus label={statusLabel} />
              </div>
            ) : null}
            {revert ? <RevertBanner count={revert.count} files={revert.files} onRedo={onRedo} /> : null}
            {pendingPrompts.map((item) =>
              item.type === 'user' ? (
                <PendingPromptMessage
                  key={item.id}
                  item={item}
                  onDelivery={onPendingDelivery}
                  onEdit={onPendingEdit}
                  onCancel={onPendingCancel}
                />
              ) : (
                <PendingControl key={item.id} item={item} onCancel={onPendingCancel} />
              ),
            )}
            {hasPending ? (
              <UserMessage
                parts={[
                  ...(pendingText ? [{ id: 'pending-text', type: 'text' as const, text: pendingText }] : []),
                  ...(pendingFiles ?? []).map((file, index) => ({
                    id: `pending-file-${index}`,
                    type: 'file' as const,
                    filename: file.filename,
                  })),
                ]}
                pending
              />
            ) : null}
            {showWorking && !lastIsAssistant && hasPending ? (
              <div className="message message-assistant">
                <TurnStatus label={statusLabel} />
              </div>
            ) : null}
            {sideAnswer ? <SideAnswerCard answer={sideAnswer} onDismiss={onDismissSideAnswer} /> : null}
            {compacting ? (
              <div className="turn-status" role="status">
                <span className="text-shimmer">Compacting</span>
              </div>
            ) : null}
            {showGlobalError ? (
              <div className="chat-error" role="alert">
                <Icon name="error" className="sm" />
                <span>{error}</span>
                <div className="chat-error-actions">
                  {onRetry ? (
                    <Button variant="text" size="sm" onClick={onRetry}>
                      Retry
                    </Button>
                  ) : null}
                  {onDismissError ? (
                    <Button variant="text" size="sm" onClick={onDismissError}>
                      Dismiss
                    </Button>
                  ) : null}
                </div>
              </div>
            ) : null}
          </div>
        )}
      </div>
      {showJump ? (
        <button type="button" className="jump-latest" onClick={() => scrollToBottom(true)} aria-label="Jump to latest">
          <Icon name="arrow_downward" className="sm" />
          Latest
        </button>
      ) : null}
    </div>
  )
}
