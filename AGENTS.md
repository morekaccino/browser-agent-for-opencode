# Project rules

## UI and UX

- Make the extension UI and UX as close as possible to opencode itself.
- Read upstream source before visual or interaction changes:
  - `packages/ui` for design tokens, component CSS, and icons.
  - `packages/desktop/crates/session-view` for transcript, composer, timeline, and status labels.
  - `packages/tui/src/routes/session` for TUI behavior and command semantics.
- Keep opencode vocabulary and labels: `Used 2 Shell, 1 Edit`, `Thought` / `Thinking`,
  `Working`, `Waiting for approval`, `Waiting for your answer`, `Compacting`.
- When the upstream source does not settle a design decision, use the
  `mohamad-taste` skill.
- Copy tokens, dimensions, fonts, and motion from upstream instead of inventing
  new styles. Record any deliberate divergence in `README.md` or the changelog.
