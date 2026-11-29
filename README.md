# Team Mood

A team of personas (freely configurable) looks at your code from different perspectives.

Team Mood is a Claude Code mod that puts that team beside the chat. It starts with a
**Security Engineer** 🛡️, a **QA Lead** 🧪 and a **Performance Engineer** ⚡; you can change them,
drop them or add your own, each with its own brief of what it looks for. Each shows a mood
(😊 happy, 😐 okay, 😟 worried, 😱 alarmed), one plain-language sentence about the app, and
whether things got better or worse since the last session. Click a persona to see what's wrong in
everyday words, then press **Fix this** to hand the problem to Claude.

It is built for people who make apps with Claude Code without being engineers. Moods reflect the
whole codebase (every open issue, and checks over the whole project), not just the latest change.

For the people you install it for, see [PERSONAS.md](PERSONAS.md).

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="docs/page-dark.png">
  <img alt="The Team Mood page: a worried Security Engineer explaining two problems in plain words with Fix this buttons, an okay QA Lead and a happy Performance Engineer" src="docs/page-light.png">
</picture>

[![CI](https://github.com/klangberater/team-mood/actions/workflows/ci.yml/badge.svg)](https://github.com/klangberater/team-mood/actions/workflows/ci.yml)
Tested with Claude Code **2.1.328**. Team Mood is a mod built on Claude Code's function hooks,
which are early access: a newer Claude Code may change what it needs. Please open an issue
with your `claude --version` if something breaks.

## Install

At the prompt of a Claude Code terminal session:

```
/plugin install team-mood --marketplace klangberater/team-mood
```

Answer `y` to add the marketplace, then pick the **user** scope so it runs in every project.

From a shell instead: `claude plugin install team-mood --marketplace klangberater/team-mood`.
In the desktop app: click **+** next to the prompt box → **Plugins** → **Add marketplace** with
`klangberater/team-mood` → **Add plugin**.

### What each machine needs

- A recent Claude Code (the mod uses function hooks, which are early access).
- The GitHub CLI, signed in: `brew install gh` (or see cli.github.com), then `gh auth login`.
  Without it, Team Mood still runs local checks and says GitHub can't be reached.
- The project open in Claude Code must be a GitHub repository.

The panel opens by itself in a wide terminal (144+ columns) or the desktop app. Anywhere else,
type `/team-mood`. A short mood summary also sits in the status line.

### Remote mode: the live page

A session viewed from the desktop app or a phone in remote mode draws no mod panels. For that,
Team Mood also serves the team as a **live web page** from the machine the session runs on
(`http://127.0.0.1:4873`, another port if that one is taken). In remote mode the mod tells the app
about it, so the app can show the page in its **preview pane** beside the chat. The page
updates every few seconds and its **Fix this**, **Get a check-up** and **Refresh** buttons work:
a press reaches the session within seconds and is sent to Claude as the panel's would be.

The page needs `python3` (macOS and Linux have it). Its server is a short standard-library
script (`web/serve.py`) that stops by itself two minutes after the session ends. Pressing buttons
needs a token that only the page itself carries, so other websites can't press them.

By default the page is on this computer only (`http://127.0.0.1:4873`). To open it from your
phone or another computer, use **Tailscale**: in `/config`, set Team Mood's **Live page reachable
from** to `tailscale` (or in `~/.claude/settings.json`:
`"pluginConfigs": { "team-mood": { "options": { "dashboardHost": "tailscale" } } }`). The page
then also listens on the machine's Tailscale address, and `/team-mood` gives it by its Tailscale
name, e.g. `http://my-mac.tailnet-name.ts.net:4873`. Anyone on your tailnet can press its
buttons. A project turns the page off with `"dashboard": { "enabled": false }` in
`.team-mood.json`, and picks another port with `"dashboard": { "port": 4874 }`.

Where neither a panel nor the page is at hand, `/team-mood` answers in text instead: each persona's mood and findings in plain
words, with typed commands for the buttons:

- `/team-mood fix 42` (an issue number, or a check's name like `secret-scan`) does what
  **Fix this** does;
- `/team-mood review security` does what **Get a check-up** does.

## How moods are worked out

A persona's mood comes from the most serious things on its list, not how many there are: one
**critical** item (weight 10 or more) makes it 😱 alarmed; one **high** item (6+) or three
**medium** ones (2+) make it 😟 worried; anything else on its list leaves it 😐 okay; an empty
list makes it 😊 happy. (`"thresholds": { "severalMedium": 3 }` sets how many medium items
worry it.) The list holds:

1. **The persona's own reviews.** **Get a check-up** (or `/team-mood review security`) starts a
   read-only Claude agent in the background with that persona's brief. It reads the whole
   codebase from that angle, re-checks the problems it reported before, and reports up to 8 (most
   serious first), each in plain words with where in the code it is and how serious
   (critical 10, high 6, medium 3, low 1). They're saved in `.team-mood/findings/<persona>.json`,
   which is meant to be committed, so everyone on the project sees the same team; the guard asks
   before Claude edits it. **Fix this** on a finding asks Claude to fix it; when Claude's turn
   ends, a short check by the same persona decides whether the problem is really gone, and only
   then does it leave the card. Reviews run on the person's Claude plan, as any agent does; the
   agent type and model are set under `"review"` in `.team-mood.json`.
2. **GitHub issues.** Every open issue is matched to personas by **label**, **title pattern** or
   **author** (one issue can count for several). Each issue weighs by its highest severity label
   (`critical`/`P0` 10, `high`/`P1`/`priority` 6, `medium`/`P2` 3, `low`/`P3` 1), or 2 without
   one.
3. **Local checks.** After Claude changes files, and once the edits settle (3 s), each persona's
   checks run over the **whole project**. A failing check adds its weight (default 4). The
   built-in `builtin:secrets` check looks for leaked keys and tokens with `git grep`, and never
   shows the secret itself, only where it is.
4. **Plain language.** A small model (`haiku`) rewrites findings into one sentence per persona
   and a short explanation per issue, in the persona's voice. Results are cached. Set
   `"plainLanguage": false` to use fixed sentences and send nothing to a model.

GitHub is checked at start, every 5 minutes, after each turn (at most every 30 s), and on
**↻ Refresh**.

## Reviews on every push (GitHub)

Besides check-ups on demand, the team can review each push. In Claude Code, run:

```
/team-mood setup-github
```

It writes two files into the project and tells you what's left:

- `.github/workflows/team-mood.yml`: after every push to the default branch, each persona reviews
  what changed (with the surrounding code), using this repository as a GitHub Action
  (`uses: klangberater/team-mood@v0.3.0`).
- `.team-mood/team.json`: the personas and their briefs, so the reviews on GitHub use the same
  team as your sessions. Team Mood keeps it up to date when you change `.team-mood.json`.

What's left for you: once, `claude setup-token` in a terminal and
`gh secret set CLAUDE_CODE_OAUTH_TOKEN` with the token it prints, so the reviews run on your
Claude plan; then commit and push the two files. (An `anthropic_api_key` input works too.)

Each review runs Claude with read-only tools (reading files, `git diff`, `log` and `show`). Its
answer is data: a short script, not the model, files each new problem as an issue labelled
`team-mood:<persona>` and `severity:<level>`, with the plain explanation and the place in the
code, and closes the persona's own issues that the push fixed, with a comment saying why. Those
issues show on the persona's card like any other, in the persona's own words.

## Configure a project: `.team-mood.json`

Put it at the repository root. Everything is optional, and personas merge with the defaults by
`id`. Ready-made starting points are in [`examples/`](examples): local checks for
[Node](examples/node.team-mood.json) and [Python](examples/python.team-mood.json) projects, and
[combined reports](examples/combined-reports.team-mood.json) split between personas. A full
example:

```json
{
  "refreshMinutes": 5,
  "plainLanguage": true,
  "severity": { "labels": { "priority": 6 }, "default": 2 },
  "thresholds": { "severalMedium": 3 },
  "personas": [
    {
      "id": "security",
      "labels": ["security"],
      "titlePatterns": ["^security\\b"],
      "focus": "Leaked secrets, missing login checks, unsafe handling of user input."
    },
    {
      "id": "qa",
      "labels": ["bug", "ci-failure"],
      "authors": ["app/sentry"],
      "checks": [{ "name": "Tests", "run": "npm test --silent", "weight": 4, "timeoutSeconds": 180 }]
    },
    { "id": "performance", "enabled": false },
    {
      "id": "design",
      "name": "Designer",
      "emoji": "🎨",
      "focus": "Confusing screens, inconsistent styling, text that is hard to read.",
      "tone": "warm and visual",
      "labels": ["ux-review"]
    }
  ],
  "checks": { "enabled": true, "debounceSeconds": 3, "exclude": ["tests/**", "docs/**"] },
  "protect": { "extraPaths": ["pyproject.toml"], "bash": true, "github": true, "suppressions": true }
}
```

Persona fields: `id`, `name`, `emoji`, `focus` (what it looks for, the persona's brief), `tone`,
`labels`, `titlePatterns` (case-insensitive regexes), `authors`, `match`, `checks`, `lines` (fallback
sentences per mood: `{n}` is the count in words, `{s}` a plural "s", `{v}` a verb's "s"),
`thresholds`, `enabled`.

`labels`, `titlePatterns` and `authors` each let an issue in on their own. `match` is for stricter
cases: a list of rules, each with any of `labels`, `notLabels`, `titlePatterns`, `authors` and
`bodyPatterns`, where everything a rule names must hold. That splits a combined report between
personas by what its body says:

```json
{
  "id": "performance",
  "labels": [],
  "titlePatterns": [],
  "match": [
    { "labels": ["performance"], "notLabels": ["weekly-report"] },
    { "titlePatterns": ["Nightly Audit"], "bodyPatterns": ["Category:\\*\\* (database|memory)"] }
  ]
}
```

A persona's own `labels`/`titlePatterns` replace the defaults, so set them to `[]` when only
`match` rules should count. Body rules make Team Mood fetch issue bodies, which is slower on
repos with many long issues.

A check's `run` is a shell line, an argv list, or `builtin:secrets`. Exit 0 passes. Exit
126/127 (tool not installed) counts as skipped, not failed.

The `focus` brief is used three ways: it sets the voice of the status line and explanations, it
goes into **Fix this**, and it is what **Get a check-up** asks Claude to review the codebase for.

## The anti-gaming guard

Moods must only improve by fixing things. Before any of these, Claude Code asks the person at the
keyboard, **in every permission mode, auto mode included**. With nobody to ask, the answer is no:

- editing CI (`.github/workflows/**`, `.gitlab-ci.yml`, …), checker configs (`eslint.config.*`,
  `semgrep.yml`, `ruff.toml`, `.pre-commit-config.yaml`, …), ignore files (`.eslintignore`,
  `.semgrepignore`, `.gitleaksignore`, …), `.team-mood.json`, or the mod's own files;
- shell commands that write to those files (best effort: a command can write a file it never
  names);
- `gh issue close/delete/transfer`, relabelling issues, `gh label delete`, `gh workflow disable`,
  `gh run cancel`, `git commit/push --no-verify`;
- edits that add suppressions: `eslint-disable`, `@ts-ignore`, `# noqa`, `# nosec`, `nosemgrep`,
  `.skip(`, `@pytest.mark.skip`, coverage ignores, and similar.

**Fix this** also tells Claude not to weaken checks and not to close the issue itself.

Limits: whoever is at the keyboard approves (on a friend's machine, that is your friend). The
person is asked, but in a narrow terminal the question covers the panel, so the reason shown in
the panel is not visible until it is answered.

## Contribute

See [CONTRIBUTING.md](CONTRIBUTING.md): how to run the mod from a checkout, the tests, and where
things are. Changes are listed in [CHANGELOG.md](CHANGELOG.md).

## License

MIT
