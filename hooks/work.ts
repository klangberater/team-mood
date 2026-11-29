/**
 * Everything that talks to the engine: GitHub, local checks, the model, the
 * guard's verdicts. Module state lives in `S` (rebuilt by `session.start`
 * after a reload); what the pane draws lives in $.state.
 */
import { atom, read, update } from 'claude-code'
import type { EngineInterface } from 'claude-code'

import type { CheckRun, MoodItem } from '../types'

import { runCheck } from './checks'
import { CONFIG_FILE, DEFAULT_CONFIG, mergeConfig } from './config'
import type { PersonaConfig, TeamMoodConfig } from './config'
import {
  addedSuppressions,
  bashTouchesProtected,
  compileRules,
  githubGaming,
  protectedBy,
  relativeTo,
} from './guard'
import type { ProtectRules } from './guard'
import { explainFindings, writeStatusLine } from './plain'
import type { Excerpt } from './plain'
import { TEAM_FILE, teamFile, TOKEN_SECRET, WORKFLOW_FILE, workflowFile } from './github'
import { fixPrompt, handleOf } from './prompts'
import {
  findingsPath,
  nextFindingsFile,
  parseFindings,
  parseVerdict,
  resolveFinding,
  reviewPrompt,
  verifyPrompt,
} from './review'
import type { Finding, FindingsFile } from './review'
import { buildBoard, FACES, needsBodies, signature } from './score'
import type { GhIssue } from './score'

const board = atom({ plugin: 'team-mood', key: 'board' } as const, null)
const openCard = atom({ plugin: 'team-mood', key: 'open' } as const, null)
const busy = atom({ plugin: 'team-mood', key: 'busy' } as const, false)
const checks = atom({ plugin: 'team-mood', key: 'checks' } as const, {})
const baseline = atom({ plugin: 'team-mood', key: 'baseline' } as const, null)
const lines = atom({ plugin: 'team-mood', key: 'lines' } as const, {})
const plain = atom({ plugin: 'team-mood', key: 'plain' } as const, {})
const alert = atom({ plugin: 'team-mood', key: 'alert' } as const, null)
const reviews = atom({ plugin: 'team-mood', key: 'reviews' } as const, {})
const fixes = atom({ plugin: 'team-mood', key: 'fixes' } as const, [])

const GH_FIELDS = 'number,title,labels,author,url,updatedAt'
const STORE_CACHE_LIMIT = 300

export const S = {
  cwd: '.',
  config: DEFAULT_CONFIG as TeamMoodConfig,
  rules: compileRules(DEFAULT_CONFIG.protect.paths, []) as ProtectRules,
  issues: [] as GhIssue[],
  repo: undefined as string | undefined,
  ghError: undefined as string | undefined,
  lastRefresh: 0,
  wantRefresh: true,
  lastEdit: 0,
  lastChecks: -1,
  isTicking: false,
  /** The dashboard server, once started or found: where the mod reaches it, and its token. */
  dash: undefined as { base: string; port: number; token: string; url: string } | undefined,
  /** The person's choice (userConfig `dashboardHost`): the page on Tailscale too. */
  isSharedOnTailscale: false,
  isDashStarting: false,
  isDashReported: false,
  dashFailures: 0,
  /** The agents this mod started (reviews and checks), whose reports to the session it drops. */
  ownAgents: new Set<string>(),
  /** Whether the project has a team file, i.e. batch reviews on GitHub are set up. */
  hasTeamFile: false,
  /** Each persona's findings file, as last read or written. */
  findings: {} as Record<string, FindingsFile>,
}

export function persona(id: string): PersonaConfig | undefined {
  return S.config.personas.find(p => p.id === id)
}

/** Asks for a refresh (and a check run) at the next heartbeat. */
export function wantEverything(): void {
  S.wantRefresh = true
  S.lastRefresh = 0
  S.lastChecks = -1
}

