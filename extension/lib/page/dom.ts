/** Shared DOM helpers and the element ref registry used by the content script. */

let refCounter = 0
const byRef = new Map<string, { el: WeakRef<Element>; selector: string }>()
const byEl = new WeakMap<Element, string>()

/** The window that owns an element (differs for same-origin iframe elements). */
export function viewOf(el: Element): any {
  return (el.ownerDocument?.defaultView ?? window) as any
}

export function isHtmlElement(el: Element | null | undefined): el is HTMLElement {
  if (!el) return false
  const view = viewOf(el)
  return !!view?.HTMLElement && el instanceof view.HTMLElement
}

export function isSvgElement(el: Element | null | undefined): el is SVGElement {
  if (!el) return false
  const view = viewOf(el)
  return !!view?.SVGElement && el instanceof view.SVGElement
}

export function isInput(el: Element | null | undefined): el is HTMLInputElement {
  if (!el) return false
  const view = viewOf(el)
  return !!view?.HTMLInputElement && el instanceof view.HTMLInputElement
}

export function isTextArea(el: Element | null | undefined): el is HTMLTextAreaElement {
  if (!el) return false
  const view = viewOf(el)
  return !!view?.HTMLTextAreaElement && el instanceof view.HTMLTextAreaElement
}

export function isSelect(el: Element | null | undefined): el is HTMLSelectElement {
  if (!el) return false
  const view = viewOf(el)
  return !!view?.HTMLSelectElement && el instanceof view.HTMLSelectElement
}

export function isLabel(el: Element | null | undefined): el is HTMLLabelElement {
  if (!el) return false
  const view = viewOf(el)
  return !!view?.HTMLLabelElement && el instanceof view.HTMLLabelElement
}

export function isButton(el: Element | null | undefined): el is HTMLButtonElement {
  if (!el) return false
  const view = viewOf(el)
  return !!view?.HTMLButtonElement && el instanceof view.HTMLButtonElement
}

export function isAnchor(el: Element | null | undefined): el is HTMLAnchorElement {
  if (!el) return false
  const view = viewOf(el)
  return !!view?.HTMLAnchorElement && el instanceof view.HTMLAnchorElement
}

/** The document of a same-origin iframe, or null for cross-origin / empty frames. */
export function sameOriginFrameDocument(el: Element): Document | null {
  if (el.tagName !== 'IFRAME') return null
  try {
    const doc = (el as HTMLIFrameElement).contentDocument
    if (doc && doc.documentElement) return doc
  } catch {
    /* cross-origin */
  }
  return null
}

/** Visible text owned directly by an element (not its descendants). */
export function directTextOf(el: Element): string {
  let out = ''
  for (const node of Array.from(el.childNodes)) {
    if (node.nodeType === Node.TEXT_NODE) out += node.textContent ?? ''
  }
  return cleanText(out)
}

function cssPathUsable(el: Element): boolean {
  try {
    // Selector fallback runs in the top document only; shadow roots and
    // iframe documents need the live WeakRef instead.
    return el.ownerDocument === document && el.getRootNode() === document
  } catch {
    return false
  }
}

export function getRef(el: Element): string {
  const existing = byEl.get(el)
  if (existing && byRef.has(existing)) return existing
  const ref = `e${++refCounter}`
  byEl.set(el, ref)
  byRef.set(ref, { el: new WeakRef(el), selector: cssPathUsable(el) ? cssPath(el) : '' })
  return ref
}

/** Look up an element created with getRef without minting a new ref. */
export function peekRef(el: Element): string | undefined {
  const existing = byEl.get(el)
  if (existing && byRef.has(existing)) return existing
  return undefined
}

export function resolveRef(ref: string): Element | null {
  const rec = byRef.get(ref)
  if (!rec) return null
  const alive = rec.el.deref()
  if (alive && alive.isConnected) return alive
  if (!rec.selector) return null
  try {
    const found = document.querySelector(rec.selector)
    if (found) {
      rec.el = new WeakRef(found)
      return found
    }
  } catch {
    /* selector no longer valid */
  }
  return null
}

