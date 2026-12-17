// @vitest-environment happy-dom
import { afterEach, beforeAll, describe, expect, it } from 'vitest'
import { buildSnapshot, collectInteractiveRefs } from '../../lib/page/snapshot'
import { findElements } from '../../lib/page/find'
import { clickElement, pressKey, typeIntoElement, selectOption } from '../../lib/page/actions'
import { queryBySelector, resolveTarget } from '../../lib/page/dom'

beforeAll(() => {
  // happy-dom does not lay elements out; treat every attached element as rendered.
  const proto = (globalThis as any).Element?.prototype
  if (proto && (!proto.getClientRects || proto.getClientRects.call(document.createElement('div')).length === 0)) {
    proto.getClientRects = function () {
      return [this.getBoundingClientRect()]
    }
    proto.getBoundingClientRect = function () {
      return { x: 0, y: 0, left: 0, top: 0, right: 100, bottom: 30, width: 100, height: 30, toJSON() {} }
    }
  }
})

afterEach(() => {
  document.body.innerHTML = ''
})

function basicPage(): void {
  document.title = 'Unit Page'
  document.body.innerHTML = `
    <main>
      <h1>Unit Heading</h1>
      <p>Some status text here.</p>
      <form>
        <label for="email">Email</label>
        <input id="email" type="email" value="first@example.test" />
        <label for="pw">Password</label>
        <input id="pw" type="password" value="super-secret" />
        <input id="agree" type="checkbox" aria-label="Agree" checked />
        <select id="color" aria-label="Color"><option value="r">Red</option><option value="b" selected>Blue</option></select>
        <button id="save" type="button">Save</button>
      </form>
      <a href="/docs">Docs</a>
    </main>`
}

describe('buildSnapshot', () => {
  it('renders elements, refs and hides sensitive values', () => {
    basicPage()
    const full = buildSnapshot()
    expect(full.text).toContain('main')
    expect(full.text).toContain('heading "Unit Heading" [level=1]')
    expect(full.text).toContain('textbox "Email" [ref=e1] type=email value="first@example.test"')
    expect(full.text).toContain('textbox "Password" [ref=e2] type=password')
    expect(full.text).not.toContain('super-secret')
    expect(full.text).toContain('checkbox "Agree" [ref=e3] checked=true')
    expect(full.text).toContain('combobox "Color" [ref=e4] value="Blue"')
    expect(full.text).toContain('button "Save" [ref=e5]')
    expect(full.text).toContain('link "Docs" [ref=e6] href="/docs"')
    expect(full.text).toContain('"Some status text here."')
    expect(full.refCount).toBe(6)
    expect(full.mode).toBe('full')
  })

  it('roles mode is flat, skips structural noise and keeps landmarks/text', () => {
    basicPage()
    const roles = buildSnapshot({ mode: 'roles' })
    expect(roles.mode).toBe('roles')
    const lines = roles.text.split('\n')
    expect(lines.every((line) => line.startsWith('- '))).toBe(true)
    expect(roles.text).toContain('- main')
    expect(roles.text).toContain('- heading "Unit Heading" [level=1]')
    expect(roles.text).toContain('- button "Save" [ref=')
    expect(roles.text).toContain('- text: "Some status text here."')
    expect(roles.text).not.toContain('- form')
    const full = buildSnapshot()
    expect(roles.text.split('\n').length).toBeLessThan(full.text.split('\n').length)
  })

  it('includes open shadow roots and assigns refs there', () => {
    document.body.innerHTML = '<div id="host"></div>'
    const host = document.getElementById('host')!
    const shadow = host.attachShadow({ mode: 'open' })
    shadow.innerHTML = '<button id="shadow-btn">Shadow Action</button><input aria-label="Shadow Input" value="v" />'
    const snap = buildSnapshot()
    expect(snap.text).toContain('shadow-root (open)')
    expect(snap.text).toMatch(/button "Shadow Action" \[ref=(e\d+)\]/)
    expect(snap.text).toContain('textbox "Shadow Input"')
    const btn = shadow.querySelector('button')!
    expect(() => clickElement(btn)).not.toThrow()
    expect(clickElement(btn)).toContain('clicked button "Shadow Action"')
    expect(typeIntoElement(shadow.querySelector('input')!, 'new')).toContain('typed "new"')
    expect((shadow.querySelector('input') as HTMLInputElement).value).toBe('new')
    const roles = buildSnapshot({ mode: 'roles' })
    expect(roles.text).toContain('- shadow-root (open)')
    expect(roles.text).toContain('- button "Shadow Action" [ref=')
  })

  it('collectInteractiveRefs matches snapshot refs in order', () => {
    basicPage()
    const snap = buildSnapshot()
    const refsFromSnapshot = [...snap.text.matchAll(/\[ref=(e\d+)\]/g)].map((match) => match[1])
    const collected = collectInteractiveRefs().map((entry) => entry.ref)
    expect(collected).toEqual(refsFromSnapshot)
  })
})

