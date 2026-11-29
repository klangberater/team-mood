# Changelog

## Unreleased

## 0.2.0 — 2026-11-29

- **Live page for remote mode.** Sessions viewed from the desktop app or a phone draw no mod
  panels, so the team is also served as a web page from the session's machine and shown in the
  app's preview pane, with working buttons.
- **Tailscale.** A per-machine setting, *Live page reachable from*, puts the page on the
  machine's Tailscale address too.
- **Typed actions.** Where nothing can be drawn, `/team-mood` answers in text with each finding
  in plain words, and `/team-mood fix <issue>` / `/team-mood checkup <persona>` do what the
  buttons do.
- **Match rules.** Personas take `match` rules (`labels`, `notLabels`, `titlePatterns`,
  `authors`, `bodyPatterns`, all required), so a combined report counts only for the personas
  its findings concern.
- The guard leaves the mod's own files alone while the open project is the mod itself.
- CI, contributor guide, example configs for Node and Python.

## 0.1.0 — 2026-11-15

- First release: Security, QA and Performance personas in a panel beside the chat, moods from
  open GitHub issues and local checks, plain-language status lines, **Fix this** and
  **Get a check-up**, and the anti-gaming guard.