export function isRendered(el: Element): boolean {
  if (!isHtmlElement(el) && !isSvgElement(el)) return true
  if ((el as HTMLElement).hidden) return false
  const style = viewOf(el).getComputedStyle(el)
  if (style.display === 'none' || style.visibility === 'hidden' || style.visibility === 'collapse') return false
  if (style.display === 'contents') return true
  if (el.getClientRects().length > 0) return true
  // Same-origin iframe documents that are not laid out still report rects
  // only when their frame is rendered; keep zero-rect detection for them.
  return false
}

export function isInteractive(el: Element): boolean {
  const tag = el.tagName
  if (tag === 'BUTTON' || tag === 'SELECT' || tag === 'TEXTAREA' || tag === 'SUMMARY') return true
  if (tag === 'A') return el.hasAttribute('href')
  if (tag === 'INPUT') return (el as HTMLInputElement).type !== 'hidden'
  if ((el as HTMLElement).isContentEditable === true) return true
  const role = el.getAttribute('role')?.toLowerCase()
  if (role) {
    return INTERACTIVE_ROLES.has(role)
  }
  return false
}

const INTERACTIVE_ROLES = new Set([
  'button', 'link', 'checkbox', 'radio', 'switch', 'tab', 'menuitem', 'menuitemcheckbox', 'menuitemradio',
  'option', 'combobox', 'listbox', 'textbox', 'searchbox', 'slider', 'spinbutton', 'treeitem',
])

export function implicitRole(el: Element): string | null {
  const attrRole = el.getAttribute('role')?.toLowerCase().trim()
  if (attrRole) return attrRole
  const tag = el.tagName
  if (tag === 'A') return el.hasAttribute('href') ? 'link' : null
  if (tag === 'BUTTON') return 'button'
  if (tag === 'SELECT') return (el as HTMLSelectElement).multiple ? 'listbox' : 'combobox'
  if (tag === 'TEXTAREA') return 'textbox'
  if (tag === 'IMG') return el.getAttribute('alt') ? 'img' : null
  if (tag === 'IFRAME') return 'iframe'
  if (tag === 'FORM') return 'form'
  if (tag === 'NAV') return 'navigation'
  if (tag === 'MAIN') return 'main'
  if (tag === 'HEADER') return 'banner'
  if (tag === 'FOOTER') return 'contentinfo'
  if (tag === 'ASIDE') return 'complementary'
  if (tag === 'DIALOG') return 'dialog'
  if (tag === 'UL' || tag === 'OL') return 'list'
  if (tag === 'LI') return 'listitem'
  if (tag === 'TABLE') return 'table'
  if (tag === 'TR') return 'row'
  if (tag === 'TD') return 'cell'
  if (tag === 'TH') return 'columnheader'
  if (tag === 'SUMMARY') return 'button'
  if (tag === 'DETAILS') return 'group'
  if (tag === 'VIDEO') return 'video'
  if (tag === 'AUDIO') return 'audio'
  if (tag === 'H1' || tag === 'H2' || tag === 'H3' || tag === 'H4' || tag === 'H5' || tag === 'H6') return 'heading'
  if (tag === 'INPUT') {
    const type = (el as HTMLInputElement).type
    switch (type) {
      case 'tel':
      case 'text':
      case 'url':
      case 'email':
      case 'password':
      case 'search':
        return type === 'search' ? 'searchbox' : 'textbox'
      case 'checkbox':
        return 'checkbox'
      case 'radio':
        return 'radio'
      case 'range':
        return 'slider'
      case 'number':
        return 'spinbutton'
      case 'submit':
      case 'button':
      case 'reset':
      case 'image':
      case 'file':
        return 'button'
      default:
        return null
    }
  }
  return null
}

/**
 * Values that should never be serialized into a page snapshot. The check is
 * deliberately descriptive: sites label the same secret field in many ways.
 */