describe('findElements', () => {
  it('finds elements by text and role with refs', () => {
    basicPage()
    const byText = findElements({ query: 'save' })
    expect(byText).toContain('found 1 match')
    expect(byText).toMatch(/\[ref=e\d+\] button "Save"/)
    const byRole = findElements({ role: 'textbox' })
    expect(byRole).toContain('textbox "Email"')
    expect(byRole).toContain('textbox "Password"')
    expect(byRole).not.toContain('super-secret')
    expect(byRole).not.toContain('Agree')
    const textOnly = findElements({ query: 'status text' })
    expect(textOnly).toContain('text <p>')
    expect(textOnly).toContain('[matched text or non-interactive elements have no refs')
    expect(findElements({ query: 'zzz-nothing' })).toContain('no elements matched')
    expect(() => findElements({})).toThrow(/query, role, or both/)
    expect(findElements({ query: '1', limit: 1 }).split('\n').length).toBeLessThan(8)
  })

  it('searches shadow roots', () => {
    document.body.innerHTML = '<div id="host"></div>'
    const shadow = document.getElementById('host')!.attachShadow({ mode: 'open' })
    shadow.innerHTML = '<button>Hidden Depth</button>'
    const result = findElements({ query: 'hidden depth' })
    expect(result).toMatch(/\[ref=e\d+\] button "Hidden Depth"/)
  })
})

describe('actions', () => {
  it('types with native setter, selects options, presses keys and resolves selectors', () => {
    basicPage()
    const email = resolveTarget({ selector: '#email' })
    expect(typeIntoElement(email, 'typed@example.test')).toContain('typed "typed@example.test"')
    expect((email as HTMLInputElement).value).toBe('typed@example.test')
    typeIntoElement(email, 'more', { clear: false })
    expect((email as HTMLInputElement).value).toBe('typed@example.testmore')

    const color = resolveTarget({ selector: '#color' })
    expect(selectOption(color, { label: 'Red' })).toContain('selected "Red"')
    expect((color as HTMLSelectElement).value).toBe('r')
    expect(() => selectOption(color, { value: 'nope' })).toThrow(/option not found/)
    expect(selectOption(color, { value: 'b' })).toContain('selected "Blue"')

    const input = document.createElement('input')
    document.body.appendChild(input)
    input.focus()
    expect(pressKey(input, 'a')).toContain('inserted text')
    expect(input.value).toBe('a')
    expect(pressKey(input, 'Backspace')).toContain('deleted text')
    expect(input.value).toBe('')

    expect(() => resolveTarget({ ref: 'e9999' })).toThrow(/stale or unknown/)
    expect(() => resolveTarget({ selector: '#missing' })).toThrow(/matched no element/)
    expect(queryBySelector('#save')?.textContent).toBe('Save')
  })

  it('supports key combos without inserting text', () => {
    const input = document.createElement('input')
    const seen: string[] = []
    input.addEventListener('keydown', (event: any) => seen.push(`${event.key}:${event.ctrlKey}:${event.shiftKey}`))
    document.body.appendChild(input)
    const message = pressKey(input, 'Control+Shift+k')
    expect(message).toBe('pressed "Control+Shift+K" on <input>')
    expect(seen).toEqual(['K:true:true'])
    expect(input.value).toBe('')
  })
})
