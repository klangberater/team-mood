# Changelog

## Unreleased

## 0.3.0 — 2026-11-29

- **Reviews on every push.** `/team-mood setup-github` writes a workflow that runs this
  repository as a GitHub Action: after each push, every persona reviews what changed with
  read-only tools, and a script files new problems as issues labelled `team-mood:<persona>` and
  `severity:<level>`, and closes the ones the push fixed. `.team-mood/team.json` carries the
  team to GitHub and is kept in step with `.team-mood.json`. Issues the reviews file show on the
  card in the persona's own words.

- **Personas review the code themselves.** **Get a check-up** / `/team-mood review <persona>`
  runs a read-only Claude agent with the persona's brief over the whole codebase; its findings
  (plain explanation, where, severity) are saved in `.team-mood/findings/` and count toward the
  mood. After **Fix this** on a finding, the persona checks whether it is really gone.
- **Moods follow the most serious item, not the sum:** one critical item alarms a persona, one
  high or three medium items worry it. `thresholds` is now `{ "severalMedium": 3 }`.
- `.team-mood/` is protected by the guard. New `"review"` settings: `agent`, `model`, `maxFindings`.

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