export function isSensitiveField(el: Element): boolean {
  if (!isInput(el) && !isTextArea(el)) return false
  const type = isInput(el) ? (el.type || 'text').toLowerCase() : 'textarea'
  if (type === 'password') return true
  const autocomplete = (el.getAttribute('autocomplete') ?? '').toLowerCase()
  if (
    /(^|\s)(current-password|new-password|one-time-code|cc-number|cc-csc|cc-exp|cc-exp-month|cc-exp-year)(\s|$)/.test(
      autocomplete,
    )
  ) {
    return true
  }
  const hint = [
    el.getAttribute('name'),
    el.getAttribute('id'),
    el.getAttribute('placeholder'),
    el.getAttribute('aria-label'),
  ]
    .filter(Boolean)
    .join(' ')
    .toLowerCase()
  return /pass(word|code)?|otp|one[- ]?time|2fa|mfa|totp|cvv|cvc|card[- ]?(number|no)|credit[- ]?card|debit[- ]?card|security[- ]?code|ssn|social[- ]?security|tax[- ]?id|iban|account[- ]?number|routing[- ]?number|secret|token/.test(
    hint,
  )
}

export function cleanText(text: string | null | undefined, max = 160): string {
  if (!text) return ''
  const collapsed = text.replace(/\s+/g, ' ').trim()
  return collapsed.length > max ? collapsed.slice(0, max - 1) + '…' : collapsed
}

function labelById(el: Element, id: string): string {
  const root = el.getRootNode() as any
  const scope = root && typeof root.querySelector === 'function' ? root : null
  let label: Element | null = null
  try {
    label = scope?.querySelector(`label[for="${cssEscape(id)}"]`) ?? null
  } catch {
    label = null
  }
  if (!label && scope !== el.ownerDocument) {
    try {
      label = el.ownerDocument.querySelector(`label[for="${cssEscape(id)}"]`)
    } catch {
      label = null
    }
  }
  return label?.textContent?.trim() ?? ''
}

function labelledByText(el: Element, labelledby: string): string {
  const root = el.getRootNode() as any
  const parts = labelledby.split(/\s+/).map((id) => {
    const inside = root && typeof root.getElementById === 'function' ? root.getElementById(id) : null
    return inside?.textContent ?? el.ownerDocument.getElementById(id)?.textContent ?? ''
  })
  return cleanText(parts.join(' '))
}

export function accessibleName(el: Element): string {
  const ariaLabel = el.getAttribute('aria-label')
  if (ariaLabel?.trim()) return cleanText(ariaLabel)
  const labelledby = el.getAttribute('aria-labelledby')
  if (labelledby) {
    const joined = labelledByText(el, labelledby)
    if (joined) return joined
  }
  const tag = el.tagName
  if (tag === 'INPUT' || tag === 'SELECT' || tag === 'TEXTAREA') {
    const id = el.getAttribute('id')
    if (id) {
      const label = labelById(el, id)
      if (label) return cleanText(label, 120)
    }
    const wrapping = el.closest('label')
    if (wrapping?.textContent?.trim()) return cleanText(wrapping.textContent, 120)
  }
  if (tag === 'IMG') {
    const alt = el.getAttribute('alt')
    if (alt?.trim()) return cleanText(alt, 120)
  }
  const placeholder = el.getAttribute('placeholder')
  if (placeholder?.trim() && isInteractive(el)) return cleanText(placeholder, 120)
  const title = el.getAttribute('title')
  if (title?.trim()) return cleanText(title, 120)
  if (isInteractive(el) || implicitRole(el) === 'heading' || tag === 'A' || tag === 'BUTTON') {
    return cleanText(el.textContent ?? '', 120)
  }
  return ''
}

export function cssEscape(value: string): string {
  const view: any = typeof window !== 'undefined' ? window : undefined
  if (view && view.CSS && typeof view.CSS.escape === 'function') return view.CSS.escape(value)
  return value.replace(/[^a-zA-Z0-9_-]/g, (c) => `\\${c}`)
}