/** Runs work outside the dispatch that asked for it, so a press or a hook returns at once. */
export function later($: EngineInterface, work: () => Promise<unknown>): void {
  $.clock.after(0, () => {
    work().catch(err => $.ui.log(`team-mood: ${String(err)}`, { to: 'debug' }))
  })
}

export async function loadConfig($: EngineInterface): Promise<void> {
  let raw: unknown
  try {
    raw = JSON.parse(await $.fs.read(`${S.cwd}/${CONFIG_FILE}`))
  } catch (err) {
    const isMissing = /ENOENT|no such file|not found|missing|does not exist/i.test(String(err))
    if (!isMissing) $.ui.toast(`Team Mood: ${CONFIG_FILE} could not be read, using defaults.`)
  }
  S.config = mergeConfig(raw)
  // The mod's own files are guarded too, unless the project open is the mod itself.
  const isWorkingOnMod = relativeTo($.plugin.root, S.cwd) !== undefined || S.cwd === $.plugin.root
  S.rules = compileRules(
    [...S.config.protect.paths, ...S.config.protect.extraPaths],
    isWorkingOnMod ? [] : [$.plugin.root],
  )
}

export async function loadBaseline($: EngineInterface): Promise<void> {
  if ((await read($, baseline)) !== null) return
  const stored = await $.store.get(`latest:${S.cwd}`)
  await update($, baseline, () => asNumbers(stored))
}

async function rebuild($: EngineInterface): Promise<void> {
  const next = buildBoard({
    config: S.config,
    issues: S.issues,
    checks: await read($, checks),
    findings: Object.fromEntries(Object.entries(S.findings).map(([id, f]) => [id, f.findings])),
    baseline: await read($, baseline),
    lines: await read($, lines),
    repo: S.repo,
    error: S.ghError,
    now: await $.clock.now(),
  })
  await update($, board, () => next)
  $.ui.status(next.cards.map(c => `${c.emoji}${FACES[c.mood]}`).join(' '))
  const scores = Object.fromEntries(next.cards.map(c => [c.id, c.score]))
  await $.store.set(`latest:${S.cwd}`, scores)
  await pushState($)
}

async function fetchIssues($: EngineInterface): Promise<void> {
  try {
    const fields = needsBodies(S.config) || S.hasTeamFile ? `${GH_FIELDS},body` : GH_FIELDS
    const r = await $.process.run(
      ['gh', 'issue', 'list', '--state', 'open', '--limit', '300', '--json', fields],
      { cwd: S.cwd, timeoutMs: 30_000 },
    )
    if (r.exitCode !== 0) {
      S.ghError = explainGhError(r.stderr)
      return
    }
    S.issues = JSON.parse(r.stdout) as GhIssue[]
    S.ghError = undefined
    if (S.repo === undefined) {
      const v = await $.process.run(
        ['gh', 'repo', 'view', '--json', 'nameWithOwner', '-q', '.nameWithOwner'],
        { cwd: S.cwd, timeoutMs: 15_000 },
      )
      S.repo = v.exitCode === 0 ? v.stdout.trim() : undefined
    }
  } catch {
    S.ghError = "GitHub can't be reached: install the GitHub CLI (gh) and run `gh auth login`."
  }
}

async function refresh($: EngineInterface): Promise<void> {
  await update($, busy, () => true)
  try {
    await fetchIssues($)
    S.lastRefresh = await $.clock.now()
    S.wantRefresh = false
    await rebuild($)
  } finally {
    await update($, busy, () => false)
  }
  await afterChange($)
}

/** Plain words for what changed: status lines always, explanations too while the page is up. */
async function afterChange($: EngineInterface): Promise<void> {
  await phraseLines($)
  if (S.dash === undefined) return
  for (const card of (await read($, board))?.cards ?? []) {
    if (card.items.length > 0) await explain($, card.id)
  }
  await pushState($)
}

