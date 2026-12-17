import { browser } from 'wxt/browser'
import { buildSnapshot } from '../lib/page/snapshot'
import {
  centerOf,
  clickElement,
  focusElement,
  highlightElement,
  hoverElement,
  pressKey,
  scrollPage,
  selectOption,
  typeIntoElement,
  waitFor,
} from '../lib/page/actions'
import { findElements } from '../lib/page/find'
import { annotatePage, clearAnnotation } from '../lib/page/annotate'
import { cssPath, resolveTarget } from '../lib/page/dom'
import { setHalo } from '../lib/page/halo'
import { formatDialogEntry, type DialogEntry } from '../lib/dialog-buffer'

interface PageOp {
  kind: 'page'
  op: string
  params?: Record<string, any>
}

const DIALOG_POLICY_ATTR = 'data-ocb-dialog'
const DIALOG_TEXT_ATTR = 'data-ocb-dialog-text'
const DIALOG_LOG_ATTR = 'data-ocb-dialog-log'

function documentRoot(): HTMLElement | null {
  return document.documentElement ?? null
}

function applyDialogPolicy(params: Record<string, any>): void {
  const root = documentRoot()
  if (!root) return
  root.setAttribute(DIALOG_POLICY_ATTR, params.dialog_policy === 'accept' ? 'accept' : 'dismiss')
  if (params.dialog_text != null) root.setAttribute(DIALOG_TEXT_ATTR, String(params.dialog_text).slice(0, 1000))
  else root.removeAttribute(DIALOG_TEXT_ATTR)
  root.removeAttribute(DIALOG_LOG_ATTR)
}

function clearDialogPolicy(): void {
  const root = documentRoot()
  if (!root) return
  root.removeAttribute(DIALOG_POLICY_ATTR)
  root.removeAttribute(DIALOG_TEXT_ATTR)
}

function takeDialogLog(): string {
  const root = documentRoot()
  if (!root) return ''
  const raw = root.getAttribute(DIALOG_LOG_ATTR)
  root.removeAttribute(DIALOG_LOG_ATTR)
  if (!raw) return ''
  let entries: DialogEntry[] = []
  try {
    const parsed = JSON.parse(raw)
    if (Array.isArray(parsed)) entries = parsed
  } catch {
    return ''
  }
  if (entries.length === 0) return ''
  return `\n[dialogs]\n${entries.map((entry) => `- ${formatDialogEntry(entry)}`).join('\n')}`
}

function formatStorageList(params: Record<string, any>): string {
  const kind = params.storage === 'session' ? 'sessionStorage' : 'localStorage'
  const storage = params.storage === 'session' ? window.sessionStorage : window.localStorage
  const include = params.include_values === true
  const prefix = typeof params.prefix === 'string' ? params.prefix : ''
  const limit = Math.min(Math.max(Math.round(params.limit ?? 100), 1), 500)
  const rows: string[] = []
  let total = 0
  try {
    for (let index = 0; index < storage.length; index++) {
      const key = storage.key(index)
      if (key == null) continue
      if (prefix && !key.startsWith(prefix)) continue
      total++
      if (rows.length >= limit) continue
      const value = storage.getItem(key) ?? ''
      rows.push(
        include
          ? `- ${key} = ${JSON.stringify(value.slice(0, 200))}${value.length > 200 ? `… (${value.length} chars)` : ''}`
          : `- ${key} [value hidden, ${value.length} chars]`,
      )
    }
  } catch (error) {
    throw new Error(`cannot read ${kind} on this page: ${error instanceof Error ? error.message : String(error)}`)
  }
  if (total === 0) return `${kind} is empty${prefix ? ` for keys starting with ${JSON.stringify(prefix)}` : ''}.`
  return [
    `${kind} — ${total} item${total === 1 ? '' : 's'}${
      include ? '' : ' (values hidden — pass include_values=true to reveal)'
    }${total > rows.length ? ` (showing ${rows.length})` : ''}:`,
    ...rows,
  ].join('\n')
}

