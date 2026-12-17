/**
 * MAIN-world hook. Runs at document_start in the page's own JS context, wraps
 * console.*, window errors, alert/confirm/prompt, fetch and XMLHttpRequest, and
 * forwards entries to the isolated content script (which relays them to the
 * background buffers) — debugger-free.
 *
 * This file must stay dependency-free: it runs in the page context.
 */

interface HookEntry {
  level?: 'log' | 'info' | 'warn' | 'error' | 'debug' | 'trace' | 'clear'
  text?: string
  ts?: number
  source?: 'console' | 'exception'
  url?: string
  line?: number
  [key: string]: unknown
}

interface PendingItem {
  kind: 'console' | 'network' | 'dialog'
  entry: HookEntry
}

export default defineContentScript({
  matches: ['http://*/*', 'https://*/*', 'file:///*'],
  runAt: 'document_start',
  world: 'MAIN',
  allFrames: false,

  main() {
    const w = window as any
    if (w.__ocbHookInstalled) return
    w.__ocbHookInstalled = true

    const MAX_PENDING = 1000
    const MAX_NETWORK_BODY = 16000
    const DIALOG_LOG_ATTR = 'data-ocb-dialog-log'
    const DIALOG_POLICY_ATTR = 'data-ocb-dialog'
    const DIALOG_TEXT_ATTR = 'data-ocb-dialog-text'
    let acked = false
    const pending: PendingItem[] = []

    const post = (kind: string, entry?: HookEntry) => {
      try {
        window.postMessage({ source: 'ocb-hook', kind, entry }, '*')
      } catch {
        /* ignore */
      }
    }

    const push = (kind: PendingItem['kind'], entry: HookEntry) => {
      if (acked) {
        post(kind, entry)
      } else {
        pending.push({ kind, entry })
        if (pending.length > MAX_PENDING) pending.splice(0, pending.length - MAX_PENDING)
      }
    }

    window.addEventListener('message', (event) => {
      const data = event.data
      if (!data || data.source !== 'ocb-content') return
      if (data.type === 'ready') {
        acked = true
        post('ack')
        for (const item of pending) post(item.kind, item.entry)
        pending.length = 0
      } else if (data.type === 'clear') {
        pending.length = 0
      }
    })

    const fmt = (value: unknown, seen: Set<object> = new Set(), depth = 0): string => {
      try {
        if (value === undefined) return 'undefined'
        if (value === null) return 'null'
        const t = typeof value
        if (t === 'string') return depth === 0 ? (value as string) : JSON.stringify(value)
        if (t === 'number' || t === 'boolean' || t === 'bigint') return String(value)
        if (t === 'symbol') return String(value)
        if (t === 'function') return `ƒ ${(value as any).name || 'anonymous'}()`
        if (value instanceof Error) return String(value.stack || `${value.name}: ${value.message}`)
        if (typeof Element !== 'undefined' && value instanceof Element) {
          const tag = value.tagName.toLowerCase()
          return `<${tag}${value.id ? `#${value.id}` : ''}>`
        }
        if (depth > 4) return Array.isArray(value) ? '[…]' : '{…}'
        const obj = value as object
        if (seen.has(obj)) return '[Circular]'
        seen.add(obj)
        if (Array.isArray(value)) {
          const items = value.slice(0, 50).map((v) => fmt(v, seen, depth + 1)).join(', ')
          return `[${items}${value.length > 50 ? ', …' : ''}]`
        }
        const keys = Object.keys(obj)
        const shown = keys.slice(0, 30)
        const body = shown.map((k) => `${k}: ${fmt((obj as any)[k], seen, depth + 1)}`).join(', ')
        return `{${body}${keys.length > 30 ? ', …' : ''}}`
      } catch {
        return '[unserializable]'
      }
    }

    const stackTail = (): string => {
      try {
        const stack = String(new Error().stack ?? '')
        const lines = stack.split('\n').slice(2).filter((l) => l.trim()).slice(0, 5)
        return lines.length ? `\n    ${lines.map((l) => l.trim()).join('\n    ')}` : ''
      } catch {
        return ''
      }
    }

    const serializeArgs = (args: unknown[]): string => {
      let text = args.map((a) => fmt(a)).join(' ')
      if (text.length > 4000) text = text.slice(0, 4000) + '…'
      return text
    }

    /* ------------------------------------------------------------------ console */
    for (const level of ['log', 'info', 'warn', 'error', 'debug', 'trace'] as const) {
      const original = (console as any)[level] as (...args: unknown[]) => void
      ;(console as any)[level] = function (...args: unknown[]) {
        try {
          let text = serializeArgs(args)
          if (level === 'error' || level === 'warn' || level === 'trace') text += stackTail()
          push('console', { level, text, ts: Date.now(), source: 'console', url: location.href })
        } catch {
          /* never break the page */
        }
        return original.apply(console, args)
      }
    }

    const originalClear = console.clear.bind(console)
    console.clear = function () {
      try {
        push('console', { level: 'clear', text: '', ts: Date.now(), source: 'console' })
      } catch {
        /* ignore */
      }
      return originalClear()
    }

    window.addEventListener(
      'error',
      (event: ErrorEvent) => {
        if (event.target && event.target !== window) return // resource load error
        try {
          const stack = event.error instanceof Error ? `\n${String(event.error.stack ?? '').slice(0, 1200)}` : ''
          const location_ = event.filename ? ` at ${event.filename}:${event.lineno}:${event.colno}` : ''
          push('console', {
            level: 'error',
            source: 'exception',
            text: `${event.message}${location_}${stack}`,
            ts: Date.now(),
            url: location.href,
          })
        } catch {
          /* ignore */
        }
      },
      true,
    )

    window.addEventListener('unhandledrejection', (event: PromiseRejectionEvent) => {
      try {
        push('console', {
          level: 'error',
          source: 'exception',
          text: `Unhandled promise rejection: ${fmt(event.reason)}`,
          ts: Date.now(),
          url: location.href,
        })
      } catch {
        /* ignore */
      }
    })

    /* ------------------------------------------------------------------ dialogs */
    const appendDialogLog = (entry: HookEntry): void => {
      try {
        const root = document.documentElement
        if (!root) return
        let list: HookEntry[] = []
        try {
          const parsed = JSON.parse(root.getAttribute(DIALOG_LOG_ATTR) || '[]')
          if (Array.isArray(parsed)) list = parsed
        } catch {
          list = []
        }
        list.push(entry)
        if (list.length > 20) list = list.slice(-20)
        root.setAttribute(DIALOG_LOG_ATTR, JSON.stringify(list))
      } catch {
        /* storage attribute unavailable */
      }
    }

    const recordDialog = (entry: HookEntry): void => {
      try {
        appendDialogLog(entry)
      } catch {
        /* ignore */
      }
      push('dialog', { via: 'page', url: location.href, ...entry })
    }

    const dialogPolicy = (): { accept: boolean; text: string | null } => {
      try {
        const root = document.documentElement
        if (!root) return { accept: false, text: null }
        return {
          accept: root.getAttribute(DIALOG_POLICY_ATTR) === 'accept',
          text: root.getAttribute(DIALOG_TEXT_ATTR),
        }
      } catch {
        return { accept: false, text: null }
      }
    }

    try {
      window.alert = function (message?: unknown): void {
        recordDialog({
          ts: Date.now(),
          type: 'alert',
          message: String(message ?? '').slice(0, 500),
          accepted: true,
        })
      }
      window.confirm = function (message?: unknown): boolean {
        const policy = dialogPolicy()
        recordDialog({
          ts: Date.now(),
          type: 'confirm',
          message: String(message ?? '').slice(0, 500),
          accepted: policy.accept,
        })
        return policy.accept
      }
      window.prompt = function (message?: unknown, defaultValue?: string): string | null {
        const policy = dialogPolicy()
        const typed =
          policy.accept
            ? policy.text != null && policy.text !== ''
              ? policy.text
              : defaultValue != null
                ? String(defaultValue)
                : ''
            : ''
        recordDialog({
          ts: Date.now(),
          type: 'prompt',
          message: String(message ?? '').slice(0, 500),
          accepted: policy.accept,
          ...(policy.accept ? { promptText: typed } : {}),
        })
        return policy.accept ? typed : null
      }
    } catch {
      /* some privileged pages lock dialog functions */
    }

    /* ------------------------------------------------------------------ network */
    let netSeq = 0

    const emitNetwork = (entry: HookEntry): void => {
      entry.ts = typeof entry.ts === 'number' ? entry.ts : Date.now()
      push('network', entry)
    }

    const resolveUrl = (raw: unknown): string => {
      try {
        return new URL(String(raw), location.href).href
      } catch {
        return String(raw ?? '')
      }
    }

    const readCappedText = (response: any, max: number): Promise<string | undefined> => {
      try {
        const clone = response.clone()
        if (clone.body && typeof clone.body.getReader === 'function' && typeof TextDecoder !== 'undefined') {
          return (async () => {
            const reader = clone.body.getReader()
            const decoder = new TextDecoder()
            const chunks: string[] = []
            let received = 0
            try {
              while (received < max) {
                const { done, value } = await reader.read()
                if (done) break
                if (value) {
                  received += value.length
                  chunks.push(decoder.decode(value, { stream: true }))
                }
              }
              try {
                await reader.cancel()
              } catch {
                /* already closed */
              }
              chunks.push(decoder.decode())
              return chunks.join('').slice(0, max)
            } catch {
              return undefined
            }
          })()
        }
        return clone
          .text()
          .then((text: string) => String(text).slice(0, max))
          .catch(() => undefined)
      } catch {
        return Promise.resolve(undefined)
      }
    }

    const fetchMeta = (input: any, init: any): { url: string; method: string } => {
      let url = ''
      let method = 'GET'
      try {
        if (typeof input === 'string' || (typeof URL !== 'undefined' && input instanceof URL)) {
          url = String(input)
        } else if (input && typeof input === 'object') {
          if (typeof input.url === 'string') url = input.url
          if (typeof input.method === 'string') method = input.method
        } else {
          url = String(input)
        }
        if (init && typeof init === 'object' && typeof init.method === 'string') method = init.method
      } catch {
        url = String(input)
      }
      return { url: resolveUrl(url), method: String(method || 'GET').toUpperCase().slice(0, 20) }
    }

    const nativeFetch = window.fetch
    if (typeof nativeFetch === 'function') {
      const wrappedFetch = function (this: any, input: any, init?: any): Promise<any> {
        const started = Date.now()
        const id = ++netSeq
        const meta = fetchMeta(input, init)
        emitNetwork({ id, kind: 'fetch', method: meta.method, url: meta.url, state: 'pending', ts: started })
        const promise = nativeFetch.apply(this, arguments as any)
        return promise.then(
          (response: any) => {
            try {
              const status = Number(response?.status ?? 0)
              const ok = typeof response?.ok === 'boolean' ? response.ok : status >= 200 && status < 400
              let contentType = ''
              try {
                contentType = String(response?.headers?.get?.('content-type') || '').toLowerCase()
              } catch {
                contentType = ''
              }
              const textual =
                status !== 0 &&
                status !== 204 &&
                status !== 304 &&
                meta.method !== 'HEAD' &&
                !/event-stream/.test(contentType) &&
                (!contentType || /json|text|xml|javascript|x-www-form-urlencoded|graphql|html|css/.test(contentType))
              const bodyPromise = textual && response && typeof response.clone === 'function'
                ? readCappedText(response, MAX_NETWORK_BODY)
                : Promise.resolve(undefined)
              const finish = (body: string | undefined) => {
                try {
                  const responseType = body != null
                    ? /json/.test(contentType)
                      ? 'json'
                      : 'text'
                    : undefined
                  emitNetwork({
                    id,
                    state: 'done',
                    status,
                    ok,
                    durationMs: Date.now() - started,
                    ...(responseType ? { responseType } : {}),
                    ...(body != null ? { responseText: body } : {}),
                  })
                } catch {
                  /* ignore */
                }
              }
              if (bodyPromise && typeof bodyPromise.then === 'function') {
                bodyPromise.then(finish, () => finish(undefined))
              } else {
                finish(undefined)
              }
            } catch {
              emitNetwork({ id, state: 'done', durationMs: Date.now() - started })
            }
            return response
          },
          (error: any) => {
            try {
              emitNetwork({
                id,
                state: 'error',
                durationMs: Date.now() - started,
                error: String((error && error.message) || error || 'fetch failed').slice(0, 300),
              })
            } catch {
              /* ignore */
            }
            throw error
          },
        )
      }
      try {
        Object.defineProperty(wrappedFetch, 'name', { value: 'fetch', configurable: true })
      } catch {
        /* ignore */
      }
      try {
        window.fetch = wrappedFetch as typeof window.fetch
      } catch {
        /* ignore */
      }
    }

    const XHR = window.XMLHttpRequest
    if (XHR && XHR.prototype) {
      const originalOpen = XHR.prototype.open
      const originalSend = XHR.prototype.send
      XHR.prototype.open = function (this: any, method: string, url: string | URL, ...rest: any[]) {
        try {
          this.__ocbMeta = {
            method: String(method || 'GET').toUpperCase().slice(0, 20),
            url: resolveUrl(url),
          }
        } catch {
          this.__ocbMeta = null
        }
        return (originalOpen as any).apply(this, arguments)
      }
      XHR.prototype.send = function (this: any, ...args: any[]) {
        const xhr = this
        const meta = xhr.__ocbMeta
        if (meta) {
          const started = Date.now()
          const id = ++netSeq
          emitNetwork({ id, kind: 'xhr', method: meta.method, url: meta.url, state: 'pending', ts: started })
          const onDone = () => {
            try {
              xhr.removeEventListener('loadend', onDone)
              const status = Number(xhr.status || 0)
              const done: HookEntry = {
                id,
                state: status === 0 ? 'error' : 'done',
                ...(status ? { status, ok: status >= 200 && status < 400 } : {}),
                durationMs: Date.now() - started,
                ...(status === 0 ? { error: 'network error or CORS blocked' } : {}),
              }
              try {
                const type = String(xhr.responseType || '')
                if (type === '' || type === 'text') {
                  const text = String(xhr.responseText ?? '')
                  if (status !== 0 && text) {
                    done.responseType = 'text'
                    done.responseText = text.slice(0, MAX_NETWORK_BODY)
                  }
                } else if (type === 'json' && xhr.response != null) {
                  try {
                    done.responseType = 'json'
                    done.responseText = JSON.stringify(xhr.response).slice(0, MAX_NETWORK_BODY)
                  } catch {
                    /* ignore */
                  }
                }
              } catch {
                /* responseText unavailable for binary types */
              }
              emitNetwork(done)
            } catch {
              /* ignore */
            }
          }
          try {
            xhr.addEventListener('loadend', onDone)
          } catch {
            /* ignore */
          }
        }
        return originalSend.apply(this, args as any)
      }
    }
  },
})