/** Asks the model for a status line per persona whose findings changed; cached across sessions. */
async function phraseLines($: EngineInterface): Promise<void> {
  if (!S.config.plainLanguage) return
  const current = await read($, board)
  if (current === null) return
  const cache = asStrings(await $.store.get('lines'))
  let isChanged = false
  for (const card of current.cards) {
    const p = persona(card.id)
    if (p === undefined || card.items.length === 0) continue
    const key = `${card.id}|${signature(card)}`
    if ((await read($, lines))[key] !== undefined) continue
    const line = cache[key] ?? (await writeStatusLine($, S.config, p, card))
    if (line === undefined) continue
    cache[key] = line
    await update($, lines, all => ({ ...all, [key]: line }))
    isChanged = true
  }
  if (isChanged) {
    await $.store.set('lines', prune(cache))
    await rebuild($)
  }
}

export function plainKey(item: MoodItem): string {
  return `${item.key}@${item.updatedAt ?? ''}`
}

/** Plain-language explanations for one persona's findings, fetched when its card opens. */
export async function explain($: EngineInterface, id: string): Promise<void> {
  const p = persona(id)
  const card = (await read($, board))?.cards.find(c => c.id === id)
  if (!S.config.plainLanguage || p === undefined || card === undefined) return
  const cache = asStrings(await $.store.get('plain'))
  const known = await read($, plain)
  const todo: Excerpt[] = []
  const found: Record<string, string> = {}
  for (const item of card.items.slice(0, 8)) {
    if (item.plain !== undefined) continue
    const k = plainKey(item)
    if (known[k] !== undefined) continue
    const cached = cache[k]
    if (cached !== undefined) found[k] = cached
    else todo.push({ item, body: await excerpt($, item) })
  }
  if (todo.length > 0) {
    const written = await explainFindings($, S.config, p, todo)
    for (const { item } of todo) {
      const text = written[item.key]
      if (text !== undefined) found[plainKey(item)] = text
    }
  }
  if (Object.keys(found).length === 0) return
  await update($, plain, all => ({ ...all, ...found }))
  await $.store.set('plain', prune({ ...cache, ...found }))
  await pushState($)
}

async function excerpt($: EngineInterface, item: MoodItem): Promise<string> {
  if (item.kind === 'check') return (item.output ?? '').slice(0, 1500)
  try {
    const r = await $.process.run(
      ['gh', 'issue', 'view', String(item.number), '--json', 'body', '-q', '.body'],
      { cwd: S.cwd, timeoutMs: 15_000 },
    )
    return r.exitCode === 0 ? r.stdout.slice(0, 1500) : ''
  } catch {
    return ''
  }
}

async function runChecks($: EngineInterface): Promise<void> {
  S.lastChecks = await $.clock.now()
  if (!S.config.checks.enabled) return
  const jobs = S.config.personas.flatMap(p => (p.checks ?? []).map(c => ({ p, c })))
  if (jobs.length === 0) return
  await update($, busy, () => true)
  try {
    const results: Record<string, CheckRun> = {}
    for (const { p, c } of jobs) {
      results[`${p.id}:${c.name}`] = await runCheck($, p.id, c, S.cwd, S.config.checks.exclude)
    }
    await update($, checks, () => results)
    await rebuild($)
  } finally {
    await update($, busy, () => false)
  }
  await afterChange($)
}

/** The heartbeat: re-runs checks once edits settle, and asks GitHub again when due. */
export async function tick($: EngineInterface): Promise<void> {
  if (S.isTicking) return
  S.isTicking = true
  try {
    // Starting the page waits on python; the moods must not.
    if (S.dash === undefined) later($, () => ensureDashboard($))
    await takeActions($)
    const now = await $.clock.now()
    const isSettled = now - S.lastEdit >= S.config.checks.debounceSeconds * 1000
    if ((S.lastChecks < 0 || S.lastEdit > S.lastChecks) && isSettled) await runChecks($)
    const isDue = now - S.lastRefresh >= S.config.refreshMinutes * 60_000
    if (isDue || (S.wantRefresh && now - S.lastRefresh >= 30_000)) await refresh($)
  } finally {
    S.isTicking = false
  }
}

