/**
 * The GitHub side of the team: the team file and workflow `/team-mood setup-github` writes, and
 * the issues the batch review (ci/review.py) files. Pure.
 */
import type { TeamMoodConfig } from './config'

export const TEAM_FILE = '.team-mood/team.json'
export const WORKFLOW_FILE = '.github/workflows/team-mood.yml'
export const TOKEN_SECRET = 'CLAUDE_CODE_OAUTH_TOKEN'

/** What the batch review needs to know about the team, as `.team-mood/team.json` holds it. */
export function teamFile(config: TeamMoodConfig): string {
  const team = {
    version: 1,
    maxFindings: Math.min(config.review.maxFindings, 5),
    ...(config.review.model === undefined ? {} : { model: config.review.model }),
    personas: config.personas.map(p => ({ id: p.id, name: p.name, emoji: p.emoji, focus: p.focus })),
  }

  return `${JSON.stringify(team, null, 2)}\n`
}

/** The workflow that runs the batch review on each push to the default branch. */
export function workflowFile(defaultBranch: string, version: string): string {
  return `# Team Mood: after each push, every persona in .team-mood/team.json reviews what changed
# and files what it finds as GitHub issues. Written by /team-mood setup-github.
name: Team Mood

on:
  push:
    branches: [${JSON.stringify(defaultBranch)}]
  workflow_dispatch:

permissions:
  contents: read
  issues: write

concurrency:
  group: team-mood
  cancel-in-progress: false

jobs:
  review:
    runs-on: ubuntu-latest
    timeout-minutes: 60
    steps:
      - uses: actions/checkout@v4
        with:
          fetch-depth: 0
      - uses: klangberater/team-mood@v${version}
        with:
          claude_code_oauth_token: \${{ secrets.${TOKEN_SECRET} }}
          before: \${{ github.event.before }}
`
}

/** The plain words and place a batch-review issue carries in its body, when it is one. */
export function parseIssueBody(body: string | undefined): { plain?: string; where?: string } {
  if (body === undefined) return {}
  const plain = /\*\*In plain words:\*\*\s*(.+)/.exec(body)?.[1]?.trim()
  const where = /\*\*Where:\*\*\s*`?([^`\n]+)`?/.exec(body)?.[1]?.trim()

  return { ...(plain ? { plain } : {}), ...(where ? { where } : {}) }
}
