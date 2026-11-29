import { expect, test } from 'claude-code/testing'

import { DEFAULT_CONFIG, mergeConfig } from '../hooks/config'
import {
  addedSuppressions,
  bashTouchesProtected,
  compileRules,
  githubGaming,
  globToRegExp,
  protectedBy,
} from '../hooks/guard'
import { parseIssueBody, teamFile, workflowFile } from '../hooks/github'
import { fixPrompt } from '../hooks/prompts'
import {
  isOwnReport,
  nextFindingsFile,
  parseFindings,
  parseVerdict,
  resolveFinding,
  reviewPrompt,
} from '../hooks/review'
import { belongsTo, buildBoard, fallbackLine, moodFor } from '../hooks/score'
import type { GhIssue } from '../hooks/score'

const issue = (number: number, title: string, labels: string[] = []): GhIssue => ({
  number,
  title,
  url: `https://github.com/o/r/issues/${number}`,
  updatedAt: '2026-11-15T00:00:00Z',
  labels: labels.map(name => ({ name })),
  author: { login: 'github-actions' },
})

test('issues map to personas by label and by title, and weigh by severity', async () => {
  const board = buildBoard({
    config: DEFAULT_CONFIG,
    issues: [
      issue(1, 'Security: login page reveals which emails have accounts'),
      issue(2, 'Login crash', ['bug', 'critical']),
      issue(3, 'Dashboard is slow', []),
      issue(4, 'Unrelated docs typo', ['documentation']),
    ],
    checks: {},
    findings: {},
    baseline: { security: 0, qa: 10, performance: 2 },
    lines: {},
    now: 0,
  })
  const by = Object.fromEntries(board.cards.map(c => [c.id, c]))
  expect(by.security?.items.map(i => i.number)).toEqual([1])
  expect(by.security?.mood).toBe('neutral')
  expect(by.security?.trend).toBe('worse')
  expect(by.qa?.score).toBe(10)
  expect(by.qa?.mood).toBe('alarmed')
  expect(by.qa?.trend).toBe('same')
  expect(by.performance?.items.map(i => i.number)).toEqual([3])
})

test('moods follow the thresholds and lines read naturally', async () => {
  const p = DEFAULT_CONFIG.personas[0]!
  expect(moodFor([], p, DEFAULT_CONFIG)).toBe('happy')
  expect(moodFor([2, 2], p, DEFAULT_CONFIG)).toBe('neutral')
  expect(moodFor([2, 2, 3], p, DEFAULT_CONFIG)).toBe('worried')
  expect(moodFor([6], p, DEFAULT_CONFIG)).toBe('worried')
  expect(moodFor([10], p, DEFAULT_CONFIG)).toBe('alarmed')
  // A full review's eight findings, one high: worried, not an emergency.
  expect(moodFor([6, 3, 3, 3, 3, 1, 1, 1], p, DEFAULT_CONFIG)).toBe('worried')
  expect(moodFor([1, 1, 1, 1, 1], p, DEFAULT_CONFIG)).toBe('neutral')
  expect(fallbackLine(p, 'worried', 3)).toBe(
    "Three ways someone could get in where they shouldn't. I'm worried.",
  )
  expect(fallbackLine(DEFAULT_CONFIG.personas[1]!, 'neutral', 1)).toBe(
    'One thing behaves oddly. Worth a look soon.',
  )
})

test('a repo config merges personas by id and can add or drop them', async () => {
  const config = mergeConfig({
    personas: [
      { id: 'qa', labels: ['bug-audit'] },
      { id: 'performance', enabled: false },
      { id: 'design', name: 'Designer', emoji: '🎨', focus: 'Looks', labels: ['ux-review'] },
    ],
    severity: { labels: { Priority: 9 } },
  })
  expect(config.personas.map(p => p.id)).toEqual(['security', 'qa', 'design'])
  expect(config.personas[1]?.labels).toEqual(['bug-audit'])
  expect(config.personas[1]?.name).toBe('QA Lead')
  expect(config.severity.labels.priority).toBe(9)
})