/**
 * Keeps `.team-mood/team.json` in step with the config, once batch reviews are set up, so the
 * reviews on GitHub use the same team as the sessions.
 */
export async function syncTeamFile($: EngineInterface): Promise<void> {
  const path = `${S.cwd}/${TEAM_FILE}`
  const current = await $.fs.read(path).catch(() => undefined)
  S.hasTeamFile = current !== undefined
  const wanted = teamFile(S.config)
  if (current !== undefined && current !== wanted) await $.fs.write(path, wanted)
}

/**
 * `/team-mood setup-github`: writes the team file and the workflow, makes the labels, and says
 * what is left for the person (the token secret, and pushing the two files).
 */
export async function setupGithub($: EngineInterface): Promise<string> {
  const repo = await $.process
    .run(['gh', 'repo', 'view', '--json', 'nameWithOwner,defaultBranchRef'], { cwd: S.cwd })
    .catch(() => undefined)
  if (repo === undefined || repo.exitCode !== 0) {
    return (
      "This project isn't connected to a GitHub repository that `gh` can see. Install the " +
      'GitHub CLI, run `gh auth login`, and push the project to GitHub first.'
    )
  }
  const info = JSON.parse(repo.stdout) as { nameWithOwner: string; defaultBranchRef?: { name?: string } }
  const branch = info.defaultBranchRef?.name ?? 'main'
  const manifest = JSON.parse(
    await $.fs.read(`${$.plugin.root}/.claude-plugin/plugin.json`).catch(() => '{}'),
  ) as { version?: string }

  await $.fs.write(`${S.cwd}/${TEAM_FILE}`, teamFile(S.config))
  await $.fs.write(`${S.cwd}/${WORKFLOW_FILE}`, workflowFile(branch, manifest.version ?? '0.3.0'))
  S.hasTeamFile = true
  for (const p of S.config.personas) {
    await $.process.run(
      ['gh', 'label', 'create', `team-mood:${p.id}`, '--force', '--color', 'c4b5fd',
        '--description', `Found by Team Mood's ${p.name}`],
      { cwd: S.cwd },
    )
  }
  const secrets = await $.process.run(['gh', 'secret', 'list', '--json', 'name'], { cwd: S.cwd })
  const hasToken = secrets.exitCode === 0 && secrets.stdout.includes(`"${TOKEN_SECRET}"`)

  const steps = [
    `Wrote ${WORKFLOW_FILE} and ${TEAM_FILE} for ${info.nameWithOwner}: after every push to ` +
      `${branch}, each persona reviews what changed and files what it finds as GitHub issues, ` +
      'which show up on its card here.',
    '',
    'Left for you:',
  ]
  if (!hasToken) {
    steps.push(
      '1. Let the reviews use your Claude plan: in a terminal, run `claude setup-token`, then ' +
        `\`gh secret set ${TOKEN_SECRET}\` and paste the token it printed.`,
    )
  } else {
    steps.push(`1. The ${TOKEN_SECRET} secret is already set.`)
  }
  steps.push(
    `2. Commit and push the two files (ask Claude: "commit and push the Team Mood files"). ` +
      'The next push gets reviewed; `gh workflow run team-mood.yml` reviews the latest commit now.',
  )

  return steps.join('\n')
}

/** Reads every persona's findings file; a persona with none has no findings yet. */
export async function loadFindings($: EngineInterface): Promise<void> {
  const next: Record<string, FindingsFile> = {}
  for (const p of S.config.personas) {
    try {
      const file = JSON.parse(await $.fs.read(findingsPath(S.cwd, p.id))) as FindingsFile
      if (Array.isArray(file.findings)) next[p.id] = { ...file, resolved: file.resolved ?? [] }
    } catch {
      // no review yet
    }
  }
  S.findings = next
}

async function saveFindings($: EngineInterface, id: string, file: FindingsFile): Promise<void> {
  S.findings = { ...S.findings, [id]: file }
  await $.fs.write(findingsPath(S.cwd, id), `${JSON.stringify(file, null, 2)}\n`)
}