function formatStorageClear(params: Record<string, any>): string {
  const kind = params.storage === 'session' ? 'sessionStorage' : 'localStorage'
  const storage = params.storage === 'session' ? window.sessionStorage : window.localStorage
  const prefix = typeof params.prefix === 'string' ? params.prefix : ''
  try {
    const keys: string[] = []
    for (let index = 0; index < storage.length; index++) {
      const key = storage.key(index)
      if (key != null && (!prefix || key.startsWith(prefix))) keys.push(key)
    }
    for (const key of keys) storage.removeItem(key)
    return keys.length === 0
      ? `no ${kind} keys matched${prefix ? ` prefix ${JSON.stringify(prefix)}` : ''}`
      : `cleared ${keys.length} ${kind} key${keys.length === 1 ? '' : 's'}`
  } catch (error) {
    throw new Error(`cannot clear ${kind} on this page: ${error instanceof Error ? error.message : String(error)}`)
  }
}

function handleAction(kind: string, params: Record<string, any>): string | Promise<string> {
  switch (kind) {
    case 'click':
      return clickElement(resolveTarget(params), { readOnly: params.read_only === true })
    case 'focus':
      return focusElement(resolveTarget(params))
    case 'hover':
      return hoverElement(resolveTarget(params))
    case 'highlight':
      return highlightElement(resolveTarget(params))
    case 'type': {
      // `text` is the value to type; `target_text` selects the element. Reusing
      // one field for both made the tool search for the value it was typing.
      const target = resolveTarget({ ref: params.ref, selector: params.selector, text: params.target_text })
      return typeIntoElement(target, String(params.text ?? ''), { clear: params.clear, submit: params.submit })
    }
    case 'press': {
      const target = params.ref || params.selector || params.text ? resolveTarget(params) : null
      return pressKey(target, String(params.key ?? 'Enter'), params.modifiers)
    }
    case 'select':
      return selectOption(resolveTarget(params), { value: params.value, label: params.label })
    case 'scroll':
      return scrollPage({ direction: params.direction, amount: params.amount, ref: params.ref, selector: params.selector })
    case 'wait_for':
      return waitFor(params)
    case 'find':
      return findElements({ query: params.query, role: params.role, limit: params.limit })
    case 'annotate':
      return annotatePage().then((result) => JSON.stringify(result))
    case 'clear_annotation':
      return clearAnnotation()
    case 'storage_list':
      return formatStorageList(params)
    case 'storage_clear':
      return formatStorageClear(params)
    default:
      throw new Error(`unknown action: ${kind}`)
  }
}

