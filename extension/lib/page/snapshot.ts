import {
  accessibleName,
  cleanText,
  getRef,
  isInteractive,
  isRendered,
  isSensitiveField,
  implicitRole,
  isSvgElement,
  sameOriginFrameDocument,
} from './dom'

export type SnapshotMode = 'full' | 'roles'

export interface SnapshotResult {
  text: string
  lineCount: number
  refCount: number
  truncated: boolean
  mode?: SnapshotMode
}

type LineKind = 'interactive' | 'heading' | 'img' | 'iframe' | 'landmark' | 'structure' | 'text' | 'shadow'

const SKIP_TAGS = new Set([
  'SCRIPT', 'STYLE', 'NOSCRIPT', 'TEMPLATE', 'HEAD', 'META', 'LINK', 'BASE', 'TITLE', 'BR', 'WBR',
])

const STRUCTURAL_TAGS = new Set([
  'MAIN', 'NAV', 'HEADER', 'FOOTER', 'ASIDE', 'FORM', 'DIALOG', 'SECTION', 'ARTICLE', 'UL', 'OL', 'TABLE', 'DETAILS',
  'IMG', 'IFRAME', 'VIDEO', 'AUDIO', 'FIGURE', 'TR',
])

const LANDMARK_TAGS = new Set(['MAIN', 'NAV', 'HEADER', 'FOOTER', 'ASIDE', 'DIALOG'])

interface RenderLine {
  text: string
  isRef: boolean
  kind: LineKind
}

function renderElement(el: Element): RenderLine | null {
  const tag = el.tagName.toLowerCase()
  if (isSvgElement(el)) {
    if (tag === 'svg') return { text: 'svg', isRef: false, kind: 'structure' }
    return null
  }

  const role = implicitRole(el)
  const name = accessibleName(el)
  const interactive = isInteractive(el)

  if (tag === 'input') {
    const input = el as HTMLInputElement
    const type = input.type
    const bits = [`${role ?? 'input'}${name ? ` "${name}"` : ''}`]
    bits.push(`[ref=${getRef(el)}]`)
    if (type !== 'text' && type !== 'checkbox' && type !== 'radio' && type !== 'button' && type !== 'submit') {
      bits.push(`type=${type}`)
    }
    // Never put secret fields (passwords, OTPs, payment data, …) into a
    // snapshot that may be sent to the model provider.
    const secret = isSensitiveField(input)
    if (!secret && (type === 'text' || type === 'search' || type === 'email' || type === 'url' || type === 'tel' || type === 'number')) {
      if (input.value) bits.push(`value="${cleanText(input.value, 60)}"`)
    }
    if (type === 'checkbox' || type === 'radio') bits.push(`checked=${input.checked}`)
    if (input.disabled) bits.push('[disabled]')
    if (input.readOnly) bits.push('[readonly]')
    return { text: bits.join(' '), isRef: true, kind: 'interactive' }
  }

  if (tag === 'select') {
    const select = el as HTMLSelectElement
    const bits = [`combobox${name ? ` "${name}"` : ''}`, `[ref=${getRef(el)}]`]
    const selected = select.selectedOptions[0]
    if (selected) bits.push(`value="${cleanText(selected.textContent ?? selected.value, 40)}"`)
    if (select.disabled) bits.push('[disabled]')
    return { text: bits.join(' '), isRef: true, kind: 'interactive' }
  }

  if (tag === 'textarea') {
    const ta = el as HTMLTextAreaElement
    const bits = [`textbox${name ? ` "${name}"` : ''}`, `[ref=${getRef(el)}]`]
    if (ta.value && !isSensitiveField(ta)) bits.push(`value="${cleanText(ta.value, 60)}"`)
    if (ta.disabled) bits.push('[disabled]')
    return { text: bits.join(' '), isRef: true, kind: 'interactive' }
  }

  if (tag === 'a' && el.hasAttribute('href')) {
    const href = el.getAttribute('href') ?? ''
    const shown = href.length > 80 ? href.slice(0, 79) + '…' : href
    return { text: `link${name ? ` "${name}"` : ''} [ref=${getRef(el)}]${shown ? ` href="${shown}"` : ''}`, isRef: true, kind: 'interactive' }
  }

  if (interactive) {
    const bits = [`${role ?? tag}${name ? ` "${name}"` : ''}`, `[ref=${getRef(el)}]`]
    if ((el as HTMLElement).isContentEditable) bits.push('[editable]')
    return { text: bits.join(' '), isRef: true, kind: 'interactive' }
  }

  if (role === 'heading') {
    const level = tag.charAt(1)
    return { text: `heading "${name}" [level=${level}]`, isRef: false, kind: 'heading' }
  }

  if (tag === 'img') {
    const alt = el.getAttribute('alt')
    return alt ? { text: `img "${cleanText(alt, 120)}"`, isRef: false, kind: 'img' } : null
  }

  if (tag === 'iframe') {
    const src = el.getAttribute('src') ?? ''
    const shown = src.length > 80 ? src.slice(0, 79) + '…' : src
    const frameDoc = sameOriginFrameDocument(el)
    const suffix = frameDoc ? ' (same-origin)' : ''
    return { text: `iframe${name ? ` "${name}"` : ''}${shown ? ` src="${shown}"` : ''}${suffix}`, isRef: false, kind: 'iframe' }
  }

  if (STRUCTURAL_TAGS.has(el.tagName)) {
    const label = name ? ` "${name}"` : ''
    const kind: LineKind = LANDMARK_TAGS.has(el.tagName) || (el.tagName === 'FORM' && name) ? 'landmark' : 'structure'
    return { text: `${role ?? tag}${label}`, isRef: false, kind }
  }

  return null
}