async function headCommit($: EngineInterface): Promise<string | undefined> {
  try {
    const r = await $.process.run(['git', 'rev-parse', '--short', 'HEAD'], { cwd: S.cwd })
    return r.exitCode === 0 ? r.stdout.trim() : undefined
  } catch {
    return undefined
  }
}

/** The personas reviewing right now. */
export async function reviewing($: EngineInterface): Promise<Record<string, number>> {
  const out: Record<string, number> = {}
  for (const run of Object.values(await read($, reviews))) {
    if (run.kind === 'review') out[run.persona] = run.startedAt
  }

  return out
}

/**
 * Starts a persona's review of the code: a read-only agent in the background, given the
 * persona's brief and its earlier findings. Its answer arrives at its `turn.complete`.
 */
export async function startReview(
  $: EngineInterface,
  id: string,
): Promise<'started' | 'running' | 'unknown' | string> {
  const p = persona(id)
  if (p === undefined) return 'unknown'
  if ((await reviewing($))[id] !== undefined) return 'running'
  const { agent, model, maxFindings } = S.config.review
  const spawned = await $.agent.spawn({
    prompt: reviewPrompt(p, S.findings[id]?.findings ?? [], maxFindings),
    description: `${p.name} reviews the code`,
    subagentType: agent,
    ...(model === undefined ? {} : { model }),
  })
  if (spawned.deny !== undefined) return spawned.deny
  const agentId: unknown = spawned.agentId
  if (typeof agentId !== 'string') return 'no agent was started'
  S.ownAgents.add(agentId)
  const run = { kind: 'review' as const, persona: id, startedAt: await $.clock.now() }
  await update($, reviews, all => ({ ...all, [agentId]: run }))
  await pushState($)

  return 'started'
}

/** A finding Claude was asked to fix: checked again once Claude's turn has ended. */
export async function noteFix($: EngineInterface, item: MoodItem, personaId: string): Promise<void> {
  if (item.kind !== 'finding') return
  const findingId = item.key.split(':').slice(2).join(':')
  const askedAt = await $.clock.now()
  await update($, fixes, all => [...all, { persona: personaId, findingId, askedAt }])
}

/**
 * After a turn of Claude's: start a check of each finding it was asked to fix before that
 * turn began (a fix asked for during a turn is that turn's successor's to do).
 */
export async function checkFixes($: EngineInterface, turnStartedAt: number): Promise<void> {
  const pending = (await read($, fixes)).filter(f => f.askedAt <= turnStartedAt)
  if (pending.length === 0) return
  await update($, fixes, all => all.filter(f => f.askedAt > turnStartedAt))
  for (const { persona: id, findingId } of pending) {
    const p = persona(id)
    const finding = S.findings[id]?.findings.find(f => f.id === findingId)
    if (p === undefined || finding === undefined) continue
    const spawned = await $.agent.spawn({
      prompt: verifyPrompt(p, finding),
      description: `${p.name} checks a fix`,
      subagentType: S.config.review.agent,
      ...(S.config.review.model === undefined ? {} : { model: S.config.review.model }),
    })
    const agentId: unknown = spawned.deny === undefined ? spawned.agentId : undefined
    if (typeof agentId !== 'string') continue
    S.ownAgents.add(agentId)
    const run = { kind: 'verify' as const, persona: id, findingId, startedAt: await $.clock.now() }
    await update($, reviews, all => ({ ...all, [agentId]: run }))
  }
}

