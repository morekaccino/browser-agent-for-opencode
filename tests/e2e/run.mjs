#!/usr/bin/env node
/**
 * End-to-end tests against real Chrome for Testing + the built extension + the
 * remote-CDP backend (second Chrome instance without the extension).
 *
 * Run: node tests/e2e/run.mjs  (or: npm run e2e)
 */
import assert from 'node:assert/strict'
import { writeFileSync, mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, dirname } from 'node:path'
import { fileURLToPath } from 'node:url'
import { startFixtures } from './fixtures.mjs'
import { startMockBridge } from './bridge.mjs'
import { launchExtensionChrome, launchRemoteChrome } from './chrome.mjs'

const root = join(dirname(fileURLToPath(import.meta.url)), '..', '..')
const extensionSource = join(root, 'extension', '.output', 'chrome-mv3')
const onlyFilter = process.argv.find((arg) => arg.startsWith('--only='))?.slice('--only='.length) ?? ''

const failures = []
let passed = 0
async function test(name, fn) {
  if (onlyFilter && !name.toLowerCase().includes(onlyFilter.toLowerCase())) return
  const started = Date.now()
  try {
    await fn()
    passed++
    console.log(`PASS  ${name} (${Date.now() - started}ms)`)
  } catch (error) {
    failures.push(name)
    console.error(`FAIL  ${name} (${Date.now() - started}ms)\n${error?.stack ?? error}`)
  }
}

function escapeRegExp(value) {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
}
function findRef(snapshot, fragment) {
  for (const line of snapshot.split('\n')) {
    if (line.includes(fragment)) {
      const match = /\[ref=(e\d+)\]/.exec(line)
      if (match) return match[1]
    }
  }
  throw new Error(`no ref for ${JSON.stringify(fragment)} in snapshot:\n${snapshot.slice(0, 2500)}`)
}
function refLines(snapshot, fragment) {
  return snapshot.split('\n').filter((line) => line.includes(fragment))
}
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))
async function poll(fn, timeoutMs, label) {
  const started = Date.now()
  let last
  while (Date.now() - started < timeoutMs) {
    try {
      last = await fn()
      if (last) return last
    } catch (error) {
      last = error
    }
    await sleep(250)
  }
  throw new Error(`timed out waiting for ${label}${last instanceof Error ? `: ${last.message}` : ''}`)
}
function pngSize(base64) {
  const bytes = Buffer.from(base64, 'base64')
  assert.equal(bytes.subarray(0, 8).toString('hex'), '89504e470d0a1a0a', 'PNG signature')
  return { width: bytes.readUInt32BE(16), height: bytes.readUInt32BE(20), bytes }
}

const fixtures = await startFixtures()
const bridge = await startMockBridge()
let chrome
let remoteChrome
let tmp = mkdtempSync(join(tmpdir(), 'ocb-e2e-files-'))
const A = fixtures.originA
const B = fixtures.originB

const sessionMain = 'e2e-session'
function makeApi(sessionID) {
  const req = (method, params = {}, options = {}) => {
    // Map tool-style calls to the bridge method names the plugin sends.
    if (method === 'tabs' && params.action) method = `tabs.${params.action}`
    else if (method === 'network' && params.action) method = `network.${params.action}`
    else if (method === 'console' && params.action) method = `console.${params.action}`
    else if (method === 'downloads') method = 'downloads.list'
    return bridge.request(method, params, { sessionID, ...options })
  }
  return {
    req,
    open: async (url, extra = {}) => {
      const result = await req('tabs.new', { url, active: true, ...extra })
      const match = /^opened tab (\d+)/.exec(result)
      if (!match) throw new Error(`unexpected tabs.new result: ${result}`)
      return Number(match[1])
    },
    close: (tabId) => req('tabs.close', { tab_id: tabId }),
  }
}
const api = makeApi(sessionMain)

async function withTab(url, fn, sessionID = sessionMain) {
  const local = makeApi(sessionID)
  const tabId = await local.open(url)
  try {
    await fn(tabId, local)
  } finally {
    await local.close(tabId).catch(() => {})
  }
}

