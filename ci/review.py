#!/usr/bin/env python3
"""Team Mood's batch review: each persona looks at what a push changed and files what it finds.

Runs in GitHub Actions (see action.yml). The team comes from `.team-mood/team.json`, which the
mod writes. Each persona's review is a `claude -p` run with read-only tools; its answer is
data, and this script, not the model, opens and closes the issues, so the reviewer never holds
write access to the repository or its issues.

Environment:
  TEAM_MOOD_BEFORE, TEAM_MOOD_AFTER   the pushed range (BEFORE empty or zeros: the last commit)
  GH_TOKEN                            for gh (issues: write)
  CLAUDE_CODE_OAUTH_TOKEN or ANTHROPIC_API_KEY   for claude
  TEAM_MOOD_DRY_RUN=1                 print what would change on GitHub instead of changing it
"""

import json
import os
import re
import subprocess
import sys

TEAM_FILE = ".team-mood/team.json"
SEVERITIES = ("critical", "high", "medium", "low")
READ_ONLY_TOOLS = "Read,Grep,Glob,Bash(git diff:*),Bash(git log:*),Bash(git show:*)"
MAX_FILES_LISTED = 200
REVIEW_TIMEOUT_SECONDS = 15 * 60
DRY_RUN = os.environ.get("TEAM_MOOD_DRY_RUN") == "1"


def run(argv, **kw):
    return subprocess.run(argv, capture_output=True, text=True, **kw)


def git(*args):
    r = run(["git", *args])
    return r.stdout.strip() if r.returncode == 0 else ""


def gh(*args, input_text=None):
    if DRY_RUN and args[0] in ("issue", "label") and args[1] in ("create", "close", "comment"):
        print("[dry run] gh", " ".join(a if len(a) < 80 else a[:77] + "..." for a in args))
        return ""
    r = run(["gh", *args], input=input_text)
    if r.returncode != 0:
        print(f"gh {' '.join(args[:2])} failed: {r.stderr.strip()}", file=sys.stderr)
    return r.stdout


def pushed_range():
    after = os.environ.get("TEAM_MOOD_AFTER") or git("rev-parse", "HEAD")
    before = os.environ.get("TEAM_MOOD_BEFORE", "")
    if not before or set(before) == {"0"} or not git("cat-file", "-t", before):
        before = git("rev-parse", f"{after}~1")
    return before, after


def open_issues(persona_id):
    out = gh(
        "issue", "list", "--state", "open", "--limit", "100",
        "--label", f"team-mood:{persona_id}", "--json", "number,title,body",
    )
    try:
        return json.loads(out or "[]")
    except ValueError:
        return []


def prompt_for(p, before, after, files, issues, max_findings):
    listed = "\n".join(f"- {f}" for f in files[:MAX_FILES_LISTED])
    if len(files) > MAX_FILES_LISTED:
        listed += f"\n- …and {len(files) - MAX_FILES_LISTED} more"
    earlier = ""
    if issues:
        earlier = (
            "\n\nOpen problems you reported before, as GitHub issues. For each one whose code "
            "these changes touch, decide whether it is now fixed; leave the others alone.\n"
            + "\n".join(f"- #{i['number']}: {i['title']}" for i in issues)
        )
    return (
        f"You are the {p['name']} on the small team building this app. "
        f"What you look for: {p.get('focus') or 'anything that would hurt the people using the app.'}\n\n"
        f"These changes were just pushed (commits {before[:9]}..{after[:9]}). Files changed:\n{listed}\n\n"
        f"Run `git diff {before} {after}` to see them, and read the surrounding code as you need. "
        "Review the changes from your angle: problems they bring in, or problems in the code they "
        "touch. Change nothing." + earlier + "\n\n"
        f"Report at most {max_findings} NEW problems (not ones listed above), most serious first. "
        "Only problems you actually found in this code, never general advice. For each:\n"
        "- title: a few plain words\n"
        "- explanation: one or two sentences the app's owner, who is not an engineer, "
        "understands: what could go wrong for the people using the app, and why it matters. No jargon.\n"
        "- where: the file and line, e.g. src/api/login.ts:42\n"
        "- severity: critical, high, medium or low\n\n"
        "End your answer with only this JSON, nothing after it:\n"
        '{"findings": [{"title": "...", "explanation": "...", "where": "path:line", '
        '"severity": "high"}], "fixed": [{"issue": 12, "why": "one plain sentence"}]}'
    )