function directText(el: Element): string {
  let out = ''
  for (const node of Array.from(el.childNodes)) {
    if (node.nodeType === Node.TEXT_NODE) out += node.textContent ?? ''
  }
  return cleanText(out)
}

/** Interactive elements in snapshot order, each with its stable ref. Used by annotate. */
export function collectInteractiveRefs(): Array<{ el: Element; ref: string }> {
  const out: Array<{ el: Element; ref: string }> = []
  const visit = (el: Element, depth: number): void => {
    if (depth > 60 || SKIP_TAGS.has(el.tagName)) return
    if (!isRendered(el)) return
    let printed: RenderLine | null = null
    try {
      printed = renderElement(el)
    } catch {
      printed = null
    }
    if (printed?.kind === 'interactive') {
      out.push({ el, ref: getRef(el) })
      return
    }
    if (isInteractive(el) || implicitRole(el) === 'heading' || printed?.text === 'svg') return

    for (const child of Array.from(el.children)) visit(child, depth + 1)
    if (el.tagName === 'IFRAME') {
      const frameDoc = sameOriginFrameDocument(el)
      if (frameDoc?.body) {
        for (const child of Array.from(frameDoc.body.children)) visit(child, depth + 1)
      }
    }
    const shadow = el.shadowRoot
    if (shadow) {
      for (const child of Array.from(shadow.children)) visit(child, depth + 1)
    }
  }
  const root = document.body ?? document.documentElement
  if (root) visit(root, 0)
  return out
}

export function buildSnapshot(options: { mode?: SnapshotMode; maxLines?: number } = {}): SnapshotResult {
  const mode: SnapshotMode = options.mode === 'roles' ? 'roles' : 'full'
  const maxLines = options.maxLines ?? 2500
  const lines: string[] = []
  let truncated = false
  let refCount = 0

  const pushLine = (indent: string, line: RenderLine): void => {
    if (lines.length >= maxLines) {
      truncated = true
      return
    }
    if (mode === 'roles') {
      if (line.kind === 'structure') return
      if (line.kind === 'text') lines.push(`- text: ${line.text}`)
      else lines.push(`- ${line.text}`)
    } else {
      lines.push(`${indent}- ${line.text}`)
    }
    if (line.isRef) refCount++
  }

  const emit = (el: Element, depth: number): void => {
    if (truncated || depth > 60) return
    if (SKIP_TAGS.has(el.tagName)) return
    if (lines.length >= maxLines) {
      truncated = true
      return
    }

    const rendered = isRendered(el)
    if (!rendered) return

    let printed: RenderLine | null = null
    try {
      printed = renderElement(el)
    } catch {
      printed = null
    }

    const indent = '  '.repeat(Math.min(depth, 40))
    if (printed) pushLine(indent, printed)

    // Interactive elements and headings already carry their accessible name — skip their subtree.
    if (isInteractive(el) || implicitRole(el) === 'heading') return
    if (printed?.text === 'svg') return

    const childDepth = printed ? depth + 1 : depth

    if (!printed) {
      const text = directText(el)
      if (text && text.length > 1) pushLine(indent, { text: `"${text}"`, isRef: false, kind: 'text' })
    }
    if (truncated) return

    let childCount = 0
    for (const child of Array.from(el.children)) {
      if (childCount > 500) {
        if (lines.length < maxLines) {
          lines.push(`${'  '.repeat(Math.min(childDepth, 40))}- … (${el.children.length - childCount} more children)`)
        } else truncated = true
        break
      }
      emit(child, childDepth)
      if (truncated) return
      childCount++
    }

    if (el.tagName === 'IFRAME') {
      const frameDoc = sameOriginFrameDocument(el)
      if (frameDoc?.body) {
        const bodyIndent = '  '.repeat(Math.min(childDepth, 40))
        const bodyText = directText(frameDoc.body)
        if (bodyText && bodyText.length > 1) {
          pushLine(bodyIndent, { text: `"${bodyText}"`, isRef: false, kind: 'text' })
        }
        for (const child of Array.from(frameDoc.body.children)) {
          emit(child, childDepth)
          if (truncated) return
        }
      }
    }

    const shadow = el.shadowRoot
    if (shadow && shadow.children.length > 0) {
      const shadowIndent = '  '.repeat(Math.min(childDepth, 40))
      pushLine(shadowIndent, { text: 'shadow-root (open)', isRef: false, kind: 'shadow' })
      for (const child of Array.from(shadow.children)) {
        emit(child, childDepth + 1)
        if (truncated) return
      }
    }
  }

  const root = document.body ?? document.documentElement
  if (root) emit(root, 0)

  return { text: lines.join('\n'), lineCount: lines.length, refCount, truncated, mode }
}
