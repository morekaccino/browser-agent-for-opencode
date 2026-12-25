# Changelog

## 0.3.0

- New tools: `browser_js` (top-level await/return, structured results, saved
  helpers in `.opencode/browser-helpers/`), `browser_find`, `browser_network`
  (debugger-free fetch/XHR capture with response bodies), `browser_drag`,
  `browser_storage` (cookies and local/session storage, values hidden by
  default), `browser_pdf`, and `browser_device` (viewport emulation).
- `browser_snapshot` modes: `full`, compact flat `roles`, and `diff` (only
  changed lines since the previous snapshot). Open shadow roots and
  same-origin iframe content now appear in snapshots and work with refs.
- Dialog handling: `alert`/`confirm`/`prompt` are auto-answered per
  `dialog_policy`/`dialog_text` and reported; snapshots list recent dialogs.
- Input: `modifiers` on click/press (combo syntax like `Control+A`), real
  mouse modified clicks, and `browser_drag` for HTML5 drag-and-drop.
- `browser_screenshot annotate=true` overlays element refs (set-of-marks) and
  lists the labelled elements; viewport captures are throttled to Chrome's
  quota.
- Tab ownership: tabs opened by a session are owned by it until released,
  idle finish, or close; `browser_tabs action=release` gives them back.
- MCP stdio shim (`mcp/browser-bridge-mcp.mjs`) exposing the same tools to
  Claude Code, Codex, Cursor, and other MCP clients; tool calls run inside the
  live opencode plugin.
- Optional remote Chrome over CDP: set `cdpUrl` in `browser-bridge.json`
  (start remote Chrome with `--remote-debugging-port` and
  `--remote-allow-origins=*`); add `"cookies"` permission.
- Agent skill at `skills/browser/SKILL.md` (installed with the plugin).
- Tests: vitest unit suite and a real-Chrome end-to-end suite (`npm run e2e`)
  covering local and remote CDP paths.

## Unreleased

- Redesign the side panel to match the opencode design system: opencode color
  and elevation tokens, Inter and IBM Plex Mono typography, opencode SVG icons,
  and restyled controls, chat, composer, sessions, workflows, settings, and
  onboarding. Theme mode stays under Settings, Appearance. Chat, session, and
  workflow behavior is unchanged. The custom accent picker is gone; the panel
  palette follows opencode.
- Keep Chrome windows isolated: sessions stay owned by the window that opened
  them while it is open, each window lists only its own sessions, and a new
  window starts empty instead of adopting an unrelated session. Selecting,
  rebinding, or forgetting a session owned by another live window is refused,
  tabs moved to another window stop being its agent tab, and internal calls
  from content scripts or missing windows fail closed instead of falling back
  to another window. Each panel resolves its host window when an action runs,
  so a cached id never outlives a focus change, and two windows can run their
  own sessions at the same time.
- Make "Follow the agent" a per-window setting.
- Remove the AI tab-grouping feature and the `tabGroups` permission.
- Refresh the model, agent, and command lists when opencode updates them, and
  fall back when a saved or workflow model or agent disappears.
- Keep slash commands on the selected agent, and retry queued workflow runs
  every minute while opencode or the browser bridge recovers.
- Make scheduled workflows fire reliably while Chrome stays open: late alarms
  after sleep or clock changes run instead of being discarded as missed, a
  one-minute heartbeat recovers delayed alarms, queued runs do not expire while
  waiting behind an active run, and missed, skipped, or failed-to-start runs
  send a notification and keep the scheduled time and reason in run history.
- Add opencode-style `/` command and `@` skill/agent hints in the composer.
  Mentions send structured skills, agents, and files with prompts and commands.
- Continue a session that started in the opencode app or the CLI in the side
  panel: selecting it attaches it to that Chrome window, adopts its model,
  agent, and variant, and tells the agent on the next message that the browser
  tools are now available in this window only.
- Steer active runs from the composer: Enter steers at the next safe step and
  Ctrl+Enter queues for after the current work, matching opencode V2 delivery
  semantics. Pending steer/queued prompts show in the feed with steer/queue
  switching, edit, and cancel actions.
- Edit sent messages with opencode's staged revert flow: message actions offer
  Edit/Revert, Copy, and Fork, the reverted prompt and attachments return to
  the composer, a revert banner lists rolled-back files with Redo, and sending
  commits the rollback.
- Add session commands `/undo`, `/redo`, `/compact`, `/fork`, `/btw`, and
  `/rename` (also in the chat menu), plus a `/btw` side-question card that is
  not added to the conversation and a compaction progress row.
- Show a browser notification when a chat finishes or fails while the side
  panel is not focused (configurable in Settings, Assistant). Clicking the
  notification focuses the panel window.
- Match opencode's timeline in the chat feed: a turn's reasoning and tool runs fold
  across steps into one expandable `Used` row labelled by tool type counts
  (for example `Used 2 Shell, 1 Edit`), thoughts fold into Thought/Thinking rows
  with heading, step count, and duration, and active turns show a shimmering
  Working (or Waiting) status line.
- Sync the design foundation with opencode's source: add the missing agent,
  avatar, illustration, font-family, and tab-scrim tokens; use opencode's
  OpenMono code font; and match the button and icon-button contrast gradients,
  outline, and pressed states from `packages/ui`.

## 0.2.0 — first Chrome Web Store release

- Rebranded as **Browser Agent for opencode** (independent project).
- Added a first-run privacy disclosure and in-product consent gate.
- Added a Data & privacy settings section with policy link and data clearing.
- Added local setup onboarding with a one-click browser bridge plugin download.
- Agent-supplied JavaScript now runs only through Chrome's Debugger API.
- The bridge remembers the first paired extension ID and rejects other
  extensions unless they present the bridge token.
- Scheduled workflows are read-only by default; form/message submissions
  require an explicit per-workflow opt-in.
- Removed third-party provider logo requests; provider marks are local initials.
- Added a 440×280 store promo image, a new original icon set, and store
  screenshots.
- Added MIT license, third-party notices, security policy, and package
  verification.
- Added GitHub Pages documentation and privacy policy.

## Earlier development

- Side-panel chat UI for opencode V2, with streaming sessions, tools,
  permissions, and forms.
- Browser tools: snapshot, click, type, press, select, scroll, wait, navigate,
  tabs, upload, downloads, console, and screenshots.
- Scheduled workflows with run history, notifications, and per-workflow model,
  agent, start URL, and timeout.
- MV3 service worker bridge with window-scoped tabs and follow-the-agent mode.