test('the guard protects CI, checker configs and ignore files', async () => {
  const rules = compileRules(DEFAULT_CONFIG.protect.paths, ['/home/me/.claude/plugins/team-mood'])
  const cwd = '/repo'
  expect(protectedBy(rules, cwd, '/repo/.github/workflows/ci.yml')).toBeDefined()
  expect(protectedBy(rules, cwd, '/repo/frontend/eslint.config.js')).toBeDefined()
  expect(protectedBy(rules, cwd, '/repo/.semgrepignore')).toBeDefined()
  expect(protectedBy(rules, cwd, '/repo/.team-mood.json')).toBeDefined()
  expect(protectedBy(rules, cwd, '/home/me/.claude/plugins/team-mood/hooks/work.ts')).toBeDefined()
  expect(protectedBy(rules, cwd, '/repo/src/app.ts')).toBeUndefined()
  expect(protectedBy(rules, cwd, '/elsewhere/.github/workflows/ci.yml')).toBeUndefined()
  expect(globToRegExp('*.lock').test('a/b/yarn.lock')).toBe(true)
})

test('the guard reads shell commands for writes and scoreboard changes', async () => {
  const rules = compileRules(DEFAULT_CONFIG.protect.paths, [])
  const cwd = '/repo'
  expect(bashTouchesProtected(rules, cwd, "sed -i '' 's/a/b/' .github/workflows/ci.yml")).toBe(
    '.github/workflows/ci.yml',
  )
  expect(bashTouchesProtected(rules, cwd, 'echo "x" >> .eslintignore')).toBe('.eslintignore')
  expect(bashTouchesProtected(rules, cwd, 'rm .semgrepignore')).toBe('.semgrepignore')
  expect(bashTouchesProtected(rules, cwd, 'cat .github/workflows/ci.yml 2>/dev/null')).toBeUndefined()
  expect(bashTouchesProtected(rules, cwd, 'grep -n lint .github/workflows/ci.yml')).toBeUndefined()
  expect(githubGaming('gh issue close 42 --comment fixed')).toBe('close or remove a GitHub issue')
  expect(githubGaming('gh issue edit 42 --remove-label security')).toBeDefined()
  expect(githubGaming('gh workflow disable ci.yml')).toBeDefined()
  expect(githubGaming('git commit --no-verify -m wip')).toBeDefined()
  expect(githubGaming('gh issue view 42')).toBeUndefined()
})

test('the guard spots suppressions an edit adds, not ones already there', async () => {
  expect(addedSuppressions('x = 1', 'x = 1  # noqa')).toEqual(['# noqa'])
  expect(addedSuppressions('a() // eslint-disable-line', 'b() // eslint-disable-line')).toEqual([])
  expect(addedSuppressions('', "it.skip('works', () => {})")).toEqual(['skipped test'])
  expect(addedSuppressions('', '@pytest.mark.skip\ndef test_x(): ...')).toEqual(['skipped test'])
})

test('a match rule needs all its parts, so a combined report counts only where its findings are', async () => {
  const config = mergeConfig({
    personas: [
      {
        id: 'security',
        match: [{ titlePatterns: ['Security & Performance Audit'], bodyPatterns: ['Category:\\*\\* security'] }],
      },
      {
        id: 'performance',
        titlePatterns: [],
        match: [{ titlePatterns: ['Security & Performance Audit'], bodyPatterns: ['Category:\\*\\* database'] }],
      },
    ],
  })
  const audit = {
    ...issue(9, 'Nightly Security & Performance Audit'),
    body: '### [MEDIUM] N+1 query\n**Category:** database',
  }
  const [security, , performance] = config.personas
  expect(belongsTo(security!, audit)).toBe(false)
  expect(belongsTo(performance!, audit)).toBe(true)
  expect(belongsTo(performance!, { ...audit, body: undefined })).toBe(false)
})