/** A review or a check has answered: its findings go to the project and onto the card. */
export async function reviewDone($: EngineInterface, agentId: string, answer: string): Promise<void> {
  const run = (await read($, reviews))[agentId]
  if (run === undefined) return
  await update($, reviews, all => Object.fromEntries(Object.entries(all).filter(([k]) => k !== agentId)))
  const p = persona(run.persona)
  if (p === undefined) return
  const now = new Date(await $.clock.now()).toISOString()
  const old = S.findings[run.persona]

  if (run.kind === 'review') {
    const stamp = (await $.clock.now()).toString(36)
    const found = parseFindings(answer, old?.findings ?? [], now, i => `${run.persona}-${stamp}-${i}`)
    if (found === undefined) {
      $.ui.toast(`${p.emoji} ${p.name}: the review's answer couldn't be read, so nothing changed.`)
      await pushState($)
      return
    }
    await saveFindings($, run.persona, nextFindingsFile(old, run.persona, found, now, await headCommit($)))
    $.ui.toast(`${p.emoji} ${p.name} finished reviewing: ${summary(found)}.`, { timeoutMs: 8000 })
  } else if (old !== undefined && run.findingId !== undefined) {
    const verdict = parseVerdict(answer)
    const finding = old.findings.find(f => f.id === run.findingId)
    if (verdict === undefined || finding === undefined) return
    if (verdict.isFixed) await saveFindings($, run.persona, resolveFinding(old, run.findingId, now))
    $.ui.toast(
      `${p.emoji} ${p.name}: "${finding.title}" ${verdict.isFixed ? 'is fixed' : 'is still there'}. ${verdict.why}`,
      { timeoutMs: 10000 },
    )
  }
  await rebuild($)
  await afterChange($)
}

function summary(found: Finding[]): string {
  if (found.length === 0) return 'nothing to worry about'
  const serious = found.filter(f => f.severity === 'critical' || f.severity === 'high').length

  return `${found.length} problem${found.length === 1 ? '' : 's'}` + (serious > 0 ? `, ${serious} serious` : '')
}

const DASH_START_TRIES = 3

type DashInfo = { port: number; token: string; pid: number; hosts: string[] }

/**
 * Starts the dashboard server (or finds the one already serving this project), and
 * tells the remote app about its port so it can show the page in its preview pane.
 * It listens on this machine, and on its Tailscale address when the person chose that.
 */
async function ensureDashboard($: EngineInterface): Promise<void> {
  const { enabled, port } = S.config.dashboard
  if (!enabled || S.dash !== undefined || S.isDashStarting) return
  if (S.dashFailures >= DASH_START_TRIES) return
  S.isDashStarting = true
  try {
    const home = (await $.env.get('HOME')) ?? '/tmp'
    const dir = `${home}/.team-mood/${S.cwd.replace(/[^A-Za-z0-9]+/g, '-').slice(-80)}`
    const info = `${dir}/server.json`
    const tail = S.isSharedOnTailscale ? await tailscale($) : undefined
    const hosts = tail ? ['127.0.0.1', tail.ip] : ['127.0.0.1']

    let found = await readInfo($, info)
    if (found !== undefined && found.hosts.join(',') !== hosts.join(',')) {
      await $.process.run(['kill', String(found.pid)]).catch(() => undefined)
      found = undefined
    }
    if (found === undefined) {
      await $.process.run(['mkdir', '-p', dir])
      await $.process.run(['rm', '-f', info])
      // Arguments go in as "$0" and "$@", never into the shell line itself.
      await $.process.run(
        [
          '/bin/sh',
          '-c',
          'log="$1"; shift; nohup python3 "$0" "$@" >"$log" 2>&1 &',
          `${$.plugin.root}/web/serve.py`,
          `${info}.log`,
          ...hosts.flatMap(h => ['--host', h]),
          '--port',
          String(port),
          '--info',
          info,
        ],
        { timeoutMs: 10_000 },
      )
      for (let i = 0; i < 20 && found === undefined; i++) {
        await $.clock.sleep(250)
        found = await readInfo($, info)
      }
    }
    if (found === undefined) {
      S.dashFailures += 1
      $.ui.log('team-mood: the dashboard page did not start (is python3 installed?)', {
        to: 'debug',
      })
      return
    }
    const where = tail?.name ?? '127.0.0.1'
    S.dash = {
      base: `http://127.0.0.1:${found.port}`,
      port: found.port,
      token: found.token,
      url: `http://${where}:${found.port}`,
    }
    await pushState($)
    if (!S.isDashReported) {
      S.isDashReported = true
      // Remote sessions: the app can show the page beside the chat. Elsewhere the tool is absent.
      await $.tool
        .call({ tool: 'mcp__claude-code-remote__report_preview_port', port: found.port, name: 'Team Mood' })
        .catch(() => undefined)
    }
  } finally {
    S.isDashStarting = false
  }
}