def last_json(text, key):
    """The last JSON object in an answer that has `key` (a fenced block, or a loose object)."""
    candidates = [m for m in re.findall(r"```(?:json)?\s*([\s\S]*?)```", text)][::-1]
    at = text.rfind(f'"{key}"')
    if at >= 0:
        candidates.append(text[text.rfind("{", 0, at):])
    for c in candidates:
        start, end = c.find("{"), c.rfind("}")
        if start < 0 or end < start:
            continue
        try:
            parsed = json.loads(c[start:end + 1])
        except ValueError:
            continue
        if isinstance(parsed, dict) and key in parsed:
            return parsed
    return None


def review(prompt, model):
    argv = ["claude", "-p", "--output-format", "json", "--allowedTools", READ_ONLY_TOOLS]
    if model:
        argv += ["--model", model]
    try:
        # On stdin: --allowedTools takes several values and would swallow a prompt argument.
        r = run(argv, input=prompt, timeout=REVIEW_TIMEOUT_SECONDS)
    except subprocess.TimeoutExpired:
        print("review timed out", file=sys.stderr)
        return None
    if r.returncode != 0:
        print(f"claude failed: {r.stderr.strip()[:500]}", file=sys.stderr)
        return None
    try:
        answer = json.loads(r.stdout).get("result", "")
    except ValueError:
        answer = r.stdout
    return last_json(answer, "findings")


def clean(value, limit):
    return str(value or "").strip().replace("\r", "")[:limit]


def issue_body(p, f, before, after):
    return (
        f"**In plain words:** {f['explanation']}\n\n"
        f"**Where:** `{f['where']}`\n"
        f"**How serious:** {f['severity']}\n\n"
        "---\n"
        f"<sub>Found by Team Mood's {p.get('emoji', '')} {p['name']} reviewing "
        f"{before[:7]}..{after[:7]}. Fix it and push: the {p['name']} checks again on the next "
        "push and closes this when the problem is gone.</sub>\n"
    )


def ensure_labels(team):
    gh("label", "create", "team-mood", "--force", "--color", "8b5cf6",
       "--description", "Found by a Team Mood persona")
    for p in team["personas"]:
        gh("label", "create", f"team-mood:{p['id']}", "--force", "--color", "c4b5fd",
           "--description", f"Found by Team Mood's {p['name']}")
    for sev, color in zip(SEVERITIES, ("b60205", "d93f0b", "fbca04", "c2e0c6")):
        gh("label", "create", f"severity:{sev}", "--force", "--color", color)


def main():
    try:
        with open(TEAM_FILE) as f:
            team = json.load(f)
    except (OSError, ValueError):
        print(f"No {TEAM_FILE}: run /team-mood setup-github in Claude Code first.", file=sys.stderr)
        return 1

    before, after = pushed_range()
    if not before:
        print("Nothing to compare with (first commit); skipping.")
        return 0
    files = [f for f in git("diff", "--name-only", before, after).splitlines() if f]
    if not files:
        print("No files changed; skipping.")
        return 0

    ensure_labels(team)
    max_findings = int(team.get("maxFindings", 5))
    for p in team["personas"]:
        issues = open_issues(p["id"])
        answer = review(prompt_for(p, before, after, files, issues, max_findings), team.get("model"))
        if answer is None:
            print(f"{p['name']}: no readable answer; nothing filed.")
            continue

        known = {i["number"] for i in issues}
        for fixed in answer.get("fixed") or []:
            number = fixed.get("issue") if isinstance(fixed, dict) else None
            if number not in known:
                continue
            why = clean(fixed.get("why"), 300)
            gh("issue", "close", str(number), "--comment",
               f"{p.get('emoji', '')} The {p['name']} checked again after {after[:7]}: fixed. {why}")
            print(f"{p['name']}: closed #{number}")

        titles = {i["title"].strip().lower() for i in issues}
        for raw in (answer.get("findings") or [])[:max_findings]:
            if not isinstance(raw, dict):
                continue
            sev = clean(raw.get("severity"), 10).lower()
            f = {
                "title": clean(raw.get("title"), 120),
                "explanation": clean(raw.get("explanation"), 600),
                "where": clean(raw.get("where"), 200).replace("`", ""),
                "severity": sev if sev in SEVERITIES else "medium",
            }
            if not f["title"] or f["title"].lower() in titles:
                continue
            gh("issue", "create", "--title", f["title"], "--body", issue_body(p, f, before, after),
               "--label", f"team-mood,team-mood:{p['id']},severity:{f['severity']}")
            titles.add(f["title"].lower())
            print(f"{p['name']}: filed \"{f['title']}\" ({f['severity']})")
    return 0


if __name__ == "__main__":
    sys.exit(main())