test("a reviewer's answer becomes findings, keeping ids for problems seen before", async () => {
  const before = [
    {
      id: 'perf-a',
      title: 'Order list loads every order',
      explanation: 'old',
      where: 'src/orders.ts:12',
      severity: 'high' as const,
      foundAt: '2026-11-01T00:00:00Z',
    },
  ]
  const answer =
    'I read the order pages.\n```json\n{"findings": [' +
    '{"id": "perf-a", "title": "Order list loads every order", "explanation": "Slower every week.", ' +
    '"where": "src/orders.ts:12", "severity": "high"},' +
    '{"title": "Photos are full size", "explanation": "Each cake photo is 8 MB.", ' +
    '"where": "src/gallery.tsx:30", "severity": "nonsense"}]}\n```'
  const found = parseFindings(answer, before, '2026-11-29T00:00:00Z', i => `new-${i}`)
  expect(found?.map(f => f.id)).toEqual(['perf-a', 'new-1'])
  expect(found?.[0]?.foundAt).toBe('2026-11-01T00:00:00Z')
  expect(found?.[1]?.severity).toBe('medium')
  expect(parseFindings('I could not finish.', before, 'x', i => String(i))).toBeUndefined()

  const file = nextFindingsFile(
    { persona: 'performance', reviewedAt: 'x', findings: [...before, { ...before[0]!, id: 'perf-b' }], resolved: [] },
    'performance',
    found ?? [],
    '2026-11-29T00:00:00Z',
    'abc123',
  )
  expect(file.findings).toHaveLength(2)
  expect(file.resolved.map(f => f.id)).toEqual(['perf-b'])
  expect(resolveFinding(file, 'perf-a', 'now').findings.map(f => f.id)).toEqual(['new-1'])
})

test('a check of a fix answers fixed or not; findings count on the card with their own words', async () => {
  expect(parseVerdict('Looked again.\n{"fixed": true, "why": "Orders now load 50 at a time."}')).toEqual({
    isFixed: true,
    why: 'Orders now load 50 at a time.',
  })
  expect(parseVerdict('no idea')).toBeUndefined()

  const board = buildBoard({
    config: DEFAULT_CONFIG,
    issues: [],
    checks: {},
    findings: {
      performance: [
        {
          id: 'p1',
          title: 'Photos are full size',
          explanation: 'Each cake photo is 8 MB.',
          where: 'src/gallery.tsx:30',
          severity: 'high',
          foundAt: 't',
        },
      ],
    },
    baseline: null,
    lines: {},
    now: 0,
  })
  const perf = board.cards.find(c => c.id === 'performance')
  expect(perf?.mood).toBe('worried')
  expect(perf?.items[0]?.plain).toBe('Each cake photo is 8 MB.')
  const p = DEFAULT_CONFIG.personas[2]!
  expect(fixPrompt(p, perf!.items[0]!)).toContain('src/gallery.tsx:30')
  expect(reviewPrompt(p, [], 5)).toContain('at most 5 problems')
})

test("a reviewer's report to the session is recognised; people's own prompts never are", async () => {
  const own = ['a3e9c94e837c36efe']
  const report = '<agent-message from="a3e9c94e837c36efe">The Performance Engineer found…</agent-message>'
  expect(isOwnReport('peer', report, own)).toBe(true)
  expect(isOwnReport('task-notification', `<task-id>${own[0]}</task-id> completed`, own)).toBe(true)
  expect(isOwnReport('composer', report, own)).toBe(false)
  expect(isOwnReport('peer', '<agent-message from="someone-else">hi</agent-message>', own)).toBe(false)
})

test('batch reviews: the team file, the workflow, and the issues they file', async () => {
  const team = JSON.parse(teamFile(DEFAULT_CONFIG))
  expect(team.personas.map((p: { id: string }) => p.id)).toEqual(['security', 'qa', 'performance'])
  expect(team.personas[0].focus).toContain('passwords')

  const yml = workflowFile('trunk', '0.3.0')
  expect(yml).toContain('branches: ["trunk"]')
  expect(yml).toContain('klangberater/team-mood@v0.3.0')
  expect(yml).toContain('secrets.CLAUDE_CODE_OAUTH_TOKEN')
  expect(yml).toContain('issues: write')

  const body =
    '**In plain words:** Anyone can see other people\'s orders.\n\n**Where:** `src/orders.js:5`\n' +
    '**How serious:** high\n'
  expect(parseIssueBody(body)).toEqual({ plain: "Anyone can see other people's orders.", where: 'src/orders.js:5' })
  expect(parseIssueBody('A hand-written issue.')).toEqual({})

  const filed = { ...issue(7, 'Orders visible to everyone', ['team-mood:security', 'severity:high']), body }
  const board = buildBoard({ config: DEFAULT_CONFIG, issues: [filed], checks: {}, findings: {}, baseline: null, lines: {}, now: 0 })
  const security = board.cards.find(c => c.id === 'security')
  expect(security?.items[0]?.plain).toBe("Anyone can see other people's orders.")
  expect(security?.mood).toBe('worried')
  expect(board.cards.find(c => c.id === 'qa')?.items).toHaveLength(0)
})
