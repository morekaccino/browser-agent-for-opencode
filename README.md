# Browser Agent for opencode

A Chrome side panel that connects your browser to a real [opencode](https://opencode.ai) V2 agent running on your computer. Ask it to look at the page, click, type, navigate, read the console, take a screenshot, or run a scheduled browser task — while you keep browsing in the same tabs.

This is an independent community project. It is **not affiliated with, endorsed by, or sponsored by** Anomaly Innovations, Inc., the opencode project, or Google. opencode and Chrome are trademarks of their respective owners.

[![Chat in the side panel](store/screenshots/01-chat.png)](store/screenshots/01-chat.png)

## What it does

| Tool | What it does |
| --- | --- |
| `browser_snapshot` | URL, title, console tail, recent dialogs, and an element tree with `[ref=eN]` handles. Modes: `full`, compact `roles`, and `diff` (changes since the last snapshot). Includes shadow DOM and same-origin iframes |
| `browser_find` | Find visible elements by text and/or role and return refs without dumping the page |
| `browser_click` / `browser_hover` | Click or hover by ref, CSS selector, or visible text. `modifiers` (e.g. `["Control"]`) use real mouse events; dialogs obey `dialog_policy` |
| `browser_drag` | Drag with a real mouse event (HTML5 drag-and-drop) by ref/selector/text or `x, y` |
| `browser_type` | Type into inputs, textareas, and contenteditable elements |
| `browser_press` | Send keys (Enter, Tab, arrows, …) or combos like `Control+A` / `modifiers: ["Shift"]`; `real: true` uses OS-level events |
| `browser_select` | Choose an option in a `<select>` |
| `browser_scroll` | Scroll the page or bring an element into view |
| `browser_wait_for` | Wait for text, a selector, or a ref to appear |
| `browser_navigate` | Open a URL, or go back / forward / reload |
| `browser_tabs` | List, create, close, activate, or release tabs. Tabs opened by a session are owned by it until released |
| `browser_upload` | Attach local files to a file input |
| `browser_downloads` | List recent downloads and their local paths |
| `browser_console` | Read console output, clear it, or evaluate JavaScript through Chrome's debugger API |
| `browser_js` | Run JavaScript in the page (last expression, top-level `await`/`return`, `args`) or a saved helper from `.opencode/browser-helpers/` |
| `browser_network` | Recent fetch/XHR requests with status, timing, errors, and captured response bodies (debugger-free hook) |
| `browser_storage` | List or clear cookies and local/session storage for a tab. Values are hidden unless `include_values` is set |
| `browser_screenshot` | Save a PNG to `.opencode-screenshots/`; `annotate: true` overlays ref labels (set-of-marks) |
| `browser_pdf` | Print a tab to PDF in `.opencode-exports/` |
| `browser_device` | Emulate a viewport (width, height, mobile, device scale factor) and reset it |

Every browser tool works from any opencode session — panel, TUI, or `opencode run` — because the tools live in the opencode plugin, not in the extension. Multiple opencode processes are fine: the first binds the bridge port, later ones join through it.

Each side panel is bound to its Chrome window. Browser tools for that session stay in that window: tab lists, snapshots, screenshots, new tabs, and the working-tab halo are all window-scoped. "Follow the agent" is per window too, so it never moves another window's view. A second side panel gets its own session and its own window context. Sessions with no side panel (scheduled workflows, desktop-app sessions) get a dedicated automation window instead of acting on the window you are using. A session stays owned by its Chrome window while that window is open: another window cannot select, rebind, or unbind it, and a tab moved to another window stops being the agent's tab there. After that window closes, the session can attach to another window. When a remote CDP browser is configured it is a separate, single logical browser shared by sessions using that backend; local Chrome window isolation applies to the extension's own Chrome windows. Each panel resolves its host window when an action runs, so focus changes never reuse a cached window id.

Browser-wide data tools (`browser_downloads` and cookie operations by URL, which Chrome stores per profile rather than per window) are not window-scoped.

Routine browsing stays quiet: the working-tab halo is an overlay, the extension does not move your tabs into groups just to highlight them, viewport screenshots use Chrome's normal capture API, and normal input is debugger-free. The yellow debugging bar appears only for explicit DevTools-level actions (JavaScript execution, uploads, full-page screenshots, iframe scans, coordinate input, `real:true` input, or the Debugger console engine).

## Requirements

- **Node.js 20+** for the build and helper scripts (users installing from the Chrome Web Store do not need Node).
- **opencode V2** installed and running on the same computer.
- **Chrome 114+**.
- At least one model provider configured in opencode.

## Quick start (users)

1. Install **Browser Agent for opencode** from the Chrome Web Store when the listing is live. For a local build, load `extension/.output/chrome-mv3` unpacked.
2. Click the toolbar icon to open the side panel.
3. If the bridge is offline, the setup screen offers **Download bridge plugin**. Put `browser-bridge.js` in:
   - Windows: `%USERPROFILE%\.config\opencode\plugins\`
   - macOS/Linux: `~/.config/opencode/plugins/`
4. Restart opencode: `opencode service restart`.
5. Click **reconnect bridge** in the side panel. Both status dots should turn green.
6. Read the first-run privacy screen. Choose whether to include page context, then start a session.

The bridge creates `~/.config/opencode/browser-bridge.json` on first run and remembers the first Chrome extension that pairs with it. Other extensions need the bridge token. To reset pairing, remove `allowedExtensionIds` from that file, restart opencode, and reconnect.

Full setup and troubleshooting: <https://morekaccino.github.io/browser-agent-for-opencode/setup.html>

## How it works

```
┌───────────────────────────┐
│ side panel (React)        │  chat UI, streams opencode events (HTTP + SSE)
└─────────────┬─────────────┘
              │ @opencode/client (V2 API)
┌─────────────▼─────────────┐
│ opencode V2 service       │  the agent (models, tools, permissions, sessions)
└─────────────┬─────────────┘
              │ browser_* custom tools (ctx.tool.transform)
┌─────────────▼─────────────┐
│ opencode plugin           │  plugin/browser-bridge.ts
│ ws://127.0.0.1:8767       │  WebSocket bridge (loopback, paired by extension ID)
└─────────────┬─────────────┘
              │ outbound WebSocket
┌─────────────▼─────────────┐
│ Chrome extension (MV3)    │  service worker routes requests
│  ├─ content script        │  page snapshots ([ref=eN]) + click/type/scroll
│  ├─ MAIN-world hook       │  console capture without DevTools
│  └─ chrome.debugger       │  console exec, screenshots, iframe input, uploads
└───────────────────────────┘
```

## Scheduled workflows

A workflow is one self-contained instruction that runs on a schedule — for example: *“Open the project dashboard, check for failed builds or new issues, and summarize what needs attention.”* The runner lives in the extension service worker, so it keeps working when the side panel is closed.

- **Read-only by default.** Read-only runs block native form submissions, send/post-style controls, file uploads, and JavaScript execution; the agent is also told not to submit, send, post, or purchase. Because pages can implement actions in JavaScript, treat this as a guardrail rather than a sandbox — review the instructions and use trusted accounts. Enable **Allow submissions and messages** on the workflow only when those actions are intended.
- **Requirements at fire time:** Chrome running, opencode V2 running, and the browser bridge connected. If the service is briefly unavailable, the run retries for up to 10 minutes, then fails with a clear reason.
- **Missed runs are skipped only when Chrome was closed.** If Chrome was closed at the scheduled time, the next launch records a *Missed* entry and advances to the next occurrence. If Chrome stays open but the alarm is late (sleep, clock change, busy browser), the run starts as soon as the scheduler ticks. Missed, skipped, and failed-to-start runs send a notification and keep the scheduled time and reason in run history.
- **Unattended runs cannot ask questions.** V2 forms/questions are auto-cancelled. Permission prompts are auto-approved by default; turn that off per workflow if you want to approve actions manually.
- **Runs are serialized.** One workflow runs at a time so two tasks cannot fight over tabs. Manual runs queue behind the active one. The 10-minute start retry window applies after a queued run reaches the front of the queue, not while it waits behind an active run.
- **Chat-created workflows are drafts.** The agent can use `workflow_list` / `workflow_create` / `workflow_update`; drafts stay disabled until you review and enable them.
- **Full agency means full responsibility.** A workflow can do anything you can do in the browser with the prompt you write. Treat web content as untrusted and review drafts before enabling them.

## Agent helpers and skill

`browser_js` runs JavaScript in the page with the value of the last expression, or an explicit top-level `return`, returned as readable JSON or text. Top-level `await` works. Reusable snippets go in `.opencode/browser-helpers/<name>.js` in the project directory and are called with `browser_js helper="<name>"` (optionally with `args`). The bridge plugin installer also copies the agent skill to `~/.config/opencode/skills/browser/SKILL.md` so opencode sessions know the ref workflow, snapshot modes, helpers, and safety rules.

## MCP server

`mcp/browser-bridge-mcp.mjs` exposes the same tools over MCP stdio for Claude Code, Codex, Cursor, and other MCP clients. Tool calls are executed by the live opencode plugin, so screenshot/PDF saving, helpers, and tab ownership behave the same. It needs the bridge plugin running in opencode and reads the port/token from `~/.config/opencode/browser-bridge.json` (override with `BROWSER_BRIDGE_CONFIG`; set `BROWSER_BRIDGE_SESSION` to share one browser session between runs).

```json
{
  "mcpServers": {
    "browser-bridge": {
      "command": "node",
      "args": ["C:/path/to/opencode-extension/mcp/browser-bridge-mcp.mjs"]
    }
  }
}
```

Each MCP process gets its own Chrome automation window unless `BROWSER_BRIDGE_SESSION` is set. After plugin changes, run `npm run mcp:manifest` to refresh `mcp/tools.generated.json`.

## Remote Chrome over CDP

Set `cdpUrl` in `~/.config/opencode/browser-bridge.json` to drive another Chrome instead of local Chrome:

```json
{ "token": "…", "port": 8767, "cdpUrl": "http://127.0.0.1:9222" }
```

Start that Chrome with `--remote-debugging-port=9222 --remote-allow-origins=*` (or run headless in Docker/on a VPS). The plugin forwards the URL to the extension, which connects over the DevTools protocol and serves `browser_*` tools from a second backend: snapshots, `find`, `js`, network/console capture over CDP, dialogs, storage, PDF, screenshots, device emulation, and uploads (paths must exist on the remote machine). Workflows keep running locally because the scheduler lives in the extension. Local Chrome window isolation does not apply to this remote browser; it is one shared logical window, separate from the extension's Chrome windows. Remove `cdpUrl` (or set it empty) to return to local Chrome. The remote Chrome must allow the extension origin, hence `--remote-allow-origins=*`.

## Tests

```bash
npm run compile     # typecheck extension + plugin
npm run test        # vitest unit tests
npm run test:e2e    # real Chrome for Testing + built extension + remote CDP
npm run check       # compile, unit tests, MCP manifest freshness
```

`npm run e2e` first builds the extension, then launches a dedicated Chrome for Testing profile with the extension loaded (put it in `%LOCALAPPDATA%\chrome-for-testing` or set `CHROME_PATH`), plus a second Chrome instance without the extension for the remote-CDP tests. The end-to-end suite covers local features against fixture websites and the same features through remote CDP.

## Console engines

- **hook** (default): captures `console.*`, uncaught errors, and promise rejections from page load without Chrome warnings. Normal page snapshots, clicks, typing, scrolling, navigation, synthetic key/hover events, and viewport screenshots stay debugger-free. `browser_console` exec, full-page screenshots, file uploads, iframe scans, coordinate input, and `real:true` key/pointer input briefly attach the debugger (a yellow banner may appear), then detach.
- **debugger**: keeps Chrome's debugger attached for DevTools-grade fidelity, including browser-level errors and logs from before injection. Chrome shows a yellow “debugging” banner and DevTools cannot be open on that tab while attached.

Agent-supplied JavaScript is **only** executed through `chrome.debugger` → `Runtime.evaluate`. The extension contains no `eval()` or `new Function()`.

## Privacy and permissions

The developer operates no server and receives no page data. The extension sends the context you ask it to work on to the opencode service on your computer; opencode then sends it to the AI model provider you configured. See the [privacy policy](https://morekaccino.github.io/browser-agent-for-opencode/privacy.html).

The extension asks for:

- `storage` — settings, workflows, run history, local connection credentials.
- `tabs` — open-tab context and tab management.
- `scripting` — packaged content scripts and page actions.
- `debugger` — console exec, screenshots, PDF export, uploads, modified/coordinate input, drag, device emulation.
- `sidePanel` — the main UI.
- `alarms` — workflow schedules and bridge retries.
- `downloads` — list recent downloads when asked.
- `notifications` — workflow completion/failure notices and chat-finished notices.
- `cookies` — list or clear cookies for the current site when asked (values hidden by default).
- `<all_urls>` — the user can ask the agent to work on any site.

Full justifications: [`store/permissions.md`](store/permissions.md).

## Development

```bash
npm install --prefix extension
npm run compile
npm run build
```

The production build is written to `extension/.output/chrome-mv3`.

### Design fidelity

The side panel mirrors opencode's UI and UX. Read the upstream source before changing visual UI:

- `packages/ui` for design tokens, component CSS, and icons.
- `packages/desktop/crates/session-view` for the transcript, composer, timeline, and status labels.
- `packages/tui/src/routes/session` for TUI behavior and command semantics.

`extension/entrypoints/sidepanel/design/tokens.css` mirrors `packages/ui` color and theme tokens; `design/fonts.css` loads Inter and opencode's OpenMono code font. Use the `mohamad-taste` skill when upstream source does not settle a decision.

Install the bridge plugin for local development:

```bash
npm run install-plugin
```

Then restart opencode (`opencode service restart`) and load the extension from `chrome://extensions` → Developer mode → Load unpacked.

Useful scripts:

```bash
npm run browser   # launch a dedicated Chrome profile with the build
npm run status    # print local opencode URL/password and bridge token
npm run audit     # palette contrast audit
```

### Building the store package

```bash
npm run store:package
```

This builds the extension, vendors the bridge plugin into the package, creates
the Chrome Web Store zip, scans for secrets and forbidden files, and writes:

- `store/browser-agent-for-opencode-0.3.0-chrome.zip`
- `store/SHA256SUMS.txt`

The verifier also checks that the zip contains `manifest.json` at its root and
no source maps, `.env` files, keys, or personal paths. Store listing copy,
permission justifications, privacy text, screenshots, and reviewer instructions
live in [`store/`](store/).

### Project layout

```
extension/    WXT + React MV3 extension (side panel, content scripts, SW)
  lib/        page actions, bridge client, debugger, workflows, remote CDP backend
  public/     icons, setup plugin, privacy page assets
  tests/      vitest unit tests
plugin/       opencode V2 plugin: browser + workflow tools, WebSocket bridge, MCP tool-call handler
mcp/          MCP stdio shim + generated tool manifest
skills/       agent skill copied by the plugin installer
scripts/      installer, dev server, browser launcher, status, manifest builder, package verifier
tests/e2e/    Chrome for Testing end-to-end suite and fixture sites
docs/         GitHub Pages: overview, setup, privacy policy
store/        listing copy, permission justifications, screenshots, checklist
```

## Troubleshooting

- **“Browser extension is not connected”** — check the bridge dot in the side panel and click *reconnect bridge*. Make sure the plugin is in the opencode plugins folder and restart opencode after installing it.
- **Server unreachable** — run `opencode service status` and `opencode api get /api/info`. If you use a foreground `opencode serve` that is not the registered service, enter its URL/password manually and turn auto-discover off.
- **401 / authentication required** — V2 uses the password in `~/.local/state/opencode/service.json`; `npm run status` prints it locally. For a server started with `OPENCODE_SERVER_PASSWORD`, enter that password manually.
- **`console.exec`, full-page screenshots, uploads, iframe scans, coordinate input, or `real:true` key/pointer input cannot attach** — close DevTools on that tab; Chrome does not allow the debugger to attach while DevTools is open. Viewport screenshots and normal input do not use the debugger.
- **A page cannot be scripted** — `chrome://`, the Chrome Web Store, and the PDF viewer are protected. `file://` pages require “Allow access to file URLs” in the extension details.
- **Remote Chrome rejects the connection** — start it with `--remote-allow-origins=*` in addition to `--remote-debugging-port`. Headless Chrome (`--headless=new`) works well for remote/CDP setups.
- **Device emulation keeps the debugging banner** — that is intentional; run `browser_device action=reset`, close the tab, or change the console engine to detach the debugger.
- **Local network access** — newer Chrome versions gate some loopback requests. Use `localhost` for the opencode server and allow local network access for the extension if Chrome blocks the bridge WebSocket.
- **Extension won't load on Windows** — select the folder that contains `manifest.json` (`extension\.output\chrome-mv3`) and make sure the build completed.
- **PowerShell blocks npm** — use `npm.cmd` or adjust the execution policy for your user.

## License

MIT. See [`LICENSE`](LICENSE) and [`THIRD_PARTY_NOTICES.md`](THIRD_PARTY_NOTICES.md).

## Links

- Setup: <https://morekaccino.github.io/browser-agent-for-opencode/setup.html>
- Privacy: <https://morekaccino.github.io/browser-agent-for-opencode/privacy.html>
- Issues: <https://github.com/morekaccino/browser-agent-for-opencode/issues>
- Security: [`SECURITY.md`](SECURITY.md)
