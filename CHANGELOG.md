# Changelog

## Unreleased

- Redesign the side panel to match the opencode design system: opencode color
  and elevation tokens, Inter and IBM Plex Mono typography, opencode SVG icons,
  and restyled controls, chat, composer, sessions, workflows, settings, and
  onboarding. Theme mode stays under Settings, Appearance. Chat, session, and
  workflow behavior is unchanged. The custom accent picker is gone; the panel
  palette follows opencode.
- Keep Chrome windows isolated: sessions stay owned by the window that opened
  them, each window lists only its own sessions, and a new window starts empty
  instead of adopting an unrelated session. Selecting a session owned by
  another window is refused, and browser tools fail instead of falling back to
  another window. Two windows can run their own sessions at the same time.
- Make "Follow the agent" a per-window setting.
- Remove the AI tab-grouping feature and the `tabGroups` permission.
- Refresh the model, agent, and command lists when opencode updates them, and
  fall back when a saved or workflow model or agent disappears.
- Keep slash commands on the selected agent, and retry queued workflow runs
  every minute while opencode or the browser bridge recovers.
- Add opencode-style `/` command and `@` skill/agent hints in the composer.
  Mentions send structured skills, agents, and files with prompts and commands.
- Continue a session that started in the opencode app or the CLI in the side
  panel: selecting it attaches it to that Chrome window, adopts its model,
  agent, and variant, and tells the agent on the next message that the browser
  tools are now available in this window only.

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
