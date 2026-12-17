/**
 * Set-of-marks overlay for annotated screenshots: draws each interactive
 * element's snapshot ref on top of the page, captures, then removes it.
 */
import { collectInteractiveRefs } from './snapshot'
import { viewOf } from './dom'

const MAX_MARKS = 150
const ATTR = 'data-ocb-annotate'

function rectInTopViewport(el: Element): { x: number; y: number; width: number; height: number } {
  const rect = el.getBoundingClientRect()
  let x = rect.left
  let y = rect.top
  try {
    let view: any = viewOf(el)
    let guard = 0
    while (view && view !== window && guard++ < 5) {
      const frameEl = view.frameElement as Element | null
      if (!frameEl) break
      const frameRect = frameEl.getBoundingClientRect()
      x += frameRect.left
      y += frameRect.top
      view = viewOf(frameEl)
    }
  } catch {
    /* cross-origin parent — keep document-local coordinates */
  }
  return { x, y, width: rect.width, height: rect.height }
}

export async function annotatePage(): Promise<{ count: number; labels: string[] }> {
  clearAnnotation()
  const targets = collectInteractiveRefs()
  const overlay = document.createElement('div')
  overlay.setAttribute(ATTR, '1')
  overlay.style.cssText = [
    'position:absolute',
    'left:0',
    'top:0',
    `width:${Math.max(document.documentElement.scrollWidth, window.innerWidth)}px`,
    `height:${Math.max(document.documentElement.scrollHeight, window.innerHeight)}px`,
    'pointer-events:none',
    'z-index:2147483646',
    'overflow:hidden',
  ].join(';')

  const labels: string[] = []
  let count = 0
  for (const { el, ref } of targets) {
    if (count >= MAX_MARKS) break
    let box: { x: number; y: number; width: number; height: number }
    try {
      box = rectInTopViewport(el)
    } catch {
      continue
    }
    if (box.width < 4 || box.height < 4) continue
    count++
    const left = Math.round(box.x + window.scrollX)
    const top = Math.round(box.y + window.scrollY)

    const outline = document.createElement('div')
    outline.style.cssText = [
      'position:absolute',
      `left:${left - 1}px`,
      `top:${top - 1}px`,
      `width:${Math.round(box.width) + 2}px`,
      `height:${Math.round(box.height) + 2}px`,
      'border:2px solid #f97316',
      'border-radius:3px',
      'box-sizing:border-box',
    ].join(';')

    const tag = document.createElement('span')
    tag.textContent = ref
    tag.style.cssText = [
      'position:absolute',
      `left:${left - 1}px`,
      `top:${top < 16 ? top + 1 : top - 15}px`,
      'background:#111827',
      'color:#ffffff',
      'font:700 10px/12px ui-monospace,SFMono-Regular,Menlo,Consolas,monospace',
      'padding:1px 4px',
      'border-radius:3px',
      'white-space:nowrap',
    ].join(';')

    overlay.appendChild(outline)
    overlay.appendChild(tag)
    labels.push(`${ref}: ${describeShort(el)}`)
  }
  document.documentElement.appendChild(overlay)

  // Give the compositor two frames so the overlay is in the captured pixels.
  await new Promise<void>((resolve) => {
    try {
      requestAnimationFrame(() => requestAnimationFrame(() => resolve()))
    } catch {
      setTimeout(resolve, 50)
    }
  })
  return { count, labels }
}

function describeShort(el: Element): string {
  const name =
    (el.getAttribute('aria-label') ?? '').trim() ||
    (el.getAttribute('placeholder') ?? '').trim() ||
    (el.textContent ?? '').replace(/\s+/g, ' ').trim() ||
    (el as HTMLInputElement).value ||
    ''
  return `${el.tagName.toLowerCase()}${name ? ` ${JSON.stringify(name.slice(0, 40))}` : ''}`
}

export function clearAnnotation(): string {
  for (const node of Array.from(document.querySelectorAll(`[${ATTR}]`))) node.remove()
  return 'cleared annotation overlay'
}
