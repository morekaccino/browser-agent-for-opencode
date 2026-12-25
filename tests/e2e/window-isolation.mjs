#!/usr/bin/env node
/**
 * End-to-end window isolation tests against real Chrome for Testing + the
 * built extension + the mock bridge. Two bound sessions must stay in their
 * own Chrome windows; moving a tab or revealing the agent tab must never
 * cross the window boundary.
 *
 * Run: node tests/e2e/window-isolation.mjs  (or: npm run e2e)
 */
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { startFixtures } from './fixtures.mjs'
import { startMockBridge } from './bridge.mjs'
import { launchExtensionChrome } from './chrome.mjs'
import { connectWs } from '../../mcp/lib/ws.mjs'

const root = join(dirname(fileURLToPath(import.meta.url)), '..', '..')
const extensionSource = join(root, 'extension', '.output', 'chrome-mv3')
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

const failures = []
let passed = 0
async function test(name, fn) {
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

const fixtures = await startFixtures()
const bridge = await startMockBridge()
const chrome = await launchExtensionChrome({ extensionSource, mockBridgePort: bridge.port })
let conn
try {
  await bridge.waitForExtension()
  console.log('extension connected to test bridge', chrome.extensionId)

  const devtoolsPath = readFileSync(join(chrome.profileDir, 'DevToolsActivePort'), 'utf8')
    .trim()
    .split(/\r?\n/)[1]
  const wsUrl = `ws://127.0.0.1:${chrome.port}${devtoolsPath.startsWith('/') ? '' : '/'}${devtoolsPath}`
  conn = await connectWs(wsUrl)
  let seq = 1
  const pending = new Map()
  conn.on('message', (text) => {
    const msg = JSON.parse(text)
    if (!msg.id || !pending.has(msg.id)) return
    const entry = pending.get(msg.id)
    pending.delete(msg.id)
    if (msg.error) entry.reject(new Error(JSON.stringify(msg.error)))
    else entry.resolve(msg.result)
  })
  const send = (method, params = {}, sessionId) =>
    new Promise((resolve, reject) => {
      const id = seq++
      pending.set(id, { resolve, reject })
      conn.send(JSON.stringify({ id, method, params, ...(sessionId ? { sessionId } : {}) }))
    })
  const evalOn = async (sessionId, expression) => {
    const result = await send(
      'Runtime.evaluate',
      { expression, awaitPromise: true, returnByValue: true, userGesture: true },
      sessionId,
    )
    if (result.exceptionDetails) {
      throw new Error(result.exceptionDetails.exception?.description ?? result.exceptionDetails.text)
    }
    return result.result?.value
  }

  let workerTarget
  for (let attempt = 0; attempt < 100 && !workerTarget; attempt++) {
    const targets = await send('Target.getTargets')
    workerTarget = targets.targetInfos.find(
      (target) => target.type === 'service_worker' && target.url.includes(chrome.extensionId),
    )
    if (!workerTarget) await sleep(100)
  }
  assert.ok(workerTarget, 'extension service worker target not found')
  const workerAttach = await send('Target.attachToTarget', { targetId: workerTarget.targetId, flatten: true })
  const evalSw = (expression) => evalOn(workerAttach.sessionId, expression)

  const A = fixtures.originA
  const B = fixtures.originB
  const winA = await evalSw(`chrome.windows.create({ url: ${JSON.stringify(`${A}/basic.html`)}, focused: false })`)
  const winB = await evalSw(`chrome.windows.create({ url: ${JSON.stringify(`${B}/docs.html`)}, focused: false })`)
  await sleep(800)

  // Hidden extension pages provide runtime messaging, one in each window.
  // Messages with an explicit windowId target that window; messages without
  // one use the sender page's own Chrome window.
  const beforeHelp = new Set((await send('Target.getTargets')).targetInfos.map((target) => target.targetId))
  await evalSw(
    `chrome.tabs.create({ url: chrome.runtime.getURL('sidepanel.html'), windowId: ${winA.id}, active: false })`,
  )
  let helperTarget
  for (let attempt = 0; attempt < 100 && !helperTarget; attempt++) {
    const targets = await send('Target.getTargets')
    helperTarget = targets.targetInfos.find(
      (target) => !beforeHelp.has(target.targetId) && target.url.includes('/sidepanel.html'),
    )
    if (!helperTarget) await sleep(100)
  }
  assert.ok(helperTarget, 'helper extension page target not found')
  const helperAttach = await send('Target.attachToTarget', { targetId: helperTarget.targetId, flatten: true })
  await sleep(500)

  const beforeHelpB = new Set((await send('Target.getTargets')).targetInfos.map((target) => target.targetId))
  await evalSw(
    `chrome.tabs.create({ url: chrome.runtime.getURL('sidepanel.html'), windowId: ${winB.id}, active: false })`,
  )
  let helperTargetB
  for (let attempt = 0; attempt < 100 && !helperTargetB; attempt++) {
    const targets = await send('Target.getTargets')
    helperTargetB = targets.targetInfos.find(
      (target) => !beforeHelpB.has(target.targetId) && target.url.includes('/sidepanel.html'),
    )
    if (!helperTargetB) await sleep(100)
  }
  assert.ok(helperTargetB, 'window B helper extension page target not found')
  const helperAttachB = await send('Target.attachToTarget', { targetId: helperTargetB.targetId, flatten: true })
  await sleep(500)

  const sendInternal = (windowId, method, params = {}) =>
    evalOn(
      helperAttach.sessionId,
      `new Promise((resolve) => chrome.runtime.sendMessage({ kind: 'internal', method: ${JSON.stringify(method)}, params: ${JSON.stringify(params)}, windowId: ${windowId} }, (r) => resolve(r ?? { error: chrome.runtime.lastError?.message ?? 'no response' })))`,
    )
  const sendFromPanel = (sessionId, method, params = {}) =>
    evalOn(
      sessionId,
      `new Promise((resolve) => chrome.runtime.sendMessage({ kind: 'internal', method: ${JSON.stringify(method)}, params: ${JSON.stringify(params)} }, (r) => resolve(r ?? { error: chrome.runtime.lastError?.message ?? 'no response' })))`,
    )
  const bindWindow = (windowId, sessionID) => sendInternal(windowId, 'session.bind', { sessionID })

  const apiA = (method, params = {}) => bridge.request(method, params, { sessionID: 'isolation-a' })
  const apiB = (method, params = {}) => bridge.request(method, params, { sessionID: 'isolation-b' })

  const bindA = await bindWindow(winA.id, 'isolation-a')
  const bindB = await bindWindow(winB.id, 'isolation-b')
  assert.deepEqual(bindA, { ok: true, result: true })
  assert.deepEqual(bindB, { ok: true, result: true })

  await test('sessions bound to two windows list and create tabs only in their own window', async () => {
    const tabsA = await apiA('tabs.list')
    const tabsB = await apiB('tabs.list')
    assert.match(tabsA, /E2E Basic Page/)
    assert.ok(!tabsA.includes(`${B}/`), `window A list leaked window B tabs:\n${tabsA}`)
    assert.match(tabsB, /\/docs\.html/)
    assert.ok(!tabsB.includes(`${A}/`), `window B list leaked window A tabs:\n${tabsB}`)

    const openedA = /^opened tab (\d+)/.exec(await apiA('tabs.new', { url: `${A}/docs.html`, active: false }))
    const openedB = /^opened tab (\d+)/.exec(await apiB('tabs.new', { url: `${B}/docs.html`, active: false }))
    assert.ok(openedA && openedB)
    const [tabA, tabB] = await evalSw(
      `Promise.all([chrome.tabs.get(${Number(openedA[1])}), chrome.tabs.get(${Number(openedB[1])})])`,
    )
    assert.equal(tabA.windowId, winA.id, 'session A new tab must land in window A')
    assert.equal(tabB.windowId, winB.id, 'session B new tab must land in window B')

    const windowsA = await evalSw(`chrome.windows.get(${winA.id}, { populate: true })`)
    const windowsB = await evalSw(`chrome.windows.get(${winB.id}, { populate: true })`)
    assert.ok(windowsA.tabs.every((tab) => !String(tab.url).includes(`${B}/`)))
    assert.ok(windowsB.tabs.every((tab) => !String(tab.url).includes(`${A}/`)))
  })

  await test('each panel binds to its own host window without an explicit window id', async () => {
    const panelA = await sendFromPanel(helperAttach.sessionId, 'session.bind', { sessionID: 'isolation-panel-a' })
    const panelB = await sendFromPanel(helperAttachB.sessionId, 'session.bind', { sessionID: 'isolation-panel-b' })
    assert.deepEqual(panelA, { ok: true, result: true })
    assert.deepEqual(panelB, { ok: true, result: true })

    const stored = await evalSw(`chrome.storage.session.get(null)`)
    assert.equal(stored.sessionWindows['isolation-panel-a'], winA.id)
    assert.equal(stored.sessionWindows['isolation-panel-b'], winB.id)

    const openedA = /^opened tab (\d+)/.exec(
      await bridge.request('tabs.new', { url: `${A}/docs.html`, active: false }, { sessionID: 'isolation-panel-a' }),
    )
    const openedB = /^opened tab (\d+)/.exec(
      await bridge.request('tabs.new', { url: `${B}/docs.html`, active: false }, { sessionID: 'isolation-panel-b' }),
    )
    assert.ok(openedA && openedB)
    const [tabA, tabB] = await evalSw(
      `Promise.all([chrome.tabs.get(${Number(openedA[1])}), chrome.tabs.get(${Number(openedB[1])})])`,
    )
    assert.equal(tabA.windowId, winA.id, 'panel A new tab must land in window A')
    assert.equal(tabB.windowId, winB.id, 'panel B new tab must land in window B')

    const crossed = await sendFromPanel(helperAttachB.sessionId, 'session.forget', { sessionID: 'isolation-panel-a' })
    assert.deepEqual(crossed, { ok: true, result: false })
    assert.equal((await evalSw(`chrome.storage.session.get(null)`)).sessionWindows['isolation-panel-a'], winA.id)
  })

  await test('cross-window tab targets are refused without touching the other window', async () => {
    const tabsB = await evalSw(`chrome.windows.get(${winB.id}, { populate: true })`)
    const targetB = tabsB.tabs.find((tab) => String(tab.url).includes(`${B}/docs.html`))
    assert.ok(targetB, 'window B fixture tab missing')
    const before = await evalSw(
      `Promise.all([chrome.tabs.get(${targetB.id}), chrome.windows.get(${winB.id}, { populate: true })])`,
    )
    for (const [method, params] of [
      ['snapshot', { tab_id: targetB.id, include_console: false }],
      ['click', { tab_id: targetB.id, selector: 'body' }],
      ['navigate', { tab_id: targetB.id, url: `${A}/docs.html` }],
      ['tabs.close', { tab_id: targetB.id }],
      ['tabs.activate', { tab_id: targetB.id }],
    ]) {
      await assert.rejects(apiA(method, params), /another Chrome window/)
    }
    const after = await evalSw(
      `Promise.all([chrome.tabs.get(${targetB.id}), chrome.windows.get(${winB.id}, { populate: true })])`,
    )
    assert.equal(after[0].url, before[0].url)
    assert.equal(after[0].active, before[0].active)
    assert.equal(after[1].tabs.length, before[1].tabs.length)
  })

  await test('a live window keeps ownership of its session', async () => {
    assert.deepEqual(await bindWindow(winA.id, 'isolation-b'), { ok: true, result: false })
    let stored = await evalSw(`chrome.storage.session.get(null)`)
    assert.equal(stored.sessionWindows['isolation-b'], winB.id)

    // Another window cannot unbind the session either; releasing it would let
    // window A steal a session that window B still owns.
    assert.deepEqual(await sendInternal(winA.id, 'session.forget', { sessionID: 'isolation-b' }), {
      ok: true,
      result: false,
    })
    stored = await evalSw(`chrome.storage.session.get(null)`)
    assert.equal(stored.sessionWindows['isolation-b'], winB.id)
    assert.equal(stored.windowSessions[String(winB.id)], 'isolation-b')
  })

  await test('unbound sessions get a dedicated automation window, not a user window', async () => {
    const beforeA = await evalSw(`chrome.windows.get(${winA.id}, { populate: true }).then((w) => w.tabs.length)`)
    const beforeB = await evalSw(`chrome.windows.get(${winB.id}, { populate: true }).then((w) => w.tabs.length)`)
    const beforeWindows = new Set(
      (await evalSw(`chrome.windows.getAll()`)).map((win) => win.id),
    )
    const list = await bridge.request('tabs.list', {}, { sessionID: 'isolation-unbound' })
    assert.match(list, /about:blank/)
    let stored = await evalSw(`chrome.storage.session.get(null)`)
    const automationId = stored.sessionWindows['isolation-unbound']
    assert.ok(Number.isInteger(automationId), 'unbound session should be bound to an automation window')
    assert.ok(automationId !== winA.id && automationId !== winB.id)
    assert.ok(!beforeWindows.has(automationId), 'unbound session should create a new window')
    // A user window cannot steal or unbind a session owned by its automation window.
    assert.deepEqual(await bindWindow(winA.id, 'isolation-unbound'), { ok: true, result: false })
    stored = await evalSw(`chrome.storage.session.get(null)`)
    assert.equal(stored.sessionWindows['isolation-unbound'], automationId)
    const afterA = await evalSw(`chrome.windows.get(${winA.id}, { populate: true }).then((w) => w.tabs.length)`)
    const afterB = await evalSw(`chrome.windows.get(${winB.id}, { populate: true }).then((w) => w.tabs.length)`)
    assert.equal(afterA, beforeA)
    assert.equal(afterB, beforeB)
    bridge.notify({ type: 'agent-state', state: 'idle', sessionID: 'isolation-unbound' })
  })

  await test('agent.reveal never activates or focuses a tab that moved to another window', async () => {
    const tabsA = await evalSw(`chrome.windows.get(${winA.id}, { populate: true })`)
    const basicTab = tabsA.tabs.find((tab) => String(tab.url).includes(`${A}/basic.html`))
    assert.ok(basicTab, 'window A fixture tab missing')
    await apiA('snapshot', { tab_id: basicTab.id, include_console: false })

    const revealed = await sendInternal(winA.id, 'agent.reveal', {})
    assert.equal(revealed.ok, true)
    assert.match(String(revealed.result), new RegExp(`^revealed tab ${basicTab.id}:`))

    const tabsB = await evalSw(`chrome.windows.get(${winB.id}, { populate: true })`)
    const targetB = tabsB.tabs.find((tab) => String(tab.url).includes(`${B}/docs.html`))
    assert.ok(targetB)
    await evalSw(`chrome.tabs.move(${basicTab.id}, { windowId: ${winB.id}, index: -1 })`)
    await evalSw(`chrome.tabs.update(${targetB.id}, { active: true })`)
    await evalSw(`chrome.windows.update(${winA.id}, { focused: true })`)
    await sleep(350)
    // Once moved, the tab is outside window A: session A cannot drive it and
    // the old window must forget its working-tab halo state.
    await assert.rejects(
      apiA('snapshot', { tab_id: basicTab.id, include_console: false }),
      /another Chrome window/,
    )
    const focusBefore = await evalSw(`chrome.windows.getLastFocused().then((w) => w.id)`)
    assert.equal(focusBefore, winA.id)

    const rejected = await sendInternal(winA.id, 'agent.reveal', {})
    assert.equal(rejected.ok, false)
    assert.match(String(rejected.error), /agent|tab|window/i)
    await sleep(250)
    const [moved, bActive, focusAfter] = await evalSw(
      `Promise.all([
        chrome.tabs.get(${basicTab.id}),
        chrome.tabs.get(${targetB.id}),
        chrome.windows.getLastFocused().then((w) => w.id),
      ])`,
    )
    assert.equal(moved.windowId, winB.id)
    assert.equal(moved.active, false, 'revealed tab from another window must not be activated')
    assert.equal(bActive.active, true, 'window B active tab must not change')
    assert.equal(focusAfter, winA.id, 'agent.reveal must not focus the other Chrome window')
  })
} finally {
  try {
    conn?.close()
  } catch {
    /* ignore */
  }
  await chrome.close()
  await bridge.close()
  await fixtures.close?.()
}

if (failures.length > 0) {
  console.error(`${failures.length} window-isolation test(s) failed: ${failures.join(', ')}`)
  process.exitCode = 1
} else {
  console.log(`${passed} window-isolation tests passed`)
}

