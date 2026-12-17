import {
  accessibleName,
  cleanText,
  collectElements,
  directTextOf,
  getRef,
  implicitRole,
  isInteractive,
  isRendered,
  isSensitiveField,
  isInput,
} from './dom'

export interface FindOptions {
  query?: string
  role?: string
  limit?: number
}

interface Candidate {
  el: Element
  order: number
  score: number
  kind: 'interactive' | 'heading' | 'img' | 'iframe' | 'text'
  role: string
  name: string
  ownText: string
}

const SKIP_TAGS = new Set([
  'SCRIPT', 'STYLE', 'NOSCRIPT', 'TEMPLATE', 'HEAD', 'META', 'LINK', 'BASE', 'TITLE', 'BR', 'WBR',
])

const ROLE_ALIASES: Record<string, string[]> = {
  text: ['text'],
  link: ['link', 'a'],
  button: ['button'],
  heading: ['heading', 'h1', 'h2', 'h3', 'h4', 'h5', 'h6'],
  textbox: ['textbox', 'searchbox', 'textarea'],
  input: ['textbox', 'searchbox', 'spinbutton', 'checkbox', 'radio', 'button', 'slider', 'textarea', 'input'],
  image: ['img', 'image'],
  img: ['img', 'image'],
}

function roleMatches(roleFilter: string, candidate: Candidate): boolean {
  const wanted = roleFilter.trim().toLowerCase()
  if (!wanted) return true
  const accepted = ROLE_ALIASES[wanted] ?? [wanted]
  if (accepted.includes(candidate.role.toLowerCase())) return true
  if (accepted.includes(candidate.kind)) return true
  if (wanted === 'text' && candidate.kind === 'text') return true
  if (candidate.kind === 'text' && accepted.includes('text')) return true
  return accepted.includes(candidate.el.tagName.toLowerCase())
}

export function findElements(options: FindOptions): string {
  const query = options.query?.trim()
  const role = options.role?.trim()
  if (!query && !role) throw new Error('provide query, role, or both')
  const limit = Math.min(Math.max(Math.round(options.limit ?? 20), 1), 50)
  const needle = query?.toLowerCase() ?? ''

  const elements = collectElements(document.body ?? document.documentElement)
  const seenText = new Map<string, Element>()
  const matches: Candidate[] = []
  let order = 0

  for (const el of elements) {
    order++
    if (SKIP_TAGS.has(el.tagName)) continue
    if (!isRendered(el)) continue

    const interactive = isInteractive(el)
    const ariaRole = implicitRole(el)
    const tag = el.tagName.toLowerCase()
    const kind: Candidate['kind'] = interactive
      ? 'interactive'
      : ariaRole === 'heading'
        ? 'heading'
        : tag === 'img'
          ? 'img'
          : tag === 'iframe'
            ? 'iframe'
            : 'text'
    const ownText = directTextOf(el)
    if (kind === 'text' && ownText.length < 2) continue

    const name = accessibleName(el) || (kind === 'text' ? ownText : '')
    if (!name && !ownText) continue

    const candidate: Candidate = {
      el,
      order,
      score: 99,
      kind,
      role: ariaRole ?? (kind === 'text' ? 'text' : tag),
      name,
      ownText,
    }
    if (!roleMatches(role ?? '', candidate)) continue

    if (needle) {
      const nameL = name.toLowerCase()
      const textL = ownText.toLowerCase()
      const nameExact = nameL === needle
      const textExact = textL === needle
      if (nameExact || textExact) candidate.score = 0
      else if (nameL.startsWith(needle) || textL.startsWith(needle)) candidate.score = 1
      else if (nameL.includes(needle)) candidate.score = 2
      else if (textL.includes(needle)) candidate.score = 3
      else continue
    } else {
      candidate.score = 2
    }

    // Deduplicate identical text lines from nested wrappers.
    if (kind === 'text') {
      const key = ownText.toLowerCase()
      const previous = seenText.get(key)
      if (previous) continue
      seenText.set(key, el)
    }
    matches.push(candidate)
  }

  if (matches.length === 0) {
    const wanted = [query ? `text ${JSON.stringify(query)}` : '', role ? `role ${JSON.stringify(role)}` : '']
      .filter(Boolean)
      .join(' with ')
    return `no elements matched ${wanted}. Take a browser_snapshot to see the page, or try a shorter query.`
  }

  matches.sort((a, b) => a.score - b.score || a.order - b.order)
  const shown = matches.slice(0, limit)
  const lines: string[] = []
  let refs = 0

  for (const item of shown) {
    const tag = item.el.tagName.toLowerCase()
    if (item.kind === 'interactive') {
      refs++
      const bits = [`- [ref=${getRef(item.el)}] ${item.role} ${JSON.stringify(item.name || item.ownText)} <${tag}>`]
      if (item.el.hasAttribute('href')) bits.push(`href=${JSON.stringify(item.el.getAttribute('href'))}`)
      if (isInput(item.el) && item.el.type !== 'file' && item.el.type !== 'hidden') {
        if (item.el.type === 'checkbox' || item.el.type === 'radio') bits.push(`checked=${item.el.checked}`)
        else if (item.el.value && !isSensitiveField(item.el) && item.el.type !== 'password') {
          bits.push(`value=${JSON.stringify(cleanText(item.el.value, 60))}`)
        }
      }
      if ((item.el as HTMLButtonElement).disabled) bits.push('[disabled]')
      lines.push(bits.join(' '))
    } else if (item.kind === 'heading') {
      lines.push(`- heading ${JSON.stringify(item.name)} <${tag}>`)
    } else if (item.kind === 'img') {
      lines.push(`- img ${JSON.stringify(item.name)} <img>`)
    } else if (item.kind === 'iframe') {
      const src = item.el.getAttribute('src') ?? ''
      lines.push(`- iframe ${JSON.stringify(item.name)} <iframe>${src ? ` src=${JSON.stringify(cleanText(src, 80))}` : ''}`)
    } else {
      lines.push(`- text <${tag}> ${JSON.stringify(cleanText(item.ownText, 160))}`)
    }
  }

  const header =
    matches.length > shown.length
      ? `found ${matches.length} matches — showing the best ${shown.length}:`
      : `found ${shown.length} match${shown.length === 1 ? '' : 'es'}:`
  const footer =
    refs > 0
      ? '\n[refs work with browser_click, browser_type, browser_select, browser_hover. Use browser_snapshot for surrounding page structure.]'
      : '\n[matched text or non-interactive elements have no refs; use browser_snapshot for structure.]'
  return `${header}\n${lines.join('\n')}${footer}`
}
