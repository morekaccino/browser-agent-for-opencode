/**
 * Self-contained page runtime for remote-CDP tabs. The whole function is sent
 * to the page with Runtime.evaluate, so it must not reference module scope and
 * must serialize with Function.prototype.toString().
 */
export function pageAgentMain(): void {
  const w = window as any
  if (w.__ocbAgent) return

  const dialogLog: any[] = []
  const refs = new Map<string, Element>()
  const byEl = new WeakMap<Element, string>()
  let refCounter = 0

  const viewOf = (el: Element): any => (el.ownerDocument && el.ownerDocument.defaultView) || window
  const tag = (el: Element): string => el.tagName.toLowerCase()
  const clean = (text: unknown, max = 160): string => {
    const collapsed = String(text ?? '').replace(/\s+/g, ' ').trim()
    return collapsed.length > max ? collapsed.slice(0, max - 1) + '…' : collapsed
  }
  const isHtml = (el: any): boolean => !!el && typeof el.focus === 'function' && typeof el.getBoundingClientRect === 'function'
  const isInput = (el: any): boolean => !!el && tag(el) === 'input'
  const isTextArea = (el: any): boolean => !!el && tag(el) === 'textarea'
  const isSelect = (el: any): boolean => !!el && tag(el) === 'select'
  const sameOriginFrameDocument = (el: Element): Document | null => {
    if (el.tagName !== 'IFRAME') return null
    try {
      const d = (el as HTMLIFrameElement).contentDocument
      return d && d.documentElement ? d : null
    } catch {
      return null
    }
  }

  const isRendered = (el: Element): boolean => {
    const s = tag(el)
    if (s !== 'svg' && !(el as HTMLElement).style) return true
    if ((el as HTMLElement).hidden) return false
    try {
      const style = viewOf(el).getComputedStyle(el)
      if (style.display === 'none' || style.visibility === 'hidden' || style.visibility === 'collapse') return false
      if (style.display === 'contents') return true
      return el.getClientRects().length > 0
    } catch {
      return true
    }
  }

  const INTERACTIVE_ROLES = new Set([
    'button', 'link', 'checkbox', 'radio', 'switch', 'tab', 'menuitem', 'menuitemcheckbox', 'menuitemradio',
    'option', 'combobox', 'listbox', 'textbox', 'searchbox', 'slider', 'spinbutton', 'treeitem',
  ])

  const implicitRole = (el: Element): string | null => {
    const r = el.getAttribute('role')
    if (r && r.trim()) return r.trim().toLowerCase()
    const s = el.tagName
    if (s === 'A') return el.hasAttribute('href') ? 'link' : null
    if (s === 'BUTTON') return 'button'
    if (s === 'SELECT') return (el as HTMLSelectElement).multiple ? 'listbox' : 'combobox'
    if (s === 'TEXTAREA') return 'textbox'
    if (s === 'IMG') return el.getAttribute('alt') ? 'img' : null
    if (s === 'IFRAME') return 'iframe'
    if (s === 'FORM') return 'form'
    if (s === 'NAV') return 'navigation'
    if (s === 'MAIN') return 'main'
    if (s === 'HEADER') return 'banner'
    if (s === 'FOOTER') return 'contentinfo'
    if (s === 'ASIDE') return 'complementary'
    if (s === 'DIALOG') return 'dialog'
    if (s === 'UL' || s === 'OL') return 'list'
    if (s === 'LI') return 'listitem'
    if (s === 'TABLE') return 'table'
    if (s === 'TR') return 'row'
    if (s === 'TD') return 'cell'
    if (s === 'TH') return 'columnheader'
    if (s === 'SUMMARY') return 'button'
    if (s === 'DETAILS') return 'group'
    if (s === 'VIDEO') return 'video'
    if (s === 'AUDIO') return 'audio'
    if (/^H[1-6]$/.test(s)) return 'heading'
    if (s === 'INPUT') {
      const type = (el as HTMLInputElement).type
      if (type === 'search') return 'searchbox'
      if (type === 'tel' || type === 'text' || type === 'url' || type === 'email' || type === 'password') return 'textbox'
      if (type === 'checkbox') return 'checkbox'
      if (type === 'radio') return 'radio'
      if (type === 'range') return 'slider'
      if (type === 'number') return 'spinbutton'
      if (type === 'submit' || type === 'button' || type === 'reset' || type === 'image' || type === 'file') return 'button'
    }
    return null
  }

  const isInteractive = (el: Element): boolean => {
    const s = el.tagName
    if (s === 'BUTTON' || s === 'SELECT' || s === 'TEXTAREA' || s === 'SUMMARY') return true
    if (s === 'A') return el.hasAttribute('href')
    if (s === 'INPUT') return (el as HTMLInputElement).type !== 'hidden'
    if ((el as HTMLElement).isContentEditable === true) return true
    const role = el.getAttribute('role')
    return !!role && INTERACTIVE_ROLES.has(role.toLowerCase())
  }

  const isSensitiveField = (el: Element): boolean => {
    if (!isInput(el) && !isTextArea(el)) return false
    const type = isInput(el) ? ((el as HTMLInputElement).type || 'text').toLowerCase() : 'textarea'
    if (type === 'password') return true
    const autocomplete = (el.getAttribute('autocomplete') || '').toLowerCase()
    if (/(^|\s)(current-password|new-password|one-time-code|cc-number|cc-csc|cc-exp|cc-exp-month|cc-exp-year)(\s|$)/.test(autocomplete)) return true
    const hint = [el.getAttribute('name'), el.getAttribute('id'), el.getAttribute('placeholder'), el.getAttribute('aria-label')]
      .filter(Boolean)
      .join(' ')
      .toLowerCase()
    return /pass(word|code)?|otp|one[- ]?time|2fa|mfa|totp|cvv|cvc|card[- ]?(number|no)|credit[- ]?card|debit[- ]?card|security[- ]?code|ssn|social[- ]?security|tax[- ]?id|iban|account[- ]?number|routing[- ]?number|secret|token/.test(hint)
  }

  const accessibleName = (el: Element): string => {
    const aria = el.getAttribute('aria-label')
    if (aria && aria.trim()) return clean(aria)
    const labelledby = el.getAttribute('aria-labelledby')
    if (labelledby) {
      const root: any = el.getRootNode()
      const parts = labelledby.split(/\s+/).map((id) => {
        const inside = root && typeof root.getElementById === 'function' ? root.getElementById(id) : null
        return (inside && inside.textContent) || (el.ownerDocument && el.ownerDocument.getElementById(id)?.textContent) || ''
      })
      const joined = clean(parts.join(' '))
      if (joined) return joined
    }
    const s = el.tagName
    if (s === 'INPUT' || s === 'SELECT' || s === 'TEXTAREA') {
      const id = el.getAttribute('id')
      if (id) {
        const root: any = el.getRootNode()
        let label: Element | null = null
        try {
          label = (root && typeof root.querySelector === 'function' ? root.querySelector('label[for="' + id.replace(/"/g, '\\"') + '"]') : null) ||
            el.ownerDocument.querySelector('label[for="' + id.replace(/"/g, '\\"') + '"]')
        } catch {
          label = null
        }
        if (label && label.textContent && label.textContent.trim()) return clean(label.textContent, 120)
      }
      const wrapping = el.closest('label')
      if (wrapping && wrapping.textContent && wrapping.textContent.trim()) return clean(wrapping.textContent, 120)
    }
    if (s === 'IMG') {
      const alt = el.getAttribute('alt')
      if (alt && alt.trim()) return clean(alt, 120)
    }
    const placeholder = el.getAttribute('placeholder')
    if (placeholder && placeholder.trim() && isInteractive(el)) return clean(placeholder, 120)
    const title = el.getAttribute('title')
    if (title && title.trim()) return clean(title, 120)
    if (isInteractive(el) || implicitRole(el) === 'heading' || s === 'A' || s === 'BUTTON') return clean(el.textContent || '', 120)
    return ''
  }

  const describeElement = (el: Element): string => {
    const role = implicitRole(el) || tag(el)
    const name = accessibleName(el)
    return name ? role + ' "' + name + '" <' + tag(el) + '>' : '<' + tag(el) + '>'
  }

  const getRef = (el: Element): string => {
    const existing = byEl.get(el)
    if (existing && refs.has(existing)) return existing
    const ref = 'e' + ++refCounter
    byEl.set(el, ref)
    refs.set(ref, el)
    return ref
  }

  const resolveRef = (ref: string): Element => {
    const el = refs.get(ref)
    if (!el || !el.isConnected) throw new Error('ref ' + ref + ' is stale or unknown — take a fresh browser_snapshot and use the new ref')
    return el
  }

  const allElements = (): Element[] => {
    const out: Element[] = []
    const visit = (root: any): void => {
      let children: Element[] = []
      try {
        children = Array.from(root.children || [])
      } catch {
        return
      }
      for (const el of children) {
        out.push(el)
        if (el.shadowRoot) visit(el.shadowRoot)
        const frameDoc = sameOriginFrameDocument(el)
        if (frameDoc && frameDoc.body) visit(frameDoc.body)
        visit(el)
      }
    }
    if (document.body) visit(document.body)
    return out
  }

  const findByText = (text: string): Element | null => {
    const needle = text.toLowerCase()
    const candidates = allElements().filter((el) => {
      const s = el.tagName
      return s === 'A' || s === 'BUTTON' || s === 'INPUT' || s === 'SELECT' || s === 'TEXTAREA' || s === 'SUMMARY' || s === 'LABEL' ||
        el.hasAttribute('role') || (el as HTMLElement).isContentEditable === true || el.hasAttribute('onclick')
    })
    for (const el of candidates) {
      if (isRendered(el) && accessibleName(el).toLowerCase() === needle) return el
    }
    for (const el of candidates) {
      if (isRendered(el) && clean(el.textContent, 300).toLowerCase().includes(needle)) return el
    }
    return null
  }

  const resolveTarget = (p: any): Element => {
    if (p && typeof p.ref === 'string' && p.ref) return resolveRef(p.ref)
    if (p && typeof p.selector === 'string' && p.selector) {
      let found: Element | null = null
      try {
        found = document.querySelector(p.selector)
      } catch {
        throw new Error('invalid CSS selector: ' + p.selector)
      }
      if (!found) throw new Error('selector "' + p.selector + '" matched no element')
      return found
    }
    if (p && typeof p.text === 'string' && p.text) {
      const found = findByText(p.text)
      if (!found) throw new Error('no interactive element found with text "' + p.text + '"')
      return found
    }
    throw new Error('provide one of: ref, selector, text')
  }

  const centerOf = (el: Element): { x: number; y: number; description: string } => {
    try {
      el.scrollIntoView({ block: 'center', inline: 'center', behavior: 'instant' as any })
    } catch {
      el.scrollIntoView()
    }
    const rect = el.getBoundingClientRect()
    return { x: rect.left + rect.width / 2, y: rect.top + rect.height / 2, description: describeElement(el) + ' [ref=' + getRef(el) + ']' }
  }

  /* ---------------------------------------------------------------- events */
  const pointerEvent = (type: string, el: Element, init: any = {}): any =>
    new (viewOf(el).PointerEvent || PointerEvent)(type, {
      bubbles: true, cancelable: true, composed: true, view: viewOf(el),
      detail: type === 'pointerdown' || type === 'pointerup' ? 1 : 0,
      pointerId: 1, pointerType: 'mouse', isPrimary: true, ...init,
    })
  const mouseEvent = (type: string, el: Element, init: any = {}): any =>
    new (viewOf(el).MouseEvent || MouseEvent)(type, {
      bubbles: true, cancelable: true, composed: true, view: viewOf(el), detail: 1, button: 0,
      buttons: type === 'mousedown' ? 1 : 0, ...init,
    })
  const keyEvent = (type: string, win: any, init: any): any => new (win.KeyboardEvent || KeyboardEvent)(type, init)

  const WRITE_ACTION = /(?:^|\b)(?:send|submit|post|publish|reply|buy|purchase|pay|checkout|delete|remove|confirm|save|upload|subscribe|unsubscribe|follow|share|withdraw|transfer)(?:\b|$)/i
  const nearestActionable = (el: Element): Element | null =>
    el.closest('button, a[href], input[type=button], input[type=submit], input[type=image], [role=button], [role=link]')
  const guardReadOnlyClick = (el: Element): void => {
    const target = nearestActionable(el) || el
    const visibleValue = isInput(target) && /^(?:button|submit|reset|image)$/.test((target as HTMLInputElement).type) ? (target as HTMLInputElement).value : ''
    const name = clean(accessibleName(target) || visibleValue || target.textContent, 160)
    let submitControl = false
    if (isInput(target)) submitControl = (target as HTMLInputElement).type === 'submit' || (target as HTMLInputElement).type === 'image'
    else if (target.tagName === 'BUTTON') submitControl = ((target.getAttribute('type') || 'submit').toLowerCase() === 'submit') && !!(target as HTMLButtonElement).form
    const href = target.tagName === 'A' ? target.getAttribute('href') || '' : ''
    const blocked = submitControl || WRITE_ACTION.test(name) ||
      (target.tagName === 'A' && (target.hasAttribute('download') || /^\s*(?:javascript|mailto|tel|sms):/i.test(href)))
    if (blocked) throw new Error('read-only workflow blocked click on ' + describeElement(target) + '. Report what you would do instead, or ask the user to enable "Allow submissions and messages".')
  }

  const clickElement = (el: Element, readOnly: boolean): string => {
    if (readOnly) guardReadOnlyClick(el)
    try {
      el.scrollIntoView({ block: 'center', inline: 'center', behavior: 'instant' as any })
    } catch {
      el.scrollIntoView()
    }
    const rect = el.getBoundingClientRect()
    const opts = { clientX: rect.left + rect.width / 2, clientY: rect.top + rect.height / 2 }
    el.dispatchEvent(pointerEvent('pointerover', el, opts))
    el.dispatchEvent(pointerEvent('pointerenter', el, { ...opts, bubbles: false }))
    el.dispatchEvent(mouseEvent('mouseover', el, opts))
    el.dispatchEvent(mouseEvent('mouseenter', el, { ...opts, bubbles: false }))
    el.dispatchEvent(pointerEvent('pointermove', el, opts))
    el.dispatchEvent(mouseEvent('mousemove', el, opts))
    el.dispatchEvent(pointerEvent('pointerdown', el, opts))
    el.dispatchEvent(mouseEvent('mousedown', el, opts))
    if (isHtml(el)) (el as HTMLElement).focus({ preventScroll: true })
    el.dispatchEvent(pointerEvent('pointerup', el, opts))
    el.dispatchEvent(mouseEvent('mouseup', el, opts))
    el.dispatchEvent(mouseEvent('click', el, opts))
    return 'clicked ' + describeElement(el) + ' [ref=' + getRef(el) + ']'
  }

  const hoverElement = (el: Element): string => {
    try {
      el.scrollIntoView({ block: 'center', inline: 'center', behavior: 'instant' as any })
    } catch {
      el.scrollIntoView()
    }
    const rect = el.getBoundingClientRect()
    const opts = { clientX: rect.left + rect.width / 2, clientY: rect.top + rect.height / 2 }
    el.dispatchEvent(pointerEvent('pointerover', el, opts))
    el.dispatchEvent(pointerEvent('pointerenter', el, { ...opts, bubbles: false }))
    el.dispatchEvent(mouseEvent('mouseover', el, opts))
    el.dispatchEvent(mouseEvent('mouseenter', el, { ...opts, bubbles: false }))
    el.dispatchEvent(pointerEvent('pointermove', el, opts))
    el.dispatchEvent(mouseEvent('mousemove', el, opts))
    return 'hovered ' + describeElement(el) + ' [ref=' + getRef(el) + '] (synthetic hover; CSS-only menus may need real input)'
  }

  const setNativeValue = (el: any, value: string): void => {
    try {
      const proto = isTextArea(el) ? viewOf(el).HTMLTextAreaElement.prototype : viewOf(el).HTMLInputElement.prototype
      const setter = Object.getOwnPropertyDescriptor(proto, 'value')?.set
      if (setter) setter.call(el, value)
      else el.value = value
    } catch {
      el.value = value
    }
  }

  const typeInto = (el: Element, text: string, clear: boolean, submit: boolean): string => {
    try {
      el.scrollIntoView({ block: 'center', inline: 'center', behavior: 'instant' as any })
    } catch {
      el.scrollIntoView()
    }
    if (isInput(el) || isTextArea(el)) {
      if (isInput(el) && (el as HTMLInputElement).type === 'file') throw new Error('cannot type into a file input (browser security)')
      ;(el as HTMLElement).focus({ preventScroll: true })
      const next = clear ? text : (el as HTMLInputElement).value + text
      if (clear && isInput(el) && (el as HTMLInputElement).select) {
        try {
          ;(el as HTMLInputElement).select()
        } catch {}
      }
      setNativeValue(el, next)
      const View = viewOf(el)
      el.dispatchEvent(new (View.InputEvent || InputEvent)('input', { bubbles: true, composed: true, data: text, inputType: 'insertText' }))
      el.dispatchEvent(new (View.Event || Event)('change', { bubbles: true }))
    } else if (isHtml(el) && (el as HTMLElement).isContentEditable) {
      ;(el as HTMLElement).focus({ preventScroll: true })
      const d = el.ownerDocument
      if (clear) {
        try {
          const range = d.createRange()
          range.selectNodeContents(el)
          const sel = d.getSelection()
          if (sel) {
            sel.removeAllRanges()
            sel.addRange(range)
          }
        } catch {}
      }
      let inserted = false
      try {
        inserted = d.execCommand('insertText', false, text)
      } catch {
        inserted = false
      }
      if (!inserted) {
        el.textContent = clear ? text : (el.textContent || '') + text
        try {
          el.dispatchEvent(new (viewOf(el).InputEvent || InputEvent)('input', { bubbles: true, composed: true, data: text, inputType: 'insertText' }))
        } catch {}
      }
    } else {
      throw new Error('cannot type into ' + describeElement(el) + ': not an input, textarea or contenteditable')
    }
    let message = 'typed ' + JSON.stringify(clean(text, 80)) + ' into ' + describeElement(el) + ' [ref=' + getRef(el) + ']'
    if (submit) message += '. ' + submitForm(el)
    return message
  }

  const submitForm = (el: Element): string => {
    const form = el.closest('form') as HTMLFormElement | null
    if (!form) return 'no form to submit'
    try {
      form.requestSubmit()
      return 'submitted form'
    } catch {
      const submit = form.querySelector('button[type=submit],input[type=submit]') as Element | null
      if (submit) {
        clickElement(submit, false)
        return 'submitted form (via submit button)'
      }
      return 'form found but could not submit'
    }
  }

  const KEY_CODES: Record<string, { code: string; keyCode: number }> = {
    Enter: { code: 'Enter', keyCode: 13 }, Tab: { code: 'Tab', keyCode: 9 }, Escape: { code: 'Escape', keyCode: 27 },
    Backspace: { code: 'Backspace', keyCode: 8 }, Delete: { code: 'Delete', keyCode: 46 },
    ArrowUp: { code: 'ArrowUp', keyCode: 38 }, ArrowDown: { code: 'ArrowDown', keyCode: 40 },
    ArrowLeft: { code: 'ArrowLeft', keyCode: 37 }, ArrowRight: { code: 'ArrowRight', keyCode: 39 },
    Home: { code: 'Home', keyCode: 36 }, End: { code: 'End', keyCode: 35 }, PageUp: { code: 'PageUp', keyCode: 33 },
    PageDown: { code: 'PageDown', keyCode: 34 }, ' ': { code: 'Space', keyCode: 32 },
  }

  const pressKey = (el: Element | null, rawKey: string): string => {
    const key = rawKey === 'Space' || rawKey === 'Spacebar' ? ' ' : rawKey === 'Esc' ? 'Escape' : rawKey === 'Return' ? 'Enter' : rawKey
    const doc = el && el.ownerDocument ? el.ownerDocument : document
    const active = doc.activeElement
    const targetEl: any = el || (active && isHtml(active) ? active : null)
    if (isHtml(el)) (el as HTMLElement).focus({ preventScroll: true })
    const target: any = targetEl || doc.body
    const win = targetEl ? viewOf(targetEl) : window
    const named = KEY_CODES[key]
    const upper = key.toUpperCase()
    const info = named || { code: upper.length === 1 && /[A-Z]/.test(upper) ? 'Key' + upper : upper.length === 1 && /[0-9]/.test(upper) ? 'Digit' + upper : key, keyCode: upper.length === 1 ? upper.charCodeAt(0) : 0 }
    const printable = upper.length === 1
    const init: any = { key, code: info.code, keyCode: info.keyCode, which: info.keyCode, bubbles: true, cancelable: true, composed: true, view: win }
    const notCancelled = target.dispatchEvent(keyEvent('keydown', win, init))
    if (printable || key === 'Enter') target.dispatchEvent(keyEvent('keypress', win, init))
    target.dispatchEvent(keyEvent('keyup', win, init))
    const message = 'pressed "' + key + '"' + (targetEl ? ' on ' + describeElement(targetEl) : '')
    if (!notCancelled) return message + ' (default prevented by the page)'
    if (key === 'Tab') {
      const focusables = allElements().filter((x: any) => {
        const s = x.tagName
        if (!(s === 'A' && x.hasAttribute('href')) && !(s === 'BUTTON' || s === 'INPUT' || s === 'SELECT' || s === 'TEXTAREA') && !x.hasAttribute('tabindex') && !x.isContentEditable) return false
        if (/^(INPUT|BUTTON|SELECT|TEXTAREA)$/.test(s) && x.disabled) return false
        return isRendered(x) && (x.tabIndex >= 0 || x.isContentEditable)
      })
      if (!focusables.length) return message + '. no focusable element found'
      const index = targetEl ? focusables.indexOf(targetEl) : -1
      const next: any = focusables[index + 1] || focusables[0]
      if (!next) return message + '. no focusable element found'
      if (isHtml(next)) (next as HTMLElement).focus()
      return message + '. focused ' + describeElement(next)
    }
    if (key === 'Enter') {
      if (targetEl && (targetEl.isContentEditable || isTextArea(targetEl))) return message + '. could not insert a line break'
      const action = targetEl ? nearestActionable(targetEl) : null
      if (action) return message + '. ' + clickElement(action, false)
      const form = targetEl && targetEl.closest ? targetEl.closest('form') : null
      if (form) return message + '. ' + submitForm(targetEl)
      return message
    }
    if (key === ' ') {
      const action = targetEl ? nearestActionable(targetEl) : null
      if (action) return message + '. ' + clickElement(action, false)
    }
    return message
  }

  const scrollPage = (opts: any): string => {
    if (opts.ref || opts.selector) {
      const el = resolveTarget({ ref: opts.ref, selector: opts.selector })
      el.scrollIntoView({ block: 'center', inline: 'center', behavior: 'smooth' })
      return 'scrolled ' + describeElement(el) + ' into view'
    }
    const amount = typeof opts.amount === 'number' ? opts.amount : 600
    const dir = opts.direction || 'down'
    const dx = dir === 'left' ? -amount : dir === 'right' ? amount : 0
    const dy = dir === 'up' ? -amount : dir === 'down' ? amount : 0
    window.scrollBy({ left: dx, top: dy, behavior: 'smooth' })
    return 'scrolled ' + dir + ' ' + amount + 'px (scrollY=' + Math.round(window.scrollY) + ')'
  }

  const selectOption = (el: Element, value: unknown, label: unknown): string => {
    if (!isSelect(el)) throw new Error('cannot select option on ' + describeElement(el) + ': not a <select>')
    const options = Array.from((el as HTMLSelectElement).options)
    const option =
      value != null
        ? options.find((o) => o.value === String(value))
        : label != null
          ? options.find((o) => clean(o.textContent, 200).toLowerCase() === String(label).toLowerCase())
          : undefined
    if (!option) {
      const available = options.slice(0, 20).map((o) => JSON.stringify(o.value) + ' (' + clean(o.textContent, 40) + ')').join(', ')
      throw new Error('option not found in ' + describeElement(el) + '. Available: ' + available)
    }
    ;(el as HTMLElement).focus({ preventScroll: true })
    ;(el as HTMLSelectElement).value = option.value
    el.dispatchEvent(new Event('input', { bubbles: true }))
    el.dispatchEvent(new Event('change', { bubbles: true }))
    return 'selected ' + JSON.stringify(clean(option.textContent, 40)) + ' in ' + describeElement(el) + ' [ref=' + getRef(el) + ']'
  }

  const waitFor = (opts: any): Promise<string> =>
    new Promise((resolve, reject) => {
      const timeout = Math.min(Math.max(typeof opts.timeout_ms === 'number' ? opts.timeout_ms : 10000, 500), 60000)
      const start = Date.now()
      const needle = typeof opts.text === 'string' ? opts.text.toLowerCase() : ''
      const attempt = (): void => {
        let result: string | null = null
        try {
          if (opts.ref) {
            const el = resolveRef(opts.ref)
            if (isRendered(el)) result = 'element ' + describeElement(el) + ' is visible'
          } else if (opts.selector) {
            const el = document.querySelector(opts.selector)
            if (el && isRendered(el)) result = 'selector "' + opts.selector + '" matched ' + describeElement(el)
          } else if (needle) {
            const body = (document.body && document.body.innerText ? document.body.innerText : '').toLowerCase()
            if (body.includes(needle)) result = 'page now contains "' + opts.text + '"'
          } else {
            reject(new Error('provide one of: selector, text, ref'))
            return
          }
        } catch (error) {
          reject(error)
          return
        }
        if (result) {
          resolve(result)
          return
        }
        if (Date.now() - start >= timeout) {
          reject(new Error('timed out after ' + timeout + 'ms waiting for ' + JSON.stringify({ selector: opts.selector, text: opts.text, ref: opts.ref })))
          return
        }
        setTimeout(attempt, 250)
      }
      attempt()
    })

  /* ------------------------------------------------------------ snapshot */
  const SKIP_TAGS = new Set(['SCRIPT', 'STYLE', 'NOSCRIPT', 'TEMPLATE', 'HEAD', 'META', 'LINK', 'BASE', 'TITLE', 'BR', 'WBR'])
  const STRUCTURAL_TAGS = new Set(['MAIN', 'NAV', 'HEADER', 'FOOTER', 'ASIDE', 'FORM', 'DIALOG', 'SECTION', 'ARTICLE', 'UL', 'OL', 'TABLE', 'DETAILS', 'IMG', 'IFRAME', 'VIDEO', 'AUDIO', 'FIGURE', 'TR'])
  const LANDMARK_TAGS = new Set(['MAIN', 'NAV', 'HEADER', 'FOOTER', 'ASIDE', 'DIALOG'])

  const renderElement = (el: Element): { text: string; isRef: boolean; kind: string } | null => {
    const s = tag(el)
    if (s === 'svg') return { text: 'svg', isRef: false, kind: 'structure' }
    const role = implicitRole(el)
    const name = accessibleName(el)
    const interactive = isInteractive(el)
    if (s === 'input') {
      const input = el as HTMLInputElement
      const type = input.type
      const bits = [(role || 'input') + (name ? ' "' + name + '"' : ''), '[ref=' + getRef(el) + ']']
      if (type !== 'text' && type !== 'checkbox' && type !== 'radio' && type !== 'button' && type !== 'submit') bits.push('type=' + type)
      const secret = isSensitiveField(input)
      if (!secret && /^(text|search|email|url|tel|number)$/.test(type) && input.value) bits.push('value="' + clean(input.value, 60) + '"')
      if (type === 'checkbox' || type === 'radio') bits.push('checked=' + input.checked)
      if (input.disabled) bits.push('[disabled]')
      if (input.readOnly) bits.push('[readonly]')
      return { text: bits.join(' '), isRef: true, kind: 'interactive' }
    }
    if (s === 'select') {
      const select = el as HTMLSelectElement
      const bits = ['combobox' + (name ? ' "' + name + '"' : ''), '[ref=' + getRef(el) + ']']
      const selected = select.selectedOptions[0]
      if (selected) bits.push('value="' + clean(selected.textContent || selected.value, 40) + '"')
      if (select.disabled) bits.push('[disabled]')
      return { text: bits.join(' '), isRef: true, kind: 'interactive' }
    }
    if (s === 'textarea') {
      const ta = el as HTMLTextAreaElement
      const bits = ['textbox' + (name ? ' "' + name + '"' : ''), '[ref=' + getRef(el) + ']']
      if (ta.value && !isSensitiveField(ta)) bits.push('value="' + clean(ta.value, 60) + '"')
      if (ta.disabled) bits.push('[disabled]')
      return { text: bits.join(' '), isRef: true, kind: 'interactive' }
    }
    if (s === 'a' && el.hasAttribute('href')) {
      const href = el.getAttribute('href') || ''
      return { text: 'link' + (name ? ' "' + name + '"' : '') + ' [ref=' + getRef(el) + ']' + (href ? ' href="' + (href.length > 80 ? href.slice(0, 79) + '…' : href) + '"' : ''), isRef: true, kind: 'interactive' }
    }
    if (interactive) {
      const bits = [(role || s) + (name ? ' "' + name + '"' : ''), '[ref=' + getRef(el) + ']']
      if ((el as HTMLElement).isContentEditable) bits.push('[editable]')
      return { text: bits.join(' '), isRef: true, kind: 'interactive' }
    }
    if (role === 'heading') return { text: 'heading "' + name + '" [level=' + s.charAt(1) + ']', isRef: false, kind: 'heading' }
    if (s === 'img') {
      const alt = el.getAttribute('alt')
      return alt ? { text: 'img "' + clean(alt, 120) + '"', isRef: false, kind: 'img' } : null
    }
    if (s === 'iframe') {
      const src = el.getAttribute('src') || ''
      const shown = src.length > 80 ? src.slice(0, 79) + '…' : src
      const frameDoc = sameOriginFrameDocument(el)
      return { text: 'iframe' + (name ? ' "' + name + '"' : '') + (shown ? ' src="' + shown + '"' : '') + (frameDoc ? ' (same-origin)' : ''), isRef: false, kind: 'iframe' }
    }
    if (STRUCTURAL_TAGS.has(el.tagName)) {
      const kind = LANDMARK_TAGS.has(el.tagName) || (el.tagName === 'FORM' && name) ? 'landmark' : 'structure'
      return { text: (role || s) + (name ? ' "' + name + '"' : ''), isRef: false, kind }
    }
    return null
  }

  const directText = (el: Element): string => {
    let out = ''
    const nodes = el.childNodes
    for (let i = 0; i < nodes.length; i++) {
      const node = nodes[i]
      if (node && node.nodeType === 3) out += node.textContent || ''
    }
    return clean(out)
  }

  const buildSnapshot = (mode: string): { text: string; truncated: boolean; lineCount: number; refCount: number } => {
    const rolesMode = mode === 'roles'
    const maxLines = 2500
    const lines: string[] = []
    let truncated = false
    let refCount = 0
    const push = (indent: string, line: any): void => {
      if (lines.length >= maxLines) {
        truncated = true
        return
      }
      if (rolesMode) {
        if (line.kind === 'structure') return
        if (line.kind === 'text') lines.push('- text: ' + line.text)
        else lines.push('- ' + line.text)
      } else {
        lines.push(indent + '- ' + line.text)
      }
      if (line.isRef) refCount++
    }
    const emit = (el: Element, depth: number): void => {
      if (truncated || depth > 60 || SKIP_TAGS.has(el.tagName)) return
      if (lines.length >= maxLines) {
        truncated = true
        return
      }
      if (!isRendered(el)) return
      let printed: any = null
      try {
        printed = renderElement(el)
      } catch {
        printed = null
      }
      const indent = '  '.repeat(Math.min(depth, 40))
      if (printed) push(indent, printed)
      if (isInteractive(el) || implicitRole(el) === 'heading') return
      if (printed && printed.text === 'svg') return
      const childDepth = printed ? depth + 1 : depth
      if (!printed) {
        const text = directText(el)
        if (text && text.length > 1) push(indent, { text: '"' + text + '"', isRef: false, kind: 'text' })
      }
      if (truncated) return
      let childCount = 0
      const children = Array.from(el.children)
      for (const child of children) {
        if (childCount > 500) {
          if (lines.length < maxLines) lines.push('  '.repeat(Math.min(childDepth, 40)) + '- … (' + (children.length - childCount) + ' more children)')
          else truncated = true
          break
        }
        emit(child, childDepth)
        if (truncated) return
        childCount++
      }
      if (el.tagName === 'IFRAME') {
        const frameDoc = sameOriginFrameDocument(el)
        if (frameDoc && frameDoc.body) {
          const bodyIndent = '  '.repeat(Math.min(childDepth, 40))
          const bodyText = directText(frameDoc.body)
          if (bodyText && bodyText.length > 1) push(bodyIndent, { text: '"' + bodyText + '"', isRef: false, kind: 'text' })
          for (const child of Array.from(frameDoc.body.children)) {
            emit(child, childDepth)
            if (truncated) return
          }
        }
      }
      const shadow = el.shadowRoot
      if (shadow && shadow.children.length > 0) {
        push('  '.repeat(Math.min(childDepth, 40)), { text: 'shadow-root (open)', isRef: false, kind: 'shadow' })
        for (const child of Array.from(shadow.children)) {
          emit(child, childDepth + 1)
          if (truncated) return
        }
      }
    }
    const root = document.body || document.documentElement
    if (root) emit(root, 0)
    return { text: lines.join('\n'), truncated, lineCount: lines.length, refCount }
  }

  /* ---------------------------------------------------------------- find */
  const findElements = (opts: any): string => {
    const query = typeof opts.query === 'string' ? opts.query.trim() : ''
    const roleFilter = typeof opts.role === 'string' ? opts.role.trim().toLowerCase() : ''
    if (!query && !roleFilter) throw new Error('provide query, role, or both')
    const limit = Math.min(Math.max(Math.round(typeof opts.limit === 'number' ? opts.limit : 20), 1), 50)
    const needle = query.toLowerCase()
    const ROLE_ALIASES: Record<string, string[]> = {
      text: ['text'], link: ['link', 'a'], button: ['button'], heading: ['heading', 'h1', 'h2', 'h3', 'h4', 'h5', 'h6'],
      textbox: ['textbox', 'searchbox', 'textarea'], input: ['textbox', 'searchbox', 'spinbutton', 'checkbox', 'radio', 'button', 'slider', 'textarea', 'input'],
      image: ['img', 'image'], img: ['img', 'image'],
    }
    const candidates: any[] = []
    const seenText = new Set<string>()
    let order = 0
    for (const el of allElements()) {
      order++
      if (SKIP_TAGS.has(el.tagName) || !isRendered(el)) continue
      const interactive = isInteractive(el)
      const ariaRole = implicitRole(el)
      const s = tag(el)
      const kind = interactive ? 'interactive' : ariaRole === 'heading' ? 'heading' : s === 'img' ? 'img' : s === 'iframe' ? 'iframe' : 'text'
      const ownText = directText(el)
      if (kind === 'text' && ownText.length < 2) continue
      const name = accessibleName(el) || (kind === 'text' ? ownText : '')
      if (!name && !ownText) continue
      const role = ariaRole || (kind === 'text' ? 'text' : s)
      if (roleFilter) {
        const accepted = ROLE_ALIASES[roleFilter] || [roleFilter]
        const ok = accepted.includes(role.toLowerCase()) || accepted.includes(kind) || accepted.includes(s) || (roleFilter === 'text' && kind === 'text')
        if (!ok) continue
      }
      let score = 2
      if (needle) {
        const nameL = name.toLowerCase()
        const textL = ownText.toLowerCase()
        if (nameL === needle || textL === needle) score = 0
        else if (nameL.startsWith(needle) || textL.startsWith(needle)) score = 1
        else if (nameL.includes(needle)) score = 2
        else if (textL.includes(needle)) score = 3
        else continue
      }
      if (kind === 'text') {
        const key = ownText.toLowerCase()
        if (seenText.has(key)) continue
        seenText.add(key)
      }
      candidates.push({ el, order, score, kind, role, name, ownText })
    }
    if (candidates.length === 0) {
      return 'no elements matched ' + [query ? 'text ' + JSON.stringify(query) : '', roleFilter ? 'role ' + JSON.stringify(roleFilter) : ''].filter(Boolean).join(' with ') + '. Take a browser_snapshot to see the page, or try a shorter query.'
    }
    candidates.sort((a, b) => a.score - b.score || a.order - b.order)
    const shown = candidates.slice(0, limit)
    let refsCount = 0
    const lines = shown.map((item) => {
      const s = tag(item.el)
      if (item.kind === 'interactive') {
        refsCount++
        const bits = ['- [ref=' + getRef(item.el) + '] ' + item.role + ' ' + JSON.stringify(item.name || item.ownText) + ' <' + s + '>']
        if (item.el.hasAttribute('href')) bits.push('href=' + JSON.stringify(item.el.getAttribute('href')))
        if (isInput(item.el)) {
          const input = item.el as HTMLInputElement
          if (input.type === 'checkbox' || input.type === 'radio') bits.push('checked=' + input.checked)
          else if (input.value && !isSensitiveField(input) && input.type !== 'password' && input.type !== 'file' && input.type !== 'hidden') bits.push('value=' + JSON.stringify(clean(input.value, 60)))
        }
        if (item.el.disabled) bits.push('[disabled]')
        return bits.join(' ')
      }
      if (item.kind === 'heading') return '- heading ' + JSON.stringify(item.name) + ' <' + s + '>'
      if (item.kind === 'img') return '- img ' + JSON.stringify(item.name) + ' <img>'
      if (item.kind === 'iframe') return '- iframe ' + JSON.stringify(item.name) + ' <iframe>'
      return '- text <' + s + '> ' + JSON.stringify(clean(item.ownText, 160))
    })
    const header = candidates.length > shown.length ? 'found ' + candidates.length + ' matches — showing the best ' + shown.length + ':' : 'found ' + shown.length + ' match' + (shown.length === 1 ? '' : 'es') + ':'
    const footer = refsCount > 0 ? '\n[refs work with browser_click, browser_type, browser_select, browser_hover. Use browser_snapshot for surrounding page structure.]' : '\n[matched text or non-interactive elements have no refs; use browser_snapshot for structure.]'
    return header + '\n' + lines.join('\n') + footer
  }

  /* ------------------------------------------------------------- annotate */
  let overlayEl: HTMLElement | null = null
  const clearAnnotation = (): string => {
    if (overlayEl) {
      overlayEl.remove()
      overlayEl = null
    }
    const leftovers = document.querySelectorAll('[data-ocb-annotate]')
    for (let i = 0; i < leftovers.length; i++) leftovers[i]!.remove()
    return 'cleared annotation overlay'
  }
  const collectInteractive = (): Array<{ el: Element; ref: string }> => {
    const out: Array<{ el: Element; ref: string }> = []
    const visit = (el: Element, depth: number): void => {
      if (depth > 60 || SKIP_TAGS.has(el.tagName) || !isRendered(el)) return
      let printed: any = null
      try {
        printed = renderElement(el)
      } catch {
        printed = null
      }
      if (printed && printed.kind === 'interactive') {
        out.push({ el, ref: getRef(el) })
        return
      }
      if (isInteractive(el) || implicitRole(el) === 'heading' || (printed && printed.text === 'svg')) return
      for (const child of Array.from(el.children)) visit(child, depth + 1)
      if (el.tagName === 'IFRAME') {
        const frameDoc = sameOriginFrameDocument(el)
        if (frameDoc && frameDoc.body) for (const child of Array.from(frameDoc.body.children)) visit(child, depth + 1)
      }
      const shadow = el.shadowRoot
      if (shadow) for (const child of Array.from(shadow.children)) visit(child, depth + 1)
    }
    const root = document.body || document.documentElement
    if (root) visit(root, 0)
    return out
  }
  const rectInTop = (el: Element): { x: number; y: number; width: number; height: number } => {
    const rect = el.getBoundingClientRect()
    let x = rect.left
    let y = rect.top
    try {
      let view: any = viewOf(el)
      let guard = 0
      while (view && view !== window && guard++ < 5) {
        const frameEl = view.frameElement
        if (!frameEl) break
        const fr = frameEl.getBoundingClientRect()
        x += fr.left
        y += fr.top
        view = viewOf(frameEl)
      }
    } catch {}
    return { x, y, width: rect.width, height: rect.height }
  }
  const annotate = async (): Promise<{ count: number; labels: string[] }> => {
    clearAnnotation()
    const targets = collectInteractive()
    const overlay = document.createElement('div')
    overlay.setAttribute('data-ocb-annotate', '1')
    overlay.style.cssText = ['position:absolute', 'left:0', 'top:0', 'width:' + Math.max(document.documentElement.scrollWidth, window.innerWidth) + 'px', 'height:' + Math.max(document.documentElement.scrollHeight, window.innerHeight) + 'px', 'pointer-events:none', 'z-index:2147483646', 'overflow:hidden'].join(';')
    let count = 0
    const labels: string[] = []
    for (const item of targets) {
      if (count >= 150) break
      let box: any
      try {
        box = rectInTop(item.el)
      } catch {
        continue
      }
      if (box.width < 4 || box.height < 4) continue
      count++
      const left = Math.round(box.x + window.scrollX)
      const top = Math.round(box.y + window.scrollY)
      const outline = document.createElement('div')
      outline.style.cssText = ['position:absolute', 'left:' + (left - 1) + 'px', 'top:' + (top - 1) + 'px', 'width:' + (Math.round(box.width) + 2) + 'px', 'height:' + (Math.round(box.height) + 2) + 'px', 'border:2px solid #f97316', 'border-radius:3px', 'box-sizing:border-box'].join(';')
      const label = document.createElement('span')
      label.textContent = item.ref
      label.style.cssText = ['position:absolute', 'left:' + (left - 1) + 'px', 'top:' + (top < 16 ? top + 1 : top - 15) + 'px', 'background:#111827', 'color:#ffffff', 'font:700 10px/12px ui-monospace,SFMono-Regular,Menlo,Consolas,monospace', 'padding:1px 4px', 'border-radius:3px', 'white-space:nowrap'].join(';')
      overlay.appendChild(outline)
      overlay.appendChild(label)
      const name = (item.el.getAttribute('aria-label') || '').trim() || (item.el.textContent || '').replace(/\s+/g, ' ').trim() || ''
      labels.push(item.ref + ': ' + tag(item.el) + (name ? ' ' + JSON.stringify(name.slice(0, 40)) : ''))
    }
    document.documentElement.appendChild(overlay)
    overlayEl = overlay
    await new Promise<void>((resolve) => {
      try {
        requestAnimationFrame(() => requestAnimationFrame(() => resolve()))
      } catch {
        setTimeout(resolve, 50)
      }
    })
    return { count, labels }
  }

  /* --------------------------------------------------------------- storage */
  const storageList = (opts: any): string => {
    const kind = opts.storage === 'session' ? 'sessionStorage' : 'localStorage'
    const store = opts.storage === 'session' ? window.sessionStorage : window.localStorage
    const include = opts.include_values === true
    const prefix = typeof opts.prefix === 'string' ? opts.prefix : ''
    const limit = Math.min(Math.max(Math.round(typeof opts.limit === 'number' ? opts.limit : 100), 1), 500)
    const rows: string[] = []
    let total = 0
    for (let i = 0; i < store.length; i++) {
      const key = store.key(i)
      if (key == null) continue
      if (prefix && !key.startsWith(prefix)) continue
      total++
      if (rows.length >= limit) continue
      const value = store.getItem(key) || ''
      rows.push(include ? '- ' + key + ' = ' + JSON.stringify(value.slice(0, 200)) + (value.length > 200 ? '… (' + value.length + ' chars)' : '') : '- ' + key + ' [value hidden, ' + value.length + ' chars]')
    }
    if (total === 0) return kind + ' is empty' + (prefix ? ' for keys starting with ' + JSON.stringify(prefix) : '') + '.'
    return [kind + ' — ' + total + ' item' + (total === 1 ? '' : 's') + (include ? '' : ' (values hidden — pass include_values=true to reveal)') + (total > rows.length ? ' (showing ' + rows.length + ')' : '') + ':', ...rows].join('\n')
  }
  const storageClear = (opts: any): string => {
    const kind = opts.storage === 'session' ? 'sessionStorage' : 'localStorage'
    const store = opts.storage === 'session' ? window.sessionStorage : window.localStorage
    const prefix = typeof opts.prefix === 'string' ? opts.prefix : ''
    const keys: string[] = []
    for (let i = 0; i < store.length; i++) {
      const key = store.key(i)
      if (key != null && (!prefix || key.startsWith(prefix))) keys.push(key)
    }
    for (const key of keys) store.removeItem(key)
    return keys.length === 0 ? 'no ' + kind + ' keys matched' + (prefix ? ' prefix ' + JSON.stringify(prefix) : '') : 'cleared ' + keys.length + ' ' + kind + ' key' + (keys.length === 1 ? '' : 's')
  }

  /* --------------------------------------------------------------- dialogs */
  const DIALOG_POLICY_ATTR = 'data-ocb-dialog'
  const DIALOG_TEXT_ATTR = 'data-ocb-dialog-text'
  const dialogPolicy = (): { accept: boolean; text: string | null } => {
    try {
      const root = document.documentElement
      if (!root) return { accept: false, text: null }
      return { accept: root.getAttribute(DIALOG_POLICY_ATTR) === 'accept', text: root.getAttribute(DIALOG_TEXT_ATTR) }
    } catch {
      return { accept: false, text: null }
    }
  }
  const recordDialog = (entry: any): void => {
    dialogLog.push({ ts: Date.now(), url: location.href, via: 'page', ...entry })
    if (dialogLog.length > 50) dialogLog.splice(0, dialogLog.length - 50)
  }
  try {
    w.alert = function (message?: unknown): void {
      recordDialog({ type: 'alert', message: String(message ?? '').slice(0, 500), accepted: true })
    }
    w.confirm = function (message?: unknown): boolean {
      const policy = dialogPolicy()
      recordDialog({ type: 'confirm', message: String(message ?? '').slice(0, 500), accepted: policy.accept })
      return policy.accept
    }
    w.prompt = function (message?: unknown, defaultValue?: string): string | null {
      const policy = dialogPolicy()
      const typed = policy.accept ? (policy.text != null && policy.text !== '' ? policy.text : defaultValue != null ? String(defaultValue) : '') : ''
      recordDialog({ type: 'prompt', message: String(message ?? '').slice(0, 500), accepted: policy.accept, ...(policy.accept ? { promptText: typed } : {}) })
      return policy.accept ? typed : null
    }
  } catch {}

  const methods: Record<string, (args: any) => any> = {
    page_info: () => ({ url: location.href, title: document.title, readyState: document.readyState }),
    snapshot: (a) => ({ ...buildSnapshot(a && a.mode === 'roles' ? 'roles' : 'full'), title: document.title, url: location.href }),
    find: (a) => findElements(a || {}),
    center: (a) => centerOf(resolveTarget(a || {})),
    focus: (a) => {
      const el = resolveTarget(a || {})
      try {
        el.scrollIntoView({ block: 'center', inline: 'center', behavior: 'instant' as any })
      } catch {
        el.scrollIntoView()
      }
      if (!isHtml(el)) throw new Error('cannot focus ' + describeElement(el))
      ;(el as HTMLElement).focus({ preventScroll: true })
      if (el.ownerDocument.activeElement !== el && !(el as HTMLElement).isContentEditable) {
        throw new Error('cannot focus ' + describeElement(el) + '; click it first or use x,y coordinates')
      }
      return describeElement(el) + ' [ref=' + getRef(el) + ']'
    },
    hold_file_input: (a) => {
      const el = resolveTarget(a || {})
      let input: any = null
      if (isInput(el) && (el as HTMLInputElement).type === 'file') input = el
      else if (el.tagName === 'LABEL' && (el as any).control && isInput((el as any).control) && ((el as any).control as HTMLInputElement).type === 'file') input = (el as any).control
      if (!input) {
        const inner = el.querySelector('input[type=file]')
        if (inner) input = inner
      }
      if (!input && el.parentElement) {
        const near = el.parentElement.querySelector('input[type=file]')
        if (near) input = near
      }
      if (!input) {
        const all = document.querySelectorAll('input[type=file]')
        if (all.length === 1) input = all[0]
      }
      if (!input) throw new Error('target is not a file input (<input type=file>)')
      w.__ocbAgentHold = input
      return input.accept || 'file'
    },
    click: (a) => clickElement(resolveTarget(a || {}), !!(a && a.read_only)),
    hover: (a) => hoverElement(resolveTarget(a || {})),
    type: (a) => {
      if (a && a.submit && a.read_only) throw new Error('Read-only workflow: submitting a form is blocked. Report what you would do instead, or ask the user to enable "Allow submissions and messages".')
      const params = a || {}
      const target = resolveTarget({ ref: params.ref, selector: params.selector, text: params.target_text })
      return typeInto(target, String(params.text ?? ''), params.clear !== false, params.submit === true)
    },
    press: (a) => {
      const params = a || {}
      const target = params.ref || params.selector || params.text ? resolveTarget(params) : null
      return pressKey(target, String(params.key ?? 'Enter'))
    },
    scroll: (a) => scrollPage(a || {}),
    select: (a) => selectOption(resolveTarget(a || {}), a && a.value, a && a.label),
    wait_for: (a) => waitFor(a || {}),
    storage_list: (a) => storageList(a || {}),
    storage_clear: (a) => storageClear(a || {}),
    annotate: () => annotate(),
    clear_annotation: () => clearAnnotation(),
    dialog_policy: (a) => {
      const root = document.documentElement
      const params = a || {}
      if (root) {
        root.setAttribute(DIALOG_POLICY_ATTR, params.dialog_policy === 'accept' ? 'accept' : 'dismiss')
        if (params.dialog_text != null) root.setAttribute(DIALOG_TEXT_ATTR, String(params.dialog_text).slice(0, 1000))
        else root.removeAttribute(DIALOG_TEXT_ATTR)
      }
      return 'dialog policy set'
    },
    dialog_end: () => {
      const root = document.documentElement
      if (root) {
        root.removeAttribute(DIALOG_POLICY_ATTR)
        root.removeAttribute(DIALOG_TEXT_ATTR)
      }
      return 'dialog policy cleared'
    },
  }

  w.__ocbAgent = {
    async call(method: string, args: any): Promise<any> {
      try {
        const fn = methods[method]
        if (!fn) throw new Error('unknown page agent method: ' + method)
        const value = await fn(args || {})
        return { ok: true, value, dialogs: dialogLog.splice(0) }
      } catch (error: any) {
        return { ok: false, error: error && error.message ? error.message : String(error), dialogs: dialogLog.splice(0) }
      }
    },
  }
}
