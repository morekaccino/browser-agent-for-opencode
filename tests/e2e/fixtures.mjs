/** Local fixture websites for the end-to-end tests (two origins on loopback). */
import http from 'node:http'

function send(res, status, body, headers = {}) {
  res.writeHead(status, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store', ...headers })
  res.end(body)
}

function json(res, status, value) {
  send(res, status, JSON.stringify(value), { 'Content-Type': 'application/json' })
}

const basicHtml = `<!doctype html><html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><title>E2E Basic Page</title></head><body>
<main>
<h1>E2E Basic Page</h1>
<p>Status: <span id="counter">ready</span></p>
<form onsubmit="event.preventDefault(); document.getElementById('status').textContent='submitted'">
  <label for="email">Email</label><input id="email" type="email" value="first@example.test" aria-label="Email">
  <label for="password">Password</label><input id="password" type="password" value="s3cr3t-value" aria-label="Password">
  <label><input id="agree" type="checkbox" aria-label="Agree"> Agree</label>
  <label for="color">Color</label>
  <select id="color" aria-label="Color"><option value="r">Red</option><option value="b" selected>Blue</option><option value="g">Green</option></select>
  <button id="save" type="button" onclick="document.getElementById('status').textContent='saved'">Save</button>
  <button id="submit-btn" type="submit">Submit</button>
</form>
<a href="/docs.html" id="docs-link">Docs</a>
<p id="status">idle</p>
<ul><li>Item one</li><li>Item two</li></ul>
</main>
<footer>footer text</footer>
</body></html>`

const docsHtml = `<!doctype html><html><head><title>E2E Docs</title></head><body><main><h1>E2E Docs</h1><p>Documentation page.</p></main></body></html>`

function modernHtml(portB) {
  return `<!doctype html><html><head><meta charset="utf-8"><title>E2E Modern</title></head><body>
<main>
<h1>Modern Page</h1>
<button id="light-btn" onclick="document.getElementById('light-out').textContent='light-clicked'">Light Button</button>
<p id="light-out"></p>
<div id="shadow-host"></div>
<iframe id="same-frame" title="Same Frame" src="/same-child.html"></iframe>
<iframe id="cross-frame" title="Cross Frame" src="http://127.0.0.1:${portB}/cross-child.html"></iframe>
</main>
<script>
const host = document.getElementById('shadow-host')
const root = host.attachShadow({ mode: 'open' })
root.innerHTML = '<div><button id="shadow-btn">Shadow Action</button><input id="shadow-input" aria-label="Shadow Input" /><p id="shadow-out"></p></div>'
root.getElementById('shadow-btn').addEventListener('click', () => {
  root.getElementById('shadow-out').textContent = 'shadow-clicked'
  document.getElementById('light-out').textContent = 'from-shadow'
})
</script></body></html>`
}

const sameChildHtml = `<!doctype html><html><head><title>Same Child</title></head><body>
<button id="frame-btn" onclick="document.getElementById('frame-out').textContent='frame-clicked'">Frame Button</button>
<input id="frame-input" aria-label="Frame Input" />
<p id="frame-out">frame-idle</p>
</body></html>`

const crossChildHtml = `<!doctype html><html><head><title>Cross Child</title></head><body><button id="cross-btn">Cross Button</button></body></html>`

const dialogsHtml = `<!doctype html><html><head><title>E2E Dialogs</title></head><body><main>
<h1>E2E Dialogs</h1>
<button id="alert-btn" onclick="alert('Heads up'); document.getElementById('dialog-out').textContent='alert-done'">Ask Alert</button>
<button id="confirm-btn" onclick="document.getElementById('dialog-out').textContent = confirm('Proceed?') ? 'confirmed' : 'declined'">Ask Confirm</button>
<button id="prompt-btn" onclick="document.getElementById('dialog-out').textContent = String(prompt('Your name?', 'Anon'))">Ask Prompt</button>
<p id="dialog-out">idle</p>
</main></body></html>`

const networkHtml = `<!doctype html><html><head><title>E2E Network</title></head><body><main>
<h1>E2E Network</h1>
<button id="load-data">Load Data</button>
<button id="fail-req">Fail Request</button>
<button id="xhr-req">Load XHR</button>
<button id="log-console">Log Console</button>
<button id="throw-error">Throw Error</button>
<p id="net-out">idle</p>
</main>
<script>
const out = document.getElementById('net-out')
document.getElementById('load-data').addEventListener('click', () => {
  out.textContent = 'loading'
  fetch('/api/items').then((r) => r.json()).then((j) => { out.textContent = 'items:' + j.items.join(',') })
})
document.getElementById('fail-req').addEventListener('click', () => {
  fetch('/api/missing').then((r) => r.json().catch(() => ({}))).then((j) => { out.textContent = 'missing:' + (j.error || 'none') })
})
document.getElementById('xhr-req').addEventListener('click', () => {
  const xhr = new XMLHttpRequest()
  xhr.open('GET', '/api/xhr')
  xhr.onload = () => { out.textContent = 'xhr:' + xhr.responseText }
  xhr.send()
})
document.getElementById('log-console').addEventListener('click', () => {
  console.log('e2e-log', { a: 1 })
  console.warn('e2e-warn')
  out.textContent = 'logged'
})
document.getElementById('throw-error').addEventListener('click', () => {
  setTimeout(() => { throw new Error('e2e-uncaught') }, 0)
  out.textContent = 'thrown'
})
</script></body></html>`

const dragHtml = `<!doctype html><html><head><title>E2E Drag</title></head><body><main>
<h1>Drag Page</h1>
<ul id="list"><li id="item-alpha" draggable="true">Alpha</li><li id="item-beta" draggable="true">Beta</li></ul>
<div id="dropzone" style="min-height:60px;border:1px solid #333;padding:8px">Drop here</div>
<p id="drag-out">idle</p>
</main>
<script>
const list = document.getElementById('list')
let dragged = null
for (const li of list.querySelectorAll('li')) {
  li.addEventListener('dragstart', (e) => { dragged = li.id; e.dataTransfer.setData('text/plain', li.id); e.dataTransfer.effectAllowed = 'move' })
}
const zone = document.getElementById('dropzone')
zone.addEventListener('dragover', (e) => { e.preventDefault() })
zone.addEventListener('drop', (e) => {
  e.preventDefault()
  const id = e.dataTransfer.getData('text/plain') || dragged
  const li = document.getElementById(id)
  if (li) zone.appendChild(li)
  document.getElementById('drag-out').textContent = 'dropped:' + id
})
</script></body></html>`

const modifiersHtml = `<!doctype html><html><head><title>E2E Modifiers</title></head><body><main>
<h1>Modifiers</h1>
<input id="keys" aria-label="Keys" />
<p id="key-out">none</p>
<button id="shift-btn" type="button">Shift Click</button>
<p id="click-out">idle</p>
<a id="link-ctrl" href="/docs.html">Ctrl Link</a>
</main>
<script>
const input = document.getElementById('keys')
input.addEventListener('keydown', (e) => {
  document.getElementById('key-out').textContent = e.key + '|' + e.ctrlKey + '|' + e.shiftKey
})
document.getElementById('shift-btn').addEventListener('click', (e) => {
  document.getElementById('click-out').textContent = 'shift:' + e.shiftKey
})
</script></body></html>`

const storageHtml = `<!doctype html><html><head><title>E2E Storage</title></head><body><main><h1>Storage Page</h1><p id="store-out">idle</p></main>
<script>
localStorage.setItem('theme', 'dark')
localStorage.setItem('token', 'abc123')
sessionStorage.setItem('step', '1')
</script></body></html>`

const uploadHtml = `<!doctype html><html><head><title>E2E Upload</title></head><body><main><h1>Upload Page</h1>
<input id="file" type="file" aria-label="Upload File" onchange="document.getElementById('upload-out').textContent='chosen:'+this.files.length+':'+this.files[0].name" />
<p id="upload-out">idle</p></main></body></html>`

const longHtml = `<!doctype html><html><head><title>E2E Long Document</title><style>body{font-family:sans-serif}.block{height:240px;padding:16px;border-bottom:1px solid #ddd}</style></head><body>
<h1>E2E Long Document</h1>
${Array.from({ length: 10 }, (_, index) => `<div class="block" style="background:hsl(${index * 36},70%,85%)"><h2>Section ${index + 1}</h2><p>Paragraph text for section ${index + 1}. ${'More words here. '.repeat(6)}</p><button>Button ${index + 1}</button></div>`).join('\n')}
</body></html>`

export async function startFixtures() {
  let portA = 0
  let portB = 0

  const serverB = http.createServer((req, res) => {
    const url = new URL(req.url ?? '/', 'http://127.0.0.1')
    if (url.pathname === '/cross-child.html') return send(res, 200, crossChildHtml)
    return send(res, 404, 'not found', { 'Content-Type': 'text/plain' })
  })
  await new Promise((resolve) => serverB.listen(0, '127.0.0.1', resolve))
  portB = serverB.address().port

  const serverA = http.createServer((req, res) => {
    const url = new URL(req.url ?? '/', 'http://127.0.0.1')
    switch (url.pathname) {
      case '/basic.html':
        return send(res, 200, basicHtml)
      case '/docs.html':
        return send(res, 200, docsHtml)
      case '/modern.html':
        return send(res, 200, modernHtml(portB))
      case '/same-child.html':
        return send(res, 200, sameChildHtml)
      case '/dialogs.html':
        return send(res, 200, dialogsHtml)
      case '/network.html':
        return send(res, 200, networkHtml)
      case '/drag.html':
        return send(res, 200, dragHtml)
      case '/modifiers.html':
        return send(res, 200, modifiersHtml)
      case '/storage.html':
        return send(res, 200, storageHtml, { 'Set-Cookie': 'e2e_cookie=secretvalue; Path=/; SameSite=Lax' })
      case '/upload.html':
        return send(res, 200, uploadHtml)
      case '/long.html':
        return send(res, 200, longHtml)
      case '/api/items':
        return json(res, 200, { items: [1, 2, 3] })
      case '/api/missing':
        return json(res, 404, { error: 'not found' })
      case '/api/xhr':
        return send(res, 200, 'xhr-ok', { 'Content-Type': 'text/plain' })
      default:
        return send(res, 404, 'not found', { 'Content-Type': 'text/plain' })
    }
  })
  await new Promise((resolve) => serverA.listen(0, '127.0.0.1', resolve))
  portA = serverA.address().port

  return {
    originA: `http://127.0.0.1:${portA}`,
    originB: `http://127.0.0.1:${portB}`,
    portA,
    portB,
    close: async () => {
      await Promise.all([
        new Promise((resolve) => serverA.close(resolve)),
        new Promise((resolve) => serverB.close(resolve)),
      ])
    },
  }
}