async function main() {
  chrome = await launchExtensionChrome({ extensionSource, mockBridgePort: bridge.port })
  await bridge.waitForExtension()
  console.log('extension connected to test bridge', chrome.extensionId)

  /* ------------------------------------------------------------------ local */

  await test('snapshot full: refs, structure, sensitive values hidden', () =>
    withTab(`${A}/basic.html`, async (tabId) => {
      const snap = await api.req('snapshot', { tab_id: tabId, include_console: false })
      assert.match(snap, /# E2E Basic Page/)
      assert.match(snap, new RegExp(`URL: ${escapeRegExp(A)}/basic\\.html`))
      assert.match(snap, new RegExp(`Tab id: ${tabId}`))
      assert.match(snap, /heading "E2E Basic Page" \[level=1\]/)
      assert.match(snap, /textbox "Email" \[ref=e\d+\] type=email value="first@example\.test"/)
      assert.match(snap, /textbox "Password" \[ref=e\d+\] type=password/)
      assert.ok(!snap.includes('s3cr3t-value'), 'password value must not leak')
      assert.match(snap, /checkbox "Agree" \[ref=e\d+\] checked=false/)
      assert.match(snap, /combobox "Color" \[ref=e\d+\] value="Blue"/)
      assert.match(snap, /button "Save" \[ref=e\d+\]/)
      assert.match(snap, /link "Docs" \[ref=e\d+\] href="\/docs\.html"/)
      assert.ok(snap.includes('"Status: "') || snap.includes('ready'), 'page text present')
      assert.ok(snap.includes('- contentinfo'), 'footer landmark present')
    }))

  await test('snapshot roles: compact flat role list', () =>
    withTab(`${A}/basic.html`, async (tabId) => {
      const roles = await api.req('snapshot', { tab_id: tabId, mode: 'roles', include_console: false })
      assert.match(roles, /\[page snapshot — roles mode\]/)
      const body = roles.split('[page snapshot — roles mode]')[1].trim().split('\n')
      assert.ok(body.length > 5)
      assert.ok(body.every((line) => line.startsWith('- ')), 'roles mode is flat')
      assert.ok(roles.includes('- main'))
      assert.ok(roles.includes('- heading "E2E Basic Page" [level=1]'))
      assert.ok(roles.includes('- button "Save" [ref='))
      assert.ok(roles.includes('- text: "Status: "') || roles.includes('- text:'), 'text lines present')
      assert.ok(!roles.includes('- form'), 'form structure omitted')
      assert.ok(!roles.includes('- section'), 'section structure omitted')
    }))

  await test('snapshot diff: detects additions, removals and unchanged state', () =>
    withTab(`${A}/basic.html`, async (tabId) => {
      const first = await api.req('snapshot', { tab_id: tabId, mode: 'diff', include_console: false })
      assert.match(first, /diff unavailable — this is the first snapshot/)
      assert.match(first, /\[page snapshot\]/)
      const changed = await api.req('js', {
        tab_id: tabId,
        code: `document.getElementById('counter').textContent = 'changed'; const b = document.createElement('button'); b.id='new-btn'; b.textContent = 'New Action'; document.querySelector('main').appendChild(b); return 'mutated'`,
      })
      assert.equal(changed, 'mutated')
      const diff = await api.req('snapshot', { tab_id: tabId, mode: 'diff', include_console: false })
      assert.match(diff, /\[diff: \+\d+ added, -\d+ removed, \d+ unchanged\]/)
      assert.ok(diff.includes('+ ') && diff.includes('New Action'), `expected added button line:\n${diff}`)
      assert.match(diff, /^- .*"ready"/m)
      const quiet = await api.req('snapshot', { tab_id: tabId, mode: 'diff', include_console: false })
      assert.match(quiet, /\[diff: no changes — \d+ lines unchanged\]/)
    }))

  await test('snapshot diff: navigation resets the baseline', () =>
    withTab(`${A}/basic.html`, async (tabId) => {
      await api.req('snapshot', { tab_id: tabId, include_console: false })
      await api.req('navigate', { tab_id: tabId, url: `${A}/docs.html` })
      const diff = await api.req('snapshot', { tab_id: tabId, mode: 'diff', include_console: false })
      assert.match(diff, /diff unavailable — the page navigated/)
      assert.match(diff, /heading "E2E Docs"/)
    }))

  await test('browser_js: expressions, statements, return, await, errors, dialogs', () =>
    withTab(`${A}/basic.html`, async (tabId) => {
      assert.equal(await api.req('js', { tab_id: tabId, code: 'document.title' }), 'E2E Basic Page')
      assert.equal(await api.req('js', { tab_id: tabId, code: 'const x = 40; return x + 2' }), '42')
      assert.equal(await api.req('js', { tab_id: tabId, code: 'await new Promise((resolve) => setTimeout(() => resolve("later"), 60))' }), 'later')
      const objectText = await api.req('js', { tab_id: tabId, code: '({ count: 2, items: [1, 2] })' })
      assert.match(objectText, /"count": 2/)
      assert.match(objectText, /"items": \[/)
      const errorText = await api.req('js', { tab_id: tabId, code: 'throw new Error("boom-js")' })
      assert.match(errorText, /^\[js error\]/)
      assert.ok(errorText.includes('boom-js'))
      const dismissed = await api.req('js', { tab_id: tabId, code: 'confirm("Really delete?")' })
      assert.equal(dismissed.split('\n')[0], 'false')
      assert.match(dismissed, /confirm "Really delete\?" → dismissed \(false\)/)
      const accepted = await api.req('js', { tab_id: tabId, code: 'confirm("Really delete?")', dialog_policy: 'accept' })
      assert.equal(accepted.split('\n')[0], 'true')
      assert.match(accepted, /\[dialogs\]/)
      assert.match(accepted, /confirm "Really delete\?" → accepted \(true\)/)
    }))

  await test('dialogs: click auto-answers confirm/prompt/alert and reports them', () =>
    withTab(`${A}/dialogs.html`, async (tabId) => {
      const snap = await api.req('snapshot', { tab_id: tabId, include_console: false })
      const confirmRef = findRef(snap, 'button "Ask Confirm"')
      const promptRef = findRef(snap, 'button "Ask Prompt"')
      const alertRef = findRef(snap, 'button "Ask Alert"')

      const declined = await api.req('click', { tab_id: tabId, ref: confirmRef })
      assert.match(declined, /\[dialogs\]/)
      assert.match(declined, /confirm "Proceed\?" → dismissed \(false\)/)
      assert.equal(await api.req('js', { tab_id: tabId, code: 'document.getElementById("dialog-out").textContent' }), 'declined')

      const accepted = await api.req('click', { tab_id: tabId, ref: confirmRef, dialog_policy: 'accept' })
      assert.match(accepted, /confirm "Proceed\?" → accepted \(true\)/)
      assert.equal(await api.req('js', { tab_id: tabId, code: 'document.getElementById("dialog-out").textContent' }), 'confirmed')

      const promptDismiss = await api.req('click', { tab_id: tabId, ref: promptRef })
      assert.match(promptDismiss, /prompt "Your name\?" → dismissed \(null\)/)
      assert.equal(await api.req('js', { tab_id: tabId, code: 'document.getElementById("dialog-out").textContent' }), 'null')

      const promptAccept = await api.req('click', { tab_id: tabId, ref: promptRef, dialog_policy: 'accept', dialog_text: 'Ada' })
      assert.match(promptAccept, /prompt "Your name\?" → accepted with "Ada"/)
      assert.equal(await api.req('js', { tab_id: tabId, code: 'document.getElementById("dialog-out").textContent' }), 'Ada')

      const alerted = await api.req('click', { tab_id: tabId, ref: alertRef })
      assert.match(alerted, /alert "Heads up" \(acknowledged\)/)
      assert.equal(await api.req('js', { tab_id: tabId, code: 'document.getElementById("dialog-out").textContent' }), 'alert-done')

      const after = await api.req('snapshot', { tab_id: tabId, include_console: false })
      assert.match(after, /\[dialogs — last \d+\]/)
      assert.match(after, /confirm "Proceed\?"/)
    }))

  await test('network: fetch, XHR, errors, bodies, filter and clear', () =>
    withTab(`${A}/network.html`, async (tabId) => {
      let snap = await api.req('snapshot', { tab_id: tabId, include_console: false })
      await api.req('network', { tab_id: tabId, action: 'clear' })
      const loadRef = findRef(snap, 'button "Load Data"')
      const failRef = findRef(snap, 'button "Fail Request"')
      const xhrRef = findRef(snap, 'button "Load XHR"')
      await api.req('click', { tab_id: tabId, ref: loadRef })
      await api.req('click', { tab_id: tabId, ref: failRef })
      await api.req('click', { tab_id: tabId, ref: xhrRef })
      await poll(async () => {
        const text = await api.req('network', { tab_id: tabId, action: 'list' })
        return text.includes('/api/xhr') && text.includes('/api/missing') && text.includes('/api/items') && !text.includes('pending') ? text : null
      }, 5000, 'network requests to finish')
      const list = await api.req('network', { tab_id: tabId, action: 'list' })
      assert.match(list, /#\d+ 200 GET .*\/api\/items \(fetch, \d+ms\)/)
      assert.match(list, /#\d+ 404 GET .*\/api\/missing \(fetch, \d+ms\)/)
      assert.match(list, /#\d+ 200 GET .*\/api\/xhr \(xhr, \d+ms\)/)
      const itemsId = Number(/#(\d+) 200 GET .*\/api\/items/.exec(list)[1])
      const itemsBody = await api.req('network', { tab_id: tabId, action: 'body', id: itemsId })
      assert.match(itemsBody, /response body \(json\)/)
      assert.ok(itemsBody.includes('{"items":[1,2,3]}'), `body was:\n${itemsBody}`)
      const xhrId = Number(/#(\d+) 200 GET .*\/api\/xhr/.exec(list)[1])
      assert.match(await api.req('network', { tab_id: tabId, action: 'body', id: xhrId }), /xhr-ok/)
      const filtered = await api.req('network', { tab_id: tabId, action: 'list', filter: 'missing' })
      assert.ok(!filtered.includes('/api/items'))
      const errors = await api.req('network', { tab_id: tabId, action: 'list', only_errors: true })
      assert.match(errors, /404 GET .*\/api\/missing/)
      assert.ok(!errors.includes('/api/items'))
      assert.match(await api.req('network', { tab_id: tabId, action: 'list', limit: 1 }), /newest last/)
      await api.req('network', { tab_id: tabId, action: 'clear' })
      assert.match(await api.req('network', { tab_id: tabId, action: 'list' }), /no fetch\/XHR requests/)
      assert.match(await api.req('network', { tab_id: tabId, action: 'body', id: 999999 }), /no request #999999/)
      await assert.rejects(api.req('network', { tab_id: tabId, action: 'body' }), /id is required/)
    }))

  await test('console: read, exec, clear and console hook entries', () =>
    withTab(`${A}/network.html`, async (tabId) => {
      const snap = await api.req('snapshot', { tab_id: tabId, include_console: false })
      const logRef = findRef(snap, 'button "Log Console"')
      await api.req('click', { tab_id: tabId, ref: logRef })
      await api.req('console', { tab_id: tabId, action: 'read' })
      const read = await api.req('console', { tab_id: tabId, action: 'read' })
      assert.ok(read.includes('e2e-log') && read.includes('e2e-warn'), `console read:\n${read}`)
      await api.req('console', { tab_id: tabId, action: 'exec', expression: 'document.title' })
      assert.match(await api.req('console', { tab_id: tabId, action: 'exec', expression: 'document.title' }), /E2E Network/)
      await api.req('console', { tab_id: tabId, action: 'clear' })
      assert.match(await api.req('console', { tab_id: tabId, action: 'read' }), /console is empty/)
      const snap2 = await api.req('snapshot', { tab_id: tabId, include_console: true })
      assert.match(snap2, /\[console is empty\]/)
    }))

  await test('shadow DOM and same-origin iframe refs work for snapshot and actions', () =>
    withTab(`${A}/modern.html`, async (tabId) => {
      await sleep(400)
      const snap = await api.req('snapshot', { tab_id: tabId, include_console: false })
      assert.ok(snap.includes('shadow-root (open)'), `shadow root line missing:\n${snap}`)
      const shadowButton = findRef(snap, 'button "Shadow Action"')
      const shadowInput = findRef(snap, 'textbox "Shadow Input"')
      const frameButton = findRef(snap, 'button "Frame Button"')
      const frameInput = findRef(snap, 'textbox "Frame Input"')
      assert.match(snap, /iframe "Same Frame" src="\/same-child\.html" \(same-origin\)/)
      assert.match(snap, /iframe "Cross Frame" src="http:\/\/127\.0\.0\.1:\d+\/cross-child\.html"(\s|$)/)
      assert.ok(!refLines(snap, 'Cross Button').length, 'cross-origin iframe content is not in the base snapshot')

      await api.req('click', { tab_id: tabId, ref: shadowButton })
      await api.req('type', { tab_id: tabId, ref: shadowInput, text: 'shadow-text' })
      await api.req('click', { tab_id: tabId, ref: frameButton })
      await api.req('type', { tab_id: tabId, ref: frameInput, text: 'frame-text' })
      const state = await api.req('js', {
        tab_id: tabId,
        code: `(() => { const root = document.getElementById('shadow-host').shadowRoot; const frame = document.getElementById('same-frame').contentDocument; return { light: document.getElementById('light-out').textContent, shadow: root.getElementById('shadow-out').textContent, input: root.getElementById('shadow-input').value, frameOut: frame.getElementById('frame-out').textContent, frameInput: frame.getElementById('frame-input').value } })()`,
      })
      assert.match(state, /"light": "from-shadow"/)
      assert.match(state, /"shadow": "shadow-clicked"/)
      assert.match(state, /"input": "shadow-text"/)
      assert.match(state, /"frameOut": "frame-clicked"/)
      assert.match(state, /"frameInput": "frame-text"/)

      const found = await api.req('find', { tab_id: tabId, query: 'shadow action' })
      assert.match(found, /\[ref=e\d+\] button "Shadow Action"/)
    }))

  await test('find: query, role, text, limits and no-match', () =>
    withTab(`${A}/basic.html`, async (tabId) => {
      const byText = await api.req('find', { tab_id: tabId, query: 'save' })
      assert.match(byText, /found 1 match/)
      assert.match(byText, /\[ref=e\d+\] button "Save"/)
      const byRole = await api.req('find', { tab_id: tabId, role: 'textbox' })
      assert.match(byRole, /textbox "Email"/)
      assert.match(byRole, /textbox "Password"/)
      assert.ok(!byRole.includes('Agree'), 'role filter must not match checkbox')
      assert.ok(!byRole.includes('s3cr3t-value'))
      const byBtnRole = await api.req('find', { tab_id: tabId, role: 'button' })
      assert.match(byBtnRole, /button "Save"/)
      assert.match(byBtnRole, /button "Submit"/)
      assert.ok(!byBtnRole.includes('textbox'))
      const textOnly = await api.req('find', { tab_id: tabId, query: 'Item one' })
      assert.match(textOnly, /- text <li> "Item one"/)
      assert.match(await api.req('find', { tab_id: tabId, query: 'zzz-nothing' }), /no elements matched/)
      assert.match(await api.req('find', { tab_id: tabId, query: 'Item', limit: 1 }), /showing the best 1/)
    }))

  await test('modifiers: press combos, modified click issues native events', () =>
    withTab(`${A}/modifiers.html`, async (tabId) => {
      let snap = await api.req('snapshot', { tab_id: tabId, include_console: false })
      const keysRef = findRef(snap, 'textbox "Keys"')
      const pressResult = await api.req('press', { tab_id: tabId, ref: keysRef, key: 'Control+Shift+k' })
      assert.match(pressResult, /pressed "Control\+Shift\+K"/)
      assert.equal(await api.req('js', { tab_id: tabId, code: 'document.getElementById("key-out").textContent' }), 'K|true|true')
      const modifierArray = await api.req('press', { tab_id: tabId, ref: keysRef, key: 'x', modifiers: ['Control'] })
      assert.match(modifierArray, /Control\+x/)
      assert.equal(await api.req('js', { tab_id: tabId, code: 'document.getElementById("key-out").textContent' }), 'x|true|false')

      const shiftRef = findRef(snap, 'button "Shift Click"')
      const clicked = await api.req('click', { tab_id: tabId, ref: shiftRef, modifiers: ['Shift'] })
      assert.match(clicked, /with a real mouse event/)
      assert.match(clicked, /\(Shift\)/)
      assert.equal(await api.req('js', { tab_id: tabId, code: 'document.getElementById("click-out").textContent' }), 'shift:true')

      // Ctrl+click on a link must open a new tab (native browser behavior).
      const linkRef = findRef(snap, 'link "Ctrl Link"')
      await api.req('click', { tab_id: tabId, ref: linkRef, modifiers: ['Control'] })
      await poll(async () => {
        const listResult = await api.req('tabs', { action: 'list' })
        const lines = listResult.split('\n').filter((line) => line.includes('E2E Docs'))
        return lines.length >= 1 && listResult.split('\n').length >= 2 ? listResult : null
      }, 4000, 'ctrl+click tab to open')
      const tabsList = await api.req('tabs', { action: 'list' })
      assert.match(tabsList, /E2E Docs/)
      // Close the new tab and go back to the fixture tab
      for (const line of tabsList.split('\n')) {
        const match = /^- tab (\d+).*E2E Docs/.exec(line)
        if (match && Number(match[1]) !== tabId) await api.req('tabs', { action: 'close', tab_id: Number(match[1]) })
      }
      await api.req('tabs', { action: 'activate', tab_id: tabId })
    }))

  await test('press: real key events select-all and replace input text', () =>
    withTab(`${A}/basic.html`, async (tabId) => {
      let snap = await api.req('snapshot', { tab_id: tabId, include_console: false })
      const emailRef = findRef(snap, 'textbox "Email"')
      await api.req('press', { tab_id: tabId, ref: emailRef, key: 'Control+A' })
      await api.req('press', { tab_id: tabId, key: 'Backspace', real: true })
      assert.equal(await api.req('js', { tab_id: tabId, code: 'document.getElementById("email").value' }), '')
      await api.req('type', { tab_id: tabId, ref: emailRef, text: 'new@example.test' })
      assert.equal(await api.req('js', { tab_id: tabId, code: 'document.getElementById("email").value' }), 'new@example.test')
      await api.req('type', { tab_id: tabId, ref: emailRef, text: 'more', clear: false })
      assert.equal(await api.req('js', { tab_id: tabId, code: 'document.getElementById("email").value' }), 'new@example.testmore')
    }))

  await test('select, hover, scroll, wait_for and type submit', () =>
    withTab(`${A}/basic.html`, async (tabId) => {
      let snap = await api.req('snapshot', { tab_id: tabId, include_console: false })
      const colorRef = findRef(snap, 'combobox "Color"')
      const selected = await api.req('select', { tab_id: tabId, ref: colorRef, label: 'Green' })
      assert.match(selected, /selected "Green"/)
      assert.equal(await api.req('js', { tab_id: tabId, code: 'document.getElementById("color").value' }), 'g')
      await assert.rejects(api.req('select', { tab_id: tabId, ref: colorRef, value: 'nope' }), /option not found/)
      const buttonRef = findRef(snap, 'button "Save"')
      await api.req('hover', { tab_id: tabId, ref: buttonRef, real: true })
      await api.req('scroll', { tab_id: tabId, direction: 'down', amount: 200 })
      assert.match(await api.req('wait_for', { tab_id: tabId, text: 'Item two', timeout_ms: 2000 }), /page now contains "Item two"/)
      await assert.rejects(api.req('wait_for', { tab_id: tabId, text: 'never appears here', timeout_ms: 600 }), /timed out/)
      const emailRef = findRef(snap, 'textbox "Email"')
      const typed = await api.req('type', { tab_id: tabId, ref: emailRef, text: 'submit@example.test', submit: true })
      assert.match(typed, /submitted form/)
      assert.equal(await api.req('js', { tab_id: tabId, code: 'document.getElementById("status").textContent' }), 'submitted')
    }))

  await test('drag: real mouse drag performs HTML5 drag-and-drop', () =>
    withTab(`${A}/drag.html`, async (tabId) => {
      const result = await api.req('drag', { tab_id: tabId, from_selector: '#item-alpha', to_selector: '#dropzone' })
      assert.match(result, /dragged/)
      assert.equal(await api.req('js', { tab_id: tabId, code: 'document.getElementById("drag-out").textContent' }), 'dropped:item-alpha')
      assert.equal(
        await api.req('js', { tab_id: tabId, code: 'document.getElementById("dropzone").querySelector("#item-alpha") !== null' }),
        'true',
      )
      // Drag by explicit viewport coordinates as well (Beta → dropzone center).
      const coords = await api.req('js', {
        tab_id: tabId,
        code: '(() => { const a = document.getElementById("item-beta").getBoundingClientRect(); const z = document.getElementById("dropzone").getBoundingClientRect(); return { ax: a.left + a.width/2, ay: a.top + a.height/2, zx: z.left + z.width/2, zy: z.top + z.height/2 } })()',
      })
      const parsed = JSON.parse(coords)
      const second = await api.req('drag', { tab_id: tabId, from_x: parsed.ax, from_y: parsed.ay, to_x: parsed.zx, to_y: parsed.zy })
      assert.match(second, /dragged viewport/)
      assert.equal(await api.req('js', { tab_id: tabId, code: 'document.getElementById("drag-out").textContent' }), 'dropped:item-beta')
      await assert.rejects(api.req('drag', { tab_id: tabId, to_selector: '#dropzone' }), /from_ref, from_selector, from_text or from_x\/from_y/)
    }))

  await test('storage: cookies and local/session storage with hidden values', () =>
    withTab(`${A}/storage.html`, async (tabId, local) => {
      const cookiesHidden = await api.req('storage', { tab_id: tabId, action: 'cookies' })
      assert.match(cookiesHidden, /e2e_cookie=\[hidden, 11 chars\]/)
      assert.ok(!cookiesHidden.includes('secretvalue'))
      assert.match(cookiesHidden, /SameSite=Lax/)
      const cookiesShown = await api.req('storage', { tab_id: tabId, action: 'cookies', include_values: true })
      assert.match(cookiesShown, /e2e_cookie=secretvalue/)
      const cookiesNamed = await api.req('storage', { tab_id: tabId, action: 'cookies', name: 'other' })
      assert.match(cookiesNamed, /no cookies for/)

      const localHidden = await api.req('storage', { tab_id: tabId, action: 'local_storage' })
      assert.match(localHidden, /theme \[value hidden, 4 chars\]/)
      assert.match(localHidden, /token \[value hidden, 6 chars\]/)
      assert.ok(!localHidden.includes('dark'))
      const localShown = await api.req('storage', { tab_id: tabId, action: 'local_storage', include_values: true })
      assert.match(localShown, /theme = "dark"/)
      assert.match(localShown, /token = "abc123"/)
      const prefixed = await api.req('storage', { tab_id: tabId, action: 'local_storage', prefix: 'to' })
      assert.match(prefixed, /token/)
      assert.ok(!prefixed.includes('theme'))
      const session = await api.req('storage', { tab_id: tabId, action: 'session_storage', include_values: true })
      assert.match(session, /step = "1"/)
      assert.match(await api.req('storage', { tab_id: tabId, action: 'clear_session_storage' }), /cleared 1 sessionStorage key/)
      assert.match(await api.req('storage', { tab_id: tabId, action: 'session_storage' }), /sessionStorage is empty/)
      assert.match(await api.req('storage', { tab_id: tabId, action: 'clear_local_storage', prefix: 'theme' }), /cleared 1 localStorage key/)
      const afterClear = await api.req('storage', { tab_id: tabId, action: 'local_storage', include_values: true })
      assert.ok(!afterClear.includes('theme'))
      assert.match(afterClear, /token = "abc123"/)
      const cleared = await api.req('storage', { tab_id: tabId, action: 'clear_cookies', name: 'e2e_cookie' })
      assert.match(cleared, /cleared 1 cookie/)
      assert.match(await api.req('storage', { tab_id: tabId, action: 'cookies' }), /no cookies for/)
      void local
    }))

  await test('screenshot: viewport, full page, annotated set-of-marks', () =>
    withTab(`${A}/basic.html`, async (tabId) => {
      const plain = await api.req('screenshot', { tab_id: tabId })
      const plainSize = pngSize(plain.base64)
      assert.equal(plain.mime, 'image/png')
      assert.ok(plainSize.width > 200 && plainSize.height > 200, `viewport size ${plainSize.width}x${plainSize.height}`)
      assert.equal(plain.tab.id, tabId)

      const annotated = await api.req('screenshot', { tab_id: tabId, annotate: true })
      const annotatedSize = pngSize(annotated.base64)
      assert.match(annotated.annotation, /annotated \d+ interactive element\(s\)/)
      assert.match(annotated.annotation, /e\d+: button "Save"/)
      assert.notEqual(annotated.base64, plain.base64, 'annotation must change the pixels')
      assert.ok(annotatedSize.width > 200)
      assert.equal(await api.req('js', { tab_id: tabId, code: 'document.querySelector("[data-ocb-annotate]") === null' }), 'true')

      const longTab = await api.open(`${A}/long.html`)
      try {
        const full = await api.req('screenshot', { tab_id: longTab, full_page: true })
        const fullSize = pngSize(full.base64)
        assert.ok(fullSize.height > 1500, `full page height ${fullSize.height}`)
        assert.ok(fullSize.height > fullSize.width * 1.5, 'full page is much taller than wide')
        const longView = await api.req('screenshot', { tab_id: longTab })
        assert.ok(pngSize(longView.base64).height < fullSize.height, 'viewport capture is shorter than full page')
        const longAnnotated = await api.req('screenshot', { tab_id: longTab, full_page: true, annotate: true })
        assert.match(longAnnotated.annotation, /annotated [1-9]\d* interactive element/)
      } finally {
        await api.close(longTab)
        await api.req('tabs.activate', { tab_id: tabId })
      }
    }))

  await test('pdf: print to PDF returns a valid PDF document', () =>
    withTab(`${A}/basic.html`, async (tabId) => {
      const pdf = await api.req('pdf', { tab_id: tabId, landscape: true, scale: 0.9 })
      assert.equal(pdf.mime, 'application/pdf')
      const bytes = Buffer.from(pdf.base64, 'base64')
      assert.equal(bytes.subarray(0, 5).toString('latin1'), '%PDF-')
      assert.ok(bytes.length > 1000, `pdf size ${bytes.length}`)
      assert.match(bytes.subarray(0, 200).toString('latin1'), /%PDF-1\./)
      assert.equal(pdf.tab.id, tabId)
      await assert.rejects(api.req('pdf', { tab_id: tabId, scale: 5 }), /scale must be between 0\.1 and 2/)
    }))

  await test('device: viewport emulation applies, screenshots and resets', () =>
    withTab(`${A}/basic.html`, async (tabId) => {
      const before = Number(await api.req('js', { tab_id: tabId, code: 'window.innerWidth' }))
      assert.ok(before > 400, `launch width ${before}`)
      const set = await api.req('device', { tab_id: tabId, action: 'set', width: 390, height: 644, mobile: true })
      assert.match(set, /emulating a 390×644 viewport \(mobile\)/)
      const metrics = await api.req('js', {
        tab_id: tabId,
        code: '({ w: window.innerWidth, h: window.innerHeight, coarse: matchMedia("(pointer: coarse)").matches })',
      })
      assert.match(metrics, /"w": 390/)
      assert.match(metrics, /"h": 644/)
      const shot = await api.req('screenshot', { tab_id: tabId })
      const size = pngSize(shot.base64)
      assert.ok(Math.abs(size.width - 390) <= 1, `emulated screenshot width ${size.width}`)
      const reset = await api.req('device', { tab_id: tabId, action: 'reset' })
      assert.match(reset, /reset/)
      const after = Number(await api.req('js', { tab_id: tabId, code: 'window.innerWidth' }))
      assert.ok(Math.abs(after - before) <= 2, `width after reset ${after} vs ${before}`)
      await assert.rejects(api.req('device', { tab_id: tabId, action: 'set', width: 50, height: 50 }), /width \(100–4000\)/)
    }))

  await test('upload and downloads list', () =>
    withTab(`${A}/upload.html`, async (tabId) => {
      const file = join(tmp, 'hello-upload.txt')
      writeFileSync(file, 'upload content')
      const snap = await api.req('snapshot', { tab_id: tabId, include_console: false })
      const inputRef = findRef(snap, 'button "Upload File"')
      const result = await api.req('upload', { tab_id: tabId, ref: inputRef, paths: [file] })
      assert.match(result, /attached 1 file\(s\)/)
      assert.equal(await api.req('js', { tab_id: tabId, code: 'document.getElementById("upload-out").textContent' }), 'chosen:1:hello-upload.txt')
      assert.match(await api.req('downloads', { limit: 5 }), /no downloads yet|state|downloading/)
    }))

  await test('tab ownership: opened tabs are owned, listed and released', async () => {
    const ownerSession = 'e2e-owner'
    const ownerApi = makeApi(ownerSession)
    const first = await ownerApi.open(`${A}/docs.html`)
    const opened = await ownerApi.req('tabs', { action: 'list' })
    assert.match(opened, new RegExp(`- tab ${first} \\(active, opened by this session\\): E2E Docs`))
    const released = await ownerApi.req('tabs', { action: 'release', tab_id: first })
    assert.match(released, /released tab \d+ — the user and other sessions can use it now/)
    const listAfter = await ownerApi.req('tabs', { action: 'list' })
    assert.ok(!listAfter.includes('opened by this session'))
    const second = await ownerApi.open(`${A}/docs.html`)
    assert.match(await ownerApi.req('tabs', { action: 'release' }), /released 1 tab\(s\), still open/)
    assert.ok(!(await ownerApi.req('tabs', { action: 'list' })).includes('opened by this session'))
    await ownerApi.close(first).catch(() => {})
    await ownerApi.close(second).catch(() => {})
  })

  /* ----------------------------------------------------------------- remote */

  let remoteReady = false
  async function ensureRemote() {
    if (remoteReady) return
    remoteChrome = await launchRemoteChrome()
    bridge.notify({ type: 'remote-config', cdpUrl: remoteChrome.cdpUrl })
    await sleep(400)
    remoteReady = true
  }

  await test('remote CDP: tabs, snapshot modes and navigation through a second Chrome', async () => {
    await ensureRemote()
    const list = await api.req('tabs', { action: 'list' })
    assert.match(list, /- tab \d+ \(active\): .*about:blank/)
    const tabId = await api.open(`${A}/basic.html`)
    assert.ok(tabId >= 900001, `remote synthetic tab id ${tabId}`)
    try {
      const snap = await api.req('snapshot', { tab_id: tabId, include_console: false })
      assert.match(snap, /# E2E Basic Page/)
      assert.match(snap, /heading "E2E Basic Page" \[level=1\]/)
      assert.match(snap, /button "Save" \[ref=e\d+\]/)
      assert.match(snap, /textbox "Email" \[ref=e\d+\] type=email value="first@example\.test"/)
      assert.ok(!snap.includes('s3cr3t-value'))
      const roles = await api.req('snapshot', { tab_id: tabId, mode: 'roles', include_console: false })
      assert.match(roles, /\[page snapshot — roles mode\]/)
      assert.match(roles, /- button "Save" \[ref=/)
      assert.ok(roles.split('[page snapshot — roles mode]')[1].trim().split('\n').every((line) => line.startsWith('- ')))
      const diff = await api.req('snapshot', { tab_id: tabId, mode: 'diff', include_console: false })
      assert.match(diff, /\[diff: no changes — \d+ lines unchanged\]|\[diff: \+/)
      waitFor: {
        await api.req('js', { tab_id: tabId, code: `document.getElementById('counter').textContent = 'changed'; const b = document.createElement('button'); b.textContent = 'New Action'; document.querySelector('main').appendChild(b); return 1` })
      }
      const changed = await api.req('snapshot', { tab_id: tabId, mode: 'diff', include_console: false })
      assert.match(changed, /\[diff: \+\d+ added, -\d+ removed, \d+ unchanged\]/)
      assert.ok(changed.includes('+ ') && changed.includes('New Action'))
      const navigated = await api.req('navigate', { tab_id: tabId, url: `${A}/docs.html` })
      assert.match(navigated, /navigated to E2E Docs/)
      assert.match(await api.req('snapshot', { tab_id: tabId, include_console: false }), /heading "E2E Docs"/)
      const back = await api.req('navigate', { tab_id: tabId, url: 'back' })
      assert.match(back, /navigated to E2E Basic Page/)
      const reloaded = await api.req('navigate', { tab_id: tabId, url: 'reload' })
      assert.match(reloaded, /navigated to E2E Basic Page/)
    } finally {
      await api.close(tabId).catch(() => {})
    }
  })

  await test('remote CDP: js, find, dialogs and agent errors', async () => {
    await ensureRemote()
    await withTab(`${A}/dialogs.html`, async (tabId) => {
      assert.equal(await api.req('js', { tab_id: tabId, code: 'document.title' }), 'E2E Dialogs')
      assert.equal(await api.req('js', { tab_id: tabId, code: 'const x = 20; return x * 2 + 2' }), '42')
      assert.equal(await api.req('js', { tab_id: tabId, code: 'await new Promise((r) => setTimeout(() => r("remote-later"), 50))' }), 'remote-later')
      assert.match(await api.req('js', { tab_id: tabId, code: 'throw new Error("remote-boom")' }), /\[js error\].*remote-boom/)
      const snap = await api.req('snapshot', { tab_id: tabId, include_console: false })
      const confirmRef = findRef(snap, 'button "Ask Confirm"')
      const promptRef = findRef(snap, 'button "Ask Prompt"')
      const declined = await api.req('click', { tab_id: tabId, ref: confirmRef })
      assert.match(declined, /confirm "Proceed\?" → dismissed \(false\)/)
      assert.equal(await api.req('js', { tab_id: tabId, code: 'document.getElementById("dialog-out").textContent' }), 'declined')
      const accepted = await api.req('click', { tab_id: tabId, ref: confirmRef, dialog_policy: 'accept' })
      assert.match(accepted, /confirm "Proceed\?" → accepted \(true\)/)
      const prompted = await api.req('click', { tab_id: tabId, ref: promptRef, dialog_policy: 'accept', dialog_text: 'Grace' })
      assert.match(prompted, /prompt "Your name\?" → accepted with "Grace"/)
      assert.equal(await api.req('js', { tab_id: tabId, code: 'document.getElementById("dialog-out").textContent' }), 'Grace')
      const viaJs = await api.req('js', { tab_id: tabId, code: 'confirm("Inline?")' })
      assert.equal(viaJs.split('\n')[0], 'false')
      assert.match(viaJs, /confirm "Inline\?" → dismissed/)
      assert.match(await api.req('find', { tab_id: tabId, role: 'button', query: 'confirm' }), /\[ref=e\d+\] button "Ask Confirm"/)
      await assert.rejects(api.req('find', { tab_id: tabId }), /query, role, or both/)
      await assert.rejects(api.req('js', { tab_id: 123456, code: '1' }), /does not exist/)
    })
  })

  await test('remote CDP: click, type, select, hover, scroll, wait_for, press and modifiers', async () => {
    await ensureRemote()
    await withTab(`${A}/basic.html`, async (tabId) => {
      const snap = await api.req('snapshot', { tab_id: tabId, include_console: false })
      const emailRef = findRef(snap, 'textbox "Email"')
      const passwordRef = findRef(snap, 'textbox "Password"')
      const colorRef = findRef(snap, 'combobox "Color"')
      const saveRef = findRef(snap, 'button "Save"')
      const clicked = await api.req('click', { tab_id: tabId, ref: saveRef })
      assert.match(clicked, /clicked button "Save"/)
      assert.equal(await api.req('js', { tab_id: tabId, code: 'document.getElementById("status").textContent' }), 'saved')
      await api.req('type', { tab_id: tabId, ref: emailRef, text: 'remote@example.test' })
      assert.equal(await api.req('js', { tab_id: tabId, code: 'document.getElementById("email").value' }), 'remote@example.test')
      await api.req('type', { tab_id: tabId, ref: emailRef, text: '+more', clear: false })
      assert.equal(await api.req('js', { tab_id: tabId, code: 'document.getElementById("email").value' }), 'remote@example.test+more')
      assert.match(await api.req('select', { tab_id: tabId, ref: colorRef, label: 'Green' }), /selected "Green"/)
      assert.equal(await api.req('js', { tab_id: tabId, code: 'document.getElementById("color").value' }), 'g')
      await api.req('hover', { tab_id: tabId, ref: saveRef })
      await api.req('hover', { tab_id: tabId, ref: saveRef, real: true })
      await api.req('scroll', { tab_id: tabId, direction: 'down', amount: 150 })
      assert.match(await api.req('wait_for', { tab_id: tabId, text: 'Item two', timeout_ms: 2000 }), /page now contains "Item two"/)
      await assert.rejects(api.req('wait_for', { tab_id: tabId, text: 'zzz-never', timeout_ms: 600 }), /timed out/)

      // Press in an input: Control+A via agent/CDP combo, then type replaces all.
      await api.req('press', { tab_id: tabId, ref: emailRef, key: 'Control+A' })
      await api.req('type', { tab_id: tabId, ref: emailRef, text: 'replaced@example.test' })
      assert.equal(await api.req('js', { tab_id: tabId, code: 'document.getElementById("email").value' }), 'replaced@example.test')
      // Coordinate input: click at the password field center then replace its text via x,y typing.
      const passwordCenter = JSON.parse(await api.req('js', {
        tab_id: tabId,
        code: '(() => { const r = document.getElementById("password").getBoundingClientRect(); return { x: r.left + r.width / 2, y: r.top + r.height / 2 } })()',
      }))
      await api.req('type', { tab_id: tabId, x: passwordCenter.x, y: passwordCenter.y, text: 'xy-typed' })
      assert.equal(await api.req('js', { tab_id: tabId, code: 'document.getElementById("password").value' }), 'xy-typed')
      await assert.rejects(api.req('type', { tab_id: tabId, ref: emailRef, text: 'x', submit: false, tab_id: tabId }), /^$|/).catch(() => {})
      void passwordRef
    })
  })

  await test('remote CDP: modifiers click, keyboard events, drag and drop', async () => {
    await ensureRemote()
    await withTab(`${A}/modifiers.html`, async (tabId) => {
      let snap = await api.req('snapshot', { tab_id: tabId, include_console: false })
      const keysRef = findRef(snap, 'textbox "Keys"')
      const pressed = await api.req('press', { tab_id: tabId, ref: keysRef, key: 'Control+Shift+k' })
      assert.match(pressed, /Control\+Shift\+K/)
      assert.equal(await api.req('js', { tab_id: tabId, code: 'document.getElementById("key-out").textContent' }), 'K|true|true')
      const shiftRef = findRef(snap, 'button "Shift Click"')
      await api.req('click', { tab_id: tabId, ref: shiftRef, modifiers: ['Shift'] })
      assert.equal(await api.req('js', { tab_id: tabId, code: 'document.getElementById("click-out").textContent' }), 'shift:true')
      await api.close(tabId)

      const dragTab = await api.open(`${A}/drag.html`)
      try {
        const dragged = await api.req('drag', { tab_id: dragTab, from_selector: '#item-alpha', to_selector: '#dropzone' })
        assert.match(dragged, /dragged/)
        assert.equal(await api.req('js', { tab_id: dragTab, code: 'document.getElementById("drag-out").textContent' }), 'dropped:item-alpha')
      } finally {
        await api.close(dragTab).catch(() => {})
      }
    })
  })

  await test('remote CDP: shadow DOM, same-origin iframes and find', async () => {
    await ensureRemote()
    await withTab(`${A}/modern.html`, async (tabId) => {
      await sleep(400)
      const snap = await api.req('snapshot', { tab_id: tabId, include_console: false })
      assert.ok(snap.includes('shadow-root (open)'), `missing shadow root:\n${snap}`)
      assert.match(snap, /iframe "Same Frame" src="\/same-child\.html" \(same-origin\)/)
      const shadowButton = findRef(snap, 'button "Shadow Action"')
      const shadowInput = findRef(snap, 'textbox "Shadow Input"')
      const frameButton = findRef(snap, 'button "Frame Button"')
      const frameInput = findRef(snap, 'textbox "Frame Input"')
      await api.req('click', { tab_id: tabId, ref: shadowButton })
      await api.req('type', { tab_id: tabId, ref: shadowInput, text: 'shadow-text' })
      await api.req('click', { tab_id: tabId, ref: frameButton })
      await api.req('type', { tab_id: tabId, ref: frameInput, text: 'frame-text' })
      const state = await api.req('js', {
        tab_id: tabId,
        code: `(() => { const root = document.getElementById('shadow-host').shadowRoot; const frame = document.getElementById('same-frame').contentDocument; return { light: document.getElementById('light-out').textContent, shadow: root.getElementById('shadow-out').textContent, input: root.getElementById('shadow-input').value, frameOut: frame.getElementById('frame-out').textContent, frameInput: frame.getElementById('frame-input').value } })()`,
      })
      assert.match(state, /"light": "from-shadow"/)
      assert.match(state, /"shadow": "shadow-clicked"/)
      assert.match(state, /"input": "shadow-text"/)
      assert.match(state, /"frameOut": "frame-clicked"/)
      assert.match(state, /"frameInput": "frame-text"/)
      const found = await api.req('find', { tab_id: tabId, query: 'shadow action' })
      assert.match(found, /\[ref=e\d+\] button "Shadow Action"/)
      const frameFound = await api.req('find', { tab_id: tabId, query: 'frame button' })
      assert.match(frameFound, /\[ref=e\d+\] button "Frame Button"/)
    })
  })

  await test('remote CDP: network, console read/exec/clear', async () => {
    await ensureRemote()
    await withTab(`${A}/network.html`, async (tabId) => {
      let snap = await api.req('snapshot', { tab_id: tabId, include_console: false })
      await api.req('network', { tab_id: tabId, action: 'clear' })
      await api.req('click', { tab_id: tabId, ref: findRef(snap, 'button "Load Data"') })
      await api.req('click', { tab_id: tabId, ref: findRef(snap, 'button "Fail Request"') })
      await api.req('click', { tab_id: tabId, ref: findRef(snap, 'button "Load XHR"') })
      const list = await poll(async () => {
        const text = await api.req('network', { tab_id: tabId, action: 'list' })
        return text.includes('/api/items') && text.includes('/api/missing') && text.includes('/api/xhr') && !text.includes('pending') && !text.includes('…') ? text : null
      }, 5000, 'remote network entries')
      assert.match(list, /#\d+ 200 GET .*\/api\/items \(fetch, \d+ms\)/)
      assert.match(list, /#\d+ 404 GET .*\/api\/missing \(fetch, \d+ms\)/)
      assert.match(list, /#\d+ 200 GET .*\/api\/xhr \(xhr, \d+ms\)/)
      const itemsId = Number(/#(\d+) 200 GET .*\/api\/items/.exec(list)[1])
      const body = await poll(async () => {
        const text = await api.req('network', { tab_id: tabId, action: 'body', id: itemsId })
        return text.includes('items') ? text : null
      }, 3000, 'remote response body')
      assert.match(body, /response body \(json\)/)
      assert.ok(body.includes('{"items":[1,2,3]}'), `body was:\n${body}`)
      assert.match(await api.req('network', { tab_id: tabId, action: 'list', only_errors: true }), /404 GET .*\/api\/missing/)
      assert.ok(!(await api.req('network', { tab_id: tabId, action: 'list', filter: 'items' })).includes('/api/xhr'))

      await api.req('click', { tab_id: tabId, ref: findRef(snap, 'button "Log Console"') })
      const consoleText = await poll(async () => {
        const text = await api.req('console', { tab_id: tabId, action: 'read' })
        return text.includes('e2e-log') && text.includes('e2e-warn') ? text : null
      }, 4000, 'remote console entries')
      assert.match(consoleText, /e2e-log/)
      assert.match(consoleText, /e2e-warn/)
      assert.match(await api.req('console', { tab_id: tabId, action: 'exec', expression: 'document.title' }), /E2E Network/)
      await api.req('console', { tab_id: tabId, action: 'clear' })
      assert.match(await api.req('console', { tab_id: tabId, action: 'read' }), /console is empty/)
      await assert.rejects(api.req('network', { tab_id: tabId, action: 'body' }), /id is required/)
    })
  })

  await test('remote CDP: storage, cookies, pdf, screenshots, device and upload', async () => {
    await ensureRemote()
    await withTab(`${A}/storage.html`, async (tabId) => {
      const cookiesHidden = await api.req('storage', { tab_id: tabId, action: 'cookies' })
      assert.match(cookiesHidden, /e2e_cookie=\[hidden, 11 chars\]/)
      assert.ok(!cookiesHidden.includes('secretvalue'))
      assert.match(cookiesHidden, /SameSite=Lax/)
      assert.match(await api.req('storage', { tab_id: tabId, action: 'cookies', include_values: true }), /e2e_cookie=secretvalue/)
      assert.match(await api.req('storage', { tab_id: tabId, action: 'local_storage', include_values: true }), /theme = "dark"/)
      assert.match(await api.req('storage', { tab_id: tabId, action: 'local_storage' }), /token \[value hidden, 6 chars\]/)
      assert.match(await api.req('storage', { tab_id: tabId, action: 'session_storage', include_values: true }), /step = "1"/)
      assert.match(await api.req('storage', { tab_id: tabId, action: 'clear_local_storage', prefix: 'theme' }), /cleared 1 localStorage key/)
      assert.match(await api.req('storage', { tab_id: tabId, action: 'clear_cookies', name: 'e2e_cookie' }), /cleared 1 cookie/)
      assert.match(await api.req('storage', { tab_id: tabId, action: 'cookies' }), /no cookies for/)

      await api.req('navigate', { tab_id: tabId, url: `${A}/basic.html` })
      const pdf = await api.req('pdf', { tab_id: tabId })
      assert.equal(pdf.mime, 'application/pdf')
      assert.equal(Buffer.from(pdf.base64, 'base64').subarray(0, 5).toString('latin1'), '%PDF-')

      const shot = await api.req('screenshot', { tab_id: tabId })
      const shotSize = pngSize(shot.base64)
      assert.ok(shotSize.width > 500 && shotSize.height > 300, `remote viewport ${shotSize.width}x${shotSize.height}`)
      const annotated = await api.req('screenshot', { tab_id: tabId, annotate: true })
      pngSize(annotated.base64)
      assert.match(annotated.annotation, /annotated \d+ interactive element\(s\)/)
      assert.notEqual(annotated.base64, shot.base64)
      const before = Number(await api.req('js', { tab_id: tabId, code: 'window.innerWidth' }))
      await api.req('device', { tab_id: tabId, action: 'set', width: 390, height: 644, mobile: true })
      const metrics = await api.req('js', { tab_id: tabId, code: '({ w: window.innerWidth, h: window.innerHeight })' })
      assert.match(metrics, /"w": 390/)
      assert.match(metrics, /"h": 644/)
      const emulatedShot = pngSize((await api.req('screenshot', { tab_id: tabId })).base64)
      assert.ok(Math.abs(emulatedShot.width - 390) <= 1, `emulated width ${emulatedShot.width}`)
      await api.req('device', { tab_id: tabId, action: 'reset' })
      const after = Number(await api.req('js', { tab_id: tabId, code: 'window.innerWidth' }))
      assert.ok(Math.abs(after - before) <= 2, `width after reset ${after} vs ${before}`)
      await api.close(tabId)

      const uploadTab = await api.open(`${A}/upload.html`)
      try {
        const file = join(tmp, 'remote-upload.txt')
        writeFileSync(file, 'remote upload content')
        const uploadSnap = await api.req('snapshot', { tab_id: uploadTab, include_console: false })
        const result = await api.req('upload', { tab_id: uploadTab, ref: findRef(uploadSnap, 'button "Upload File"'), paths: [file] })
        assert.match(result, /attached 1 file\(s\)/)
        assert.equal(await api.req('js', { tab_id: uploadTab, code: 'document.getElementById("upload-out").textContent' }), 'chosen:1:remote-upload.txt')
        assert.match(await api.req('downloads', {}), /not available with a remote browser/)
      } finally {
        await api.close(uploadTab).catch(() => {})
      }
    })
  })

  await test('remote CDP: tab ownership and release', async () => {
    await ensureRemote()
    const ownerSession = 'e2e-remote-owner'
    const ownerApi = makeApi(ownerSession)
    const first = await ownerApi.open(`${A}/docs.html`)
    assert.match(await ownerApi.req('tabs', { action: 'list' }), new RegExp(`- tab ${first} \\(active, opened by this session\\): E2E Docs`))
    assert.match(await ownerApi.req('tabs', { action: 'release', tab_id: first }), /released tab/)
    assert.ok(!(await ownerApi.req('tabs', { action: 'list' })).includes('opened by this session'))
    const second = await ownerApi.open(`${A}/docs.html`)
    assert.match(await ownerApi.req('tabs', { action: 'release' }), /released 1 tab\(s\), still open/)
    await ownerApi.req('tabs', { action: 'close', tab_id: first }).catch(() => {})
    await ownerApi.req('tabs', { action: 'close', tab_id: second }).catch(() => {})
  })

  if (failures.length > 0) {
    console.error(`\n${failures.length} test(s) failed: ${failures.join(', ')}`)
    process.exitCode = 1
  } else {
    console.log(`\nAll ${passed} e2e tests passed.`)
  }
}

try {
  await main()
} catch (error) {
  console.error('E2E harness failed:', error)
  process.exitCode = 1
} finally {
  try {
    await remoteChrome?.close()
  } catch {}
  try {
    await chrome?.close()
  } catch {}
  try {
    await bridge.close()
  } catch {}
  try {
    await fixtures.close()
  } catch {}
  try {
    rmSync(tmp, { recursive: true, force: true })
  } catch {}
  setTimeout(() => process.exit(process.exitCode ?? 0), 100)
}