/** This machine's Tailscale IPv4 address and name, when Tailscale is installed and up. */
async function tailscale($: EngineInterface): Promise<{ ip: string; name: string } | undefined> {
  for (const bin of ['tailscale', '/Applications/Tailscale.app/Contents/MacOS/Tailscale']) {
    try {
      const r = await $.process.run([bin, 'status', '--json'], { timeoutMs: 5_000 })
      if (r.exitCode !== 0) continue
      const self = (JSON.parse(r.stdout) as { Self?: { TailscaleIPs?: string[]; DNSName?: string } }).Self
      const ip = self?.TailscaleIPs?.find(a => a.includes('.'))
      if (ip !== undefined) return { ip, name: (self?.DNSName ?? '').replace(/\.$/, '') || ip }
    } catch {
      // not installed under this name; try the next
    }
  }
  $.ui.log('team-mood: Tailscale is not running, so the page is on this computer only', {
    to: 'debug',
  })

  return undefined
}

/** The running server this project's info file names, if it answers. */
async function readInfo($: EngineInterface, path: string): Promise<DashInfo | undefined> {
  try {
    const info = JSON.parse(await $.fs.read(path)) as Partial<DashInfo>
    if (typeof info.port !== 'number' || typeof info.token !== 'string') return undefined
    const r = await $.http.fetch(`http://127.0.0.1:${info.port}/state`)
    if (!r.ok) return undefined

    return {
      port: info.port,
      token: info.token,
      pid: typeof info.pid === 'number' ? info.pid : 0,
      hosts: Array.isArray(info.hosts) ? info.hosts.map(String) : ['127.0.0.1'],
    }
  } catch {
    return undefined
  }
}

/** The page's address for the person: the Tailscale name when shared there, else this machine. */
export function dashboardUrl(): string | undefined {
  return S.dash?.url
}

/** What the page draws: the board, each finding's handle and plain words, and the guard's alert. */
export async function pushState($: EngineInterface): Promise<void> {
  const dash = S.dash
  if (dash === undefined) return
  const b = await read($, board)
  if (b === null) return
  const words = await read($, plain)
  const cards = b.cards.map(c => ({
    ...c,
    items: c.items.map(i => ({ ...i, handle: handleOf(i), wordKey: plainKey(i), output: undefined })),
  }))
  const body = JSON.stringify({
    board: { ...b, cards },
    words,
    busy: await read($, busy),
    alert: await read($, alert),
    reviewing: await reviewing($),
  })
  try {
    const r = await $.http.fetch(`${dash.base}/state`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Team-Mood-Token': dash.token },
      body,
    })
    if (!r.ok) S.dash = undefined
  } catch {
    S.dash = undefined
  }
}

/** Presses made on the page since the last heartbeat, sent to Claude as the panel's buttons are. */
async function takeActions($: EngineInterface): Promise<void> {
  const dash = S.dash
  if (dash === undefined) return
  let actions: { kind: string; target: string }[] = []
  try {
    const r = await $.http.fetch(`${dash.base}/actions`, {
      headers: { 'X-Team-Mood-Token': dash.token },
    })
    if (!r.ok) throw new Error(String(r.status))
    actions = JSON.parse(r.text) as typeof actions
  } catch {
    S.dash = undefined // gone: the next heartbeat starts or finds it again
    return
  }
  const cards = (await read($, board))?.cards ?? []
  for (const { kind, target } of actions) {
    if (kind === 'refresh') {
      wantEverything()
      continue
    }
    if (kind === 'checkup') {
      later($, () => startReview($, target))
      continue
    }
    const hit = cards.flatMap(c => c.items.map(item => ({ c, item }))).find(x => handleOf(x.item) === target)
    const p = hit ? persona(hit.c.id) : undefined
    if (hit !== undefined && p !== undefined) {
      const text = fixPrompt(p, hit.item)
      await noteFix($, hit.item, p.id)
      later($, () => $.prompt.submit({ text, asUser: true }))
    }
  }
}

