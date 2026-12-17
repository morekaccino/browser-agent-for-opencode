/** Launch Chrome for Testing with the unpacked extension for e2e tests. */
import { spawn } from 'node:child_process'
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { homedir, tmpdir } from 'node:os'
import { join } from 'node:path'
import { connectWs } from '../../mcp/lib/ws.mjs'

export function findChrome() {
  const candidates = []
  if (process.env.CHROME_PATH) candidates.push(process.env.CHROME_PATH)
  if (process.platform === 'win32') {
    candidates.push(
      join(process.env.LOCALAPPDATA || join(homedir(), 'AppData', 'Local'), 'chrome-for-testing', 'chrome-win64', 'chrome.exe'),
      join(process.env.ProgramFiles || 'C:\\Program Files', 'Google', 'Chrome', 'Application', 'chrome.exe'),
    )
  }
  return candidates.find((candidate) => existsSync(candidate)) ?? null
}

async function waitForDevToolsPort(profileDir, timeoutMs = 20000) {
  const file = join(profileDir, 'DevToolsActivePort')
  const started = Date.now()
  while (Date.now() - started < timeoutMs) {
    try {
      const text = readFileSync(file, 'utf8').trim().split(/\r?\n/)
      const port = Number(text[0])
      if (Number.isInteger(port) && port > 0) return { port, wsPath: text[1] ?? '' }
    } catch {
      /* not written yet */
    }
    await new Promise((resolve) => setTimeout(resolve, 100))
  }
  throw new Error('Chrome did not write DevToolsActivePort in time')
}

async function waitForJsonList(port, timeoutMs = 10000) {
  const started = Date.now()
  let lastError = null
  while (Date.now() - started < timeoutMs) {
    try {
      const response = await fetch(`http://127.0.0.1:${port}/json/list`, { signal: AbortSignal.timeout(2000) })
      if (response.ok) return await response.json()
    } catch (error) {
      lastError = error
    }
    await new Promise((resolve) => setTimeout(resolve, 150))
  }
  throw new Error(`could not list DevTools targets: ${lastError instanceof Error ? lastError.message : lastError}`)
}

export async function launchExtensionChrome({ extensionSource, mockBridgePort }) {
  const chrome = findChrome()
  if (!chrome) throw new Error('Chrome not found — put Chrome for Testing in %LOCALAPPDATA%\\chrome-for-testing or set CHROME_PATH')
  if (!existsSync(join(extensionSource, 'manifest.json'))) throw new Error(`extension build not found at ${extensionSource}`)

  const profileDir = mkdtempSync(join(tmpdir(), 'ocb-e2e-profile-'))
  const extensionDir = join(profileDir, 'ext-copy')
  cpSync(extensionSource, extensionDir, { recursive: true })
  const args = [
    `--user-data-dir=${profileDir}`,
    `--load-extension=${extensionDir}`,
    `--disable-extensions-except=${extensionDir}`,
    '--remote-debugging-port=0',
    '--no-first-run',
    '--no-default-browser-check',
    '--disable-background-timer-throttling',
    '--disable-renderer-backgrounding',
    '--disable-backgrounding-occluded-windows',
    '--disable-features=CalculateNativeWinOcclusion',
    '--window-size=1200,860',
    'about:blank',
  ]
  const proc = spawn(chrome, args, { stdio: 'ignore' })
  proc.on('error', () => {})
  let info
  try {
    info = await waitForDevToolsPort(profileDir)
  } catch (error) {
    try {
      proc.kill()
    } catch {
      /* ignore */
    }
    throw error
  }

  // Find the extension service worker and point it at the test bridge port.
  // Chrome for Testing also reports built-in extension service workers, so
  // probe each one until chrome.storage is ours.
  let extensionId = ''
  const started = Date.now()
  let configured = false
  while (Date.now() - started < 25000 && !configured) {
    const targets = await waitForJsonList(info.port, 5000).catch(() => [])
    const workers = targets.filter((target) => target.type === 'service_worker' && /^chrome-extension:\/\//.test(target.url))
    for (const worker of workers) {
      if (configured) break
      try {
        const wsUrl = worker.webSocketDebuggerUrl.replace(/^ws:\/\/([^/]+)/, 'ws://$1')
        const conn = await connectWs(wsUrl)
        const expression =
          `(async () => { try { if (!chrome.storage || !chrome.storage.local) return 'no-storage'; ` +
          `await chrome.storage.local.set({ bridgePort: ${Number(mockBridgePort)}, bridgeToken: '' }); return 'port-set' } catch (error) { return 'err:' + error.message } })()`
        const result = await new Promise((resolve, reject) => {
          const timer = setTimeout(() => reject(new Error('service worker evaluate timed out')), 5000)
          conn.on('message', (text) => {
            const msg = JSON.parse(text)
            if (msg.id === 1) {
              clearTimeout(timer)
              resolve(msg)
            }
          })
          conn.send(JSON.stringify({ id: 1, method: 'Runtime.evaluate', params: { expression, awaitPromise: true, returnByValue: true } }))
        })
        conn.close()
        if (result?.result?.result?.value === 'port-set') {
          configured = true
          extensionId = /^chrome-extension:\/\/([^/]+)\//.exec(worker.url)?.[1] ?? ''
        }
      } catch {
        /* not our extension or worker unavailable */
      }
    }
    if (!configured) await new Promise((resolve) => setTimeout(resolve, 250))
  }
  if (!configured) {
    proc.kill()
    throw new Error('could not configure the extension service worker with the test bridge port')
  }

  return {
    port: info.port,
    extensionId,
    profileDir,
    async close() {
      try {
        proc.kill()
      } catch {
        /* ignore */
      }
      await new Promise((resolve) => setTimeout(resolve, 500))
      try {
        rmSync(profileDir, { recursive: true, force: true, maxRetries: 3 })
      } catch {
        /* profile cleanup is best effort */
      }
    },
  }
}

export async function launchRemoteChrome() {
  const chrome = findChrome()
  const profileDir = mkdtempSync(join(tmpdir(), 'ocb-e2e-remote-'))
  const args = [
    `--user-data-dir=${profileDir}`,
    '--remote-debugging-port=0',
    '--remote-allow-origins=*',
    '--headless=new',
    '--disable-background-timer-throttling',
    '--disable-renderer-backgrounding',
    '--disable-backgrounding-occluded-windows',
    '--disable-features=CalculateNativeWinOcclusion',
    '--no-first-run',
    '--no-default-browser-check',
    '--window-size=1000,800',
    'about:blank',
  ]
  const proc = spawn(chrome, args, { stdio: 'ignore' })
  proc.on('error', () => {})
  const info = await waitForDevToolsPort(profileDir)
  return {
    port: info.port,
    cdpUrl: `http://127.0.0.1:${info.port}`,
    async close() {
      try {
        proc.kill()
      } catch {
        /* ignore */
      }
      await new Promise((resolve) => setTimeout(resolve, 500))
      try {
        rmSync(profileDir, { recursive: true, force: true, maxRetries: 3 })
      } catch {
        /* best effort */
      }
    },
  }
}
