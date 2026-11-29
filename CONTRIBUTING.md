# Contributing to Team Mood

Thanks for helping. Team Mood is for people who build apps with Claude Code without being
engineers, so every change is judged by one question first: does it make the team easier to
understand for them?

## Run it from your checkout

```sh
git clone https://github.com/klangberater/team-mood
claude --plugin-dir ./team-mood          # in any project you want the team to watch
```

Saving a file in the checkout reloads the mod in that session. To load it in every session
(the desktop app included), add the folder to `~/.claude/settings.json`:

```json
{ "env": { "CLAUDE_CODE_PLUGIN_DIRS": "/path/to/team-mood" } }
```

While the open project is the mod itself, the guard leaves the mod's own files alone; in any
other project it asks before Claude changes them.

## Check your change

```sh
claude plugin validate .
claude plugin test .
```

CI runs both, plus `python3 -m unittest ci/test_review.py` and a check of the page server, on every pull request against the Claude Code
version pinned in `.github/workflows/ci.yml`. The mod API is early access and changes between
releases: if a newer Claude Code breaks something, say which version in the issue.

Once Claude Code has loaded the mod from your checkout, it writes the API's type definitions to
`.claude-plugin/types/` (ignored by git), and `npx -p typescript tsc -p .` type-checks the mod.

## Where things are

| File | What it does |
|---|---|
| `hooks/register.tsx` | The hooks: session start, `/team-mood`, the guard, the panel |
| `hooks/work.ts` | Everything that talks to the outside: GitHub, local checks, the model, the live page |
| `hooks/score.ts` | Issues → personas → moods (pure) |
| `hooks/guard.ts` | What the anti-gaming guard protects (pure) |
| `hooks/config.ts` | Default personas and how `.team-mood.json` merges over them |
| `hooks/prompts.ts` | What **Fix this** and **Get a check-up** send Claude |
| `hooks/review.ts` | A persona's own review: what its reviewer is asked, and how the answer becomes findings (pure) |
| `hooks/github.ts` | The team file and workflow `/team-mood setup-github` writes, and the issues reviews file (pure) |
| `action.yml`, `ci/review.py` | The GitHub Action behind reviews on every push; `ci/test_review.py` tests it |
| `web/` | The live page and its standard-library Python server |
| `tests/` | `logic.test.ts` for the pure parts, `pane.test.tsx` end to end |

## Guidelines

- **Plain words.** Anything a persona says is read by non-engineers. No jargon, no acronyms.
- **Never weaken the guard.** A change that lets moods improve without fixing the app is a bug.
- **Add a test** for any change in what moods count or what the guard protects.
- **Keep the page dependency-free.** `web/` uses the Python standard library and no CDN, so it
  works offline and on any Mac or Linux machine.
- **No real data in fixtures or screenshots.** Use made-up projects and issues.
- Update `CHANGELOG.md` under "Unreleased".

## Ideas welcome

New personas (a Designer for UX reviews, an Accessibility Lead), example configs for other
stacks, and better plain-language wording are all great first contributions.