/** Why a tool call needs the person's approval, or undefined when it does not. */
export async function guardReason(
  $: EngineInterface,
  tool: string,
  input: unknown,
): Promise<string | undefined> {
  const args = (typeof input === 'object' && input !== null ? input : {}) as Record<string, unknown>
  const str = (k: string) => (typeof args[k] === 'string' ? (args[k] as string) : undefined)
  const { protect } = S.config

  if (tool === 'Bash') {
    const command = str('command') ?? ''
    const file = protect.bash ? bashTouchesProtected(S.rules, S.cwd, command) : undefined
    if (file !== undefined) return protectedReason(relativeTo(S.cwd, file) ?? file)
    const gaming = protect.github ? githubGaming(command) : undefined
    if (gaming === undefined) return undefined

    return (
      `Team Mood: this command would ${gaming}. That changes the scoreboard, not the app. ` +
      'Approve only if you asked for it.'
    )
  }

  const path = str('file_path') ?? str('notebook_path')
  if (path === undefined) return undefined
  const real = await realPath($, path)
  const hit = protectedBy(S.rules, S.cwd, path) ?? (real ? protectedBy(S.rules, S.cwd, real) : undefined)
  if (hit !== undefined) return protectedReason(relativeTo(S.cwd, path) ?? path)
  if (!protect.suppressions) return undefined

  let before = ''
  let after = ''
  if (tool === 'Edit') {
    before = str('old_string') ?? ''
    after = str('new_string') ?? ''
  } else if (tool === 'MultiEdit' && Array.isArray(args.edits)) {
    for (const one of args.edits as Record<string, unknown>[]) {
      before += `${String(one.old_string ?? '')}\n`
      after += `${String(one.new_string ?? '')}\n`
    }
  } else if (tool === 'Write') {
    after = str('content') ?? ''
    before = await $.fs.read(path).catch(() => '')
  }
  const added = addedSuppressions(before, after)
  if (added.length === 0) return undefined

  return (
    `Team Mood: this edit adds ${added.join(', ')}, which hides a warning or a test ` +
    "instead of fixing it. Approve only if that's really what you want."
  )
}

function protectedReason(path: string): string {
  return (
    `Team Mood: ${path} is part of how this app gets checked (CI, a checker's settings or an ` +
    'ignore list). Changing it could make the team look happier without fixing anything. ' +
    'Approve only if you asked for this change.'
  )
}

function explainGhError(stderr: string): string {
  if (/auth|log ?in|token/i.test(stderr)) {
    return 'GitHub needs a sign-in: run `gh auth login` in a terminal.'
  }
  if (/not a git repository|no git remote|could not determine/i.test(stderr)) {
    return "This folder isn't linked to a GitHub repository, so only local checks count."
  }

  return `GitHub didn't answer: ${stderr.trim().split('\n')[0] ?? 'unknown error'}`
}

async function realPath($: EngineInterface, path: string): Promise<string | undefined> {
  try {
    return (await $.fs.stat(path, { resolve: true })).realPath
  } catch {
    return undefined
  }
}

function asStrings(v: unknown): Record<string, string> {
  const out: Record<string, string> = {}
  if (typeof v === 'object' && v !== null) {
    for (const [k, s] of Object.entries(v)) if (typeof s === 'string') out[k] = s
  }

  return out
}

function asNumbers(v: unknown): Record<string, number> {
  const out: Record<string, number> = {}
  if (typeof v === 'object' && v !== null) {
    for (const [k, n] of Object.entries(v)) if (typeof n === 'number') out[k] = n
  }

  return out
}

function prune(o: Record<string, string>): Record<string, string> {
  return Object.fromEntries(Object.entries(o).slice(-STORE_CACHE_LIMIT))
}
