"""Tests for ci/review.py: a throwaway git repo, with stand-ins for `claude` and `gh` on PATH."""

import json
import os
import subprocess
import sys
import tempfile
import unittest

REVIEW = os.path.join(os.path.dirname(os.path.abspath(__file__)), "review.py")

FAKE_CLAUDE = r"""#!/usr/bin/env python3
import json, os, sys
prompt = sys.stdin.read()
with open(os.environ["LOG"], "a") as f:
    f.write(json.dumps({"claude": sys.argv[1:], "prompt": prompt}) + "\n")
answer = (
    "I read the diff.\n```json\n"
    + json.dumps({
        "findings": [
            {"title": "Orders visible to everyone", "explanation": "Anyone can see all orders.",
             "where": "src/orders.js:5", "severity": "high"},
            {"title": "Old problem", "explanation": "Already filed.", "where": "x", "severity": "low"},
        ],
        "fixed": [{"issue": 3, "why": "The list is paged now."}, {"issue": 99, "why": "not ours"}],
    })
    + "\n```"
)
print(json.dumps({"result": answer}))
"""

FAKE_GH = r"""#!/usr/bin/env python3
import json, os, sys
with open(os.environ["LOG"], "a") as f:
    f.write(json.dumps({"gh": sys.argv[1:]}) + "\n")
if sys.argv[1:3] == ["issue", "list"]:
    print(json.dumps([{"number": 3, "title": "Old problem", "body": ""}]))
"""


def sh(*argv, cwd):
    subprocess.run(argv, cwd=cwd, check=True, capture_output=True)


class ReviewTest(unittest.TestCase):
    def setUp(self):
        self.dir = tempfile.mkdtemp()
        self.bin = os.path.join(self.dir, "bin")
        self.repo = os.path.join(self.dir, "repo")
        self.log = os.path.join(self.dir, "log.jsonl")
        os.makedirs(self.bin)
        os.makedirs(os.path.join(self.repo, ".team-mood"))
        for name, text in (("claude", FAKE_CLAUDE), ("gh", FAKE_GH)):
            path = os.path.join(self.bin, name)
            with open(path, "w") as f:
                f.write(text)
            os.chmod(path, 0o755)
        team = {"personas": [{"id": "security", "name": "Security Engineer", "emoji": "S",
                              "focus": "Leaks."}], "maxFindings": 5}
        with open(os.path.join(self.repo, ".team-mood", "team.json"), "w") as f:
            json.dump(team, f)
        git = ("git", "-c", "user.name=t", "-c", "user.email=t@example.com")
        sh("git", "init", "-q", cwd=self.repo)
        sh(*git, "add", "-A", cwd=self.repo)
        sh(*git, "commit", "-qm", "one", cwd=self.repo)
        os.makedirs(os.path.join(self.repo, "src"))
        with open(os.path.join(self.repo, "src", "orders.js"), "w") as f:
            f.write("export const orders = []\n")
        sh(*git, "add", "-A", cwd=self.repo)
        sh(*git, "commit", "-qm", "two", cwd=self.repo)

    def run_review(self):
        env = {**os.environ, "PATH": f"{self.bin}:{os.environ['PATH']}", "LOG": self.log,
               "TEAM_MOOD_BEFORE": "", "TEAM_MOOD_AFTER": ""}
        r = subprocess.run([sys.executable, REVIEW], cwd=self.repo, env=env,
                           capture_output=True, text=True)
        with open(self.log) as f:
            calls = [json.loads(line) for line in f]
        return r, calls

    def test_files_new_findings_and_closes_fixed_ones(self):
        r, calls = self.run_review()
        self.assertEqual(r.returncode, 0, r.stderr)

        review = next(c for c in calls if "claude" in c)
        self.assertIn("Bash(git diff:*)", review["claude"][review["claude"].index("--allowedTools") + 1])
        self.assertIn("src/orders.js", review["prompt"])
        self.assertIn("#3: Old problem", review["prompt"])

        gh = [c["gh"] for c in calls if "gh" in c]
        created = [a for a in gh if a[:2] == ["issue", "create"]]
        self.assertEqual(len(created), 1, "the already-filed problem is not filed again")
        self.assertIn("Orders visible to everyone", created[0])
        self.assertIn("team-mood,team-mood:security,severity:high", created[0])
        body = created[0][created[0].index("--body") + 1]
        self.assertIn("**In plain words:** Anyone can see all orders.", body)
        self.assertIn("**Where:** `src/orders.js:5`", body)

        closed = [a for a in gh if a[:2] == ["issue", "close"]]
        self.assertEqual([a[2] for a in closed], ["3"], "only the persona's own open issue is closed")


if __name__ == "__main__":
    unittest.main()