export default defineContentScript({
  matches: ['http://*/*', 'https://*/*', 'file:///*'],
  runAt: 'document_start',
  allFrames: false,

  main() {
    const g = globalThis as any
    if (g.__ocbContentInstalled) return
    g.__ocbContentInstalled = true

    // --- console/network/dialog hook <-> background plumbing ---------------------------
    window.addEventListener('message', (event) => {
      if (event.source !== window) return
      const data = event.data as { source?: string; kind?: string; entry?: unknown } | null
      if (!data || data.source !== 'ocb-hook') return
      if (data.kind === 'console') {
        browser.runtime.sendMessage({ kind: 'console', entry: data.entry }).catch(() => {})
      } else if (data.kind === 'network') {
        browser.runtime.sendMessage({ kind: 'network', entry: data.entry }).catch(() => {})
      } else if (data.kind === 'dialog') {
        browser.runtime.sendMessage({ kind: 'dialog', entry: data.entry }).catch(() => {})
      }
    })

    // handshake with the MAIN-world hook so nothing is lost before this script is up
    let acked = false
    const sendReady = (attempt = 0) => {
      if (acked) return
      window.postMessage({ source: 'ocb-content', type: 'ready' }, '*')
      if (attempt < 10 && !acked) setTimeout(() => sendReady(attempt + 1), 500)
    }
    window.addEventListener('message', (event) => {
      const data = event.data as { source?: string; kind?: string } | null
      if (data?.source === 'ocb-hook' && data.kind === 'ack') acked = true
    })
    sendReady()

    // --- agent operations -----------------------------------------------------------------
    browser.runtime.onMessage.addListener((message: unknown, _sender, sendResponse) => {
      const msg = message as PageOp
      if (!msg || msg.kind !== 'page') return undefined

      const params = msg.params ?? {}

      ;(async () => {
        try {
          if (msg.op === 'snapshot') {
            const result = buildSnapshot({ mode: params.mode === 'roles' ? 'roles' : 'full' })
            sendResponse({ ok: true, result })
          } else if (msg.op === 'halo') {
            const result = setHalo(params.active === true, params.colors as [string, string, string, string] | undefined)
            sendResponse({ ok: true, result })
          } else if (msg.op === 'selector_for') {
            const el = resolveTarget(params)
            const findFileInput = (target: Element): HTMLInputElement | null => {
              if (target.tagName === 'INPUT' && (target as HTMLInputElement).type === 'file') {
                return target as HTMLInputElement
              }
              if (target.tagName === 'LABEL') {
                const control = (target as HTMLLabelElement).control
                if (control instanceof HTMLInputElement && control.type === 'file') return control
              }
              const inner = target.querySelector('input[type=file]')
              if (inner instanceof HTMLInputElement) return inner
              const near = target.parentElement?.querySelector('input[type=file]')
              if (near instanceof HTMLInputElement) return near
              const all = document.querySelectorAll('input[type=file]')
              if (all.length === 1 && all[0] instanceof HTMLInputElement) return all[0]
              return null
            }
            const input = findFileInput(el)
            sendResponse({
              ok: true,
              result: {
                selector: cssPath(input ?? el),
                isFileInput: !!input,
                accept: input?.accept ?? '',
              },
            })
          } else if (msg.op === 'iframes') {
            // Keep every iframe (including hidden/zero-size ones) so indices
            // line up with the CDP iframe list; the caller filters by size.
            const frames = Array.from(document.querySelectorAll('iframe')).map((frame) => {
              const rect = frame.getBoundingClientRect()
              return { src: frame.src ?? '', x: rect.left, y: rect.top, w: rect.width, h: rect.height }
            })
            sendResponse({ ok: true, result: frames })
          } else if (msg.op === 'center') {
            sendResponse({ ok: true, result: centerOf(resolveTarget(params)) })
          } else if (msg.op === 'clear_hook') {
            window.postMessage({ source: 'ocb-content', type: 'clear' }, '*')
            sendResponse({ ok: true, result: 'cleared' })
          } else if (msg.op === 'dialog_begin') {
            applyDialogPolicy(params)
            sendResponse({ ok: true, result: 'dialog policy set' })
          } else if (msg.op === 'dialog_end') {
            const suffix = takeDialogLog()
            clearDialogPolicy()
            sendResponse({ ok: true, result: suffix })
          } else if (msg.op === 'page_info') {
            sendResponse({
              ok: true,
              result: { url: location.href, title: document.title, readyState: document.readyState },
            })
          } else {
            const policyOps = new Set([
              'click', 'type', 'press', 'select', 'scroll', 'hover', 'wait_for', 'find', 'focus', 'highlight',
            ])
            const withPolicy = policyOps.has(msg.op)
            if (withPolicy) applyDialogPolicy(params)
            let result: string
            try {
              result = await handleAction(msg.op, params)
            } finally {
              if (withPolicy) clearDialogPolicy()
            }
            const dialogs = withPolicy ? takeDialogLog() : ''
            sendResponse({ ok: true, result: String(result) + dialogs })
          }
        } catch (error) {
          if (msg.op === 'dialog_end' || msg.op === 'dialog_begin') clearDialogPolicy()
          sendResponse({ ok: false, error: error instanceof Error ? error.message : String(error) })
        }
      })()

      return true
    })
  },
})