export function cssPath(el: Element): string {
  if (!cssPathUsable(el)) return ''
  const parts: string[] = []
  let node: Element | null = el
  let depth = 0
  while (node && node.nodeType === 1 && depth < 6 && node !== document.documentElement) {
    let part = node.tagName.toLowerCase()
    const id = node.getAttribute('id')
    if (id) {
      part = `#${cssEscape(id)}`
      parts.unshift(part)
      break
    }
    const parent = node.parentElement
    if (parent) {
      const siblings = Array.from(parent.children).filter((c) => c.tagName === node!.tagName)
      if (siblings.length > 1) {
        part += `:nth-of-type(${siblings.indexOf(node) + 1})`
      }
    }
    parts.unshift(part)
    node = node.parentElement
    depth++
  }
  return parts.join(' > ')
}

export function describeElement(el: Element): string {
  const role = implicitRole(el) ?? el.tagName.toLowerCase()
  const name = accessibleName(el)
  const tag = el.tagName.toLowerCase()
  return name ? `${role} "${name}" <${tag}>` : `<${tag}>`
}

/**
 * CSS selector lookup. Supports shadow-piercing chains with `>>>`:
 * `my-widget >>> button.save` searches into open shadow roots.
 */
export function queryBySelector(selector: string): Element | null {
  try {
    if (selector.includes('>>>')) {
      const parts = selector.split('>>>').map((part) => part.trim()).filter(Boolean)
      let root: Document | ShadowRoot = document
      let current: Element | null = null
      for (let index = 0; index < parts.length; index++) {
        const part = parts[index]
        current = (root as any).querySelector(part) as Element | null
        if (!current) return null
        if (index === parts.length - 1) return current
        root = current.shadowRoot as ShadowRoot
        if (!root) return null
      }
      return current
    }
    return document.querySelector(selector)
  } catch {
    return null
  }
}

/** Collect elements from the top document, open shadow roots and same-origin iframes. */
export function collectElements(root: Document | ShadowRoot | Element, out: Element[] = []): Element[] {
  let children: Element[]
  try {
    children = Array.from(root.children)
  } catch {
    return out
  }
  for (const el of children) {
    out.push(el)
    if (el.shadowRoot) collectElements(el.shadowRoot, out)
    if (el.tagName === 'IFRAME') {
      const frameDoc = sameOriginFrameDocument(el)
      if (frameDoc?.body) collectElements(frameDoc.body, out)
    }
    collectElements(el, out)
  }
  return out
}

export function findByText(text: string): Element | null {
  const needle = text.toLowerCase()
  const candidates = collectElements(document.body ?? document.documentElement).filter((el) => {
    const tag = el.tagName
    return (
      tag === 'A' ||
      tag === 'BUTTON' ||
      tag === 'INPUT' ||
      tag === 'SELECT' ||
      tag === 'TEXTAREA' ||
      tag === 'SUMMARY' ||
      tag === 'LABEL' ||
      el.hasAttribute('role') ||
      (el as HTMLElement).isContentEditable === true ||
      el.hasAttribute('onclick')
    )
  })
  // exact name match first
  for (const el of candidates) {
    if (!isRendered(el)) continue
    const name = accessibleName(el).toLowerCase()
    if (name === needle) return el
  }
  // then visible text match on interactive-ish nodes
  for (const el of candidates) {
    if (!isRendered(el)) continue
    const own = cleanText(el.textContent, 300).toLowerCase()
    if (own.includes(needle)) return el
  }
  return null
}

export function resolveTarget(params: { ref?: string; selector?: string; text?: string }): Element {
  if (params.ref) {
    const el = resolveRef(params.ref)
    if (!el) throw new Error(`ref ${params.ref} is stale or unknown — take a fresh browser_snapshot and use the new ref`)
    return el
  }
  if (params.selector) {
    const el = queryBySelector(params.selector)
    if (!el) throw new Error(`selector "${params.selector}" matched no element`)
    return el
  }
  if (params.text) {
    const el = findByText(params.text)
    if (!el) throw new Error(`no interactive element found with text "${params.text}"`)
    return el
  }
  throw new Error('provide one of: ref, selector, text')
}
