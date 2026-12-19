import { useEffect, useMemo, useRef, useState, type ReactNode } from 'react'
import type { FileDiffInfo } from '@opencode/client'
import type { PendingPromptItem, SideAnswerState, UiMessage, UiPart } from '../useOpencode'
import { Markdown } from '../components/Markdown'
import { Badge, Button, Chip, EmptyState, IconButton } from '../design/primitives'
import { Icon } from '../design/Icon'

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
          <code>{part.tool}</code>
          {isRunning ? (
            <Badge tone="primary" icon="progress_activity">running</Badge>
          ) : status === 'error' ? (
            <Badge tone="error" icon="error">error</Badge>
          ) : (
            <Badge tone="neutral" icon="check">done</Badge>
          )}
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

function ActivityGroup({ parts }: { parts: UiPart[] }) {
  const [open, setOpen] = useState(false)
  const running = parts.some((part) => {
    const status = part.state?.status
    return status === 'running' || status === 'streaming' || status === 'pending'
  })
  const failed = parts.some((part) => part.state?.status === 'error')
  const names = parts.map((part) => part.tool).filter(Boolean) as string[]
  const summary = names.length > 2 ? `${names.slice(0, 2).join(' · ')} +${names.length - 2}` : names.join(' · ')

  return (
    <div className={`activity-group${open ? ' is-open' : ''}`}>
      <button type="button" className="activity-head" onClick={() => setOpen((value) => !value)} aria-expanded={open}>
        <span className={`activity-status${running ? ' is-running' : failed ? ' is-error' : ' is-done'}`}>
          <Icon name={running ? 'progress_activity' : failed ? 'error' : 'check'} className="sm" />
        </span>
        <span className="activity-title">Activity</span>
        <span className="activity-summary">
          {summary || `${parts.length} step${parts.length === 1 ? '' : 's'}`}
        </span>
        <Icon name="expand_more" className={`sm activity-chevron${open ? ' is-open' : ''}`} />
      </button>
      {open ? <div className="activity-body">{parts.map((part) => <ActivityRow key={part.id} part={part} />)}</div> : null}
    </div>
  )
}

function ReasoningGroup({ parts }: { parts: UiPart[] }) {
  const text = parts.map((part) => part.text ?? '').filter(Boolean).join('\n\n').trim()
  if (!text) return null
  return (
    <details className="reasoning-group">
      <summary>
        <Icon name="psychology" className="sm" />
        <span>Thought</span>
        <span className="reasoning-meta">{parts.length > 1 ? `${parts.length} steps` : '1 step'}</span>
        <Icon name="expand_more" className="sm reasoning-chevron" />
      </summary>
      <div className="reasoning-body">{text}</div>
    </details>
  )
}

function AssistantParts({ parts }: { parts: UiPart[] }) {
  const blocks = useMemo(() => {
    const out: Array<{ kind: 'text'; part: UiPart } | { kind: 'tools'; parts: UiPart[] } | { kind: 'reasoning'; parts: UiPart[] }> = []
    for (const part of parts) {
      if (part.type === 'tool') {
        const last = out[out.length - 1]
        if (last?.kind === 'tools') last.parts.push(part)
        else out.push({ kind: 'tools', parts: [part] })
      } else if (part.type === 'reasoning') {
        const last = out[out.length - 1]
        if (last?.kind === 'reasoning') last.parts.push(part)
        else out.push({ kind: 'reasoning', parts: [part] })
      } else if (part.type === 'text') {
        out.push({ kind: 'text', part })
      }
    }
    return out
  }, [parts])

  return (
    <div className="message-parts">
      {blocks.map((block) => {
        if (block.kind === 'tools') return <ActivityGroup key={block.parts[0]?.id ?? 'tools'} parts={block.parts} />
        if (block.kind === 'reasoning') return <ReasoningGroup key={block.parts[0]?.id ?? 'reasoning'} parts={block.parts} />
        return block.part.text ? <Markdown key={block.part.id} text={block.part.text} /> : null
      })}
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

function AssistantMessage({
  message,
  parts,
  busy,
  showIdentity,
  onRevertMessage,
}: {
  message: UiMessage
  parts: UiPart[]
  busy: boolean
  showIdentity: boolean
  onRevertMessage?: (id: string) => void
}) {
  const text = replyText(parts)
  return (
    <div className={`message message-assistant${showIdentity ? '' : ' is-continuation'}`}>
      {showIdentity ? (
        <div className="assistant-identity">
          <span className="assistant-avatar" aria-hidden="true">
            <img src="/icon/32.png" alt="" />
          </span>
          <span>agent</span>
        </div>
      ) : null}
      <AssistantParts parts={parts} />
      {busy && !text ? (
        <div className="typing-indicator" aria-label="The agent is working">
          <span />
          <span />
          <span />
        </div>
      ) : null}
      {message.error ? (
        <div className="message-error" role="alert">
          <Icon name="error" className="sm" />
          <span>{message.error.message ?? 'The run failed.'}</span>
        </div>
      ) : null}
      {text || onRevertMessage ? (
        <div className="assistant-actions">
          {text ? (
            <IconButton icon="content_copy" label="Copy reply" variant="ghost" size="sm" onClick={() => void copy(text)} />
          ) : null}
          {onRevertMessage ? (
            <IconButton
              icon="history"
              label="Revert from here"
              variant="ghost"
              size="sm"
              onClick={() => onRevertMessage(message.id)}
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
            {messages.map((message, index) => {
              const messageParts = parts[message.id] ?? []
              if (message.role === 'user') {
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
              return (
                <AssistantMessage
                  key={message.id}
                  message={message}
                  parts={messageParts}
                  busy={busy && index === messages.length - 1}
                  showIdentity={messages[index - 1]?.role !== 'assistant'}
                  onRevertMessage={onRevertMessage}
                />
              )
            })}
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
            {sideAnswer ? <SideAnswerCard answer={sideAnswer} onDismiss={onDismissSideAnswer} /> : null}
            {compacting ? (
              <div className="compaction-row" role="status">
                <span className="ui-spinner" aria-hidden="true" />
                <span>Compacting conversation…</span>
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
