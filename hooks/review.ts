/**
 * A persona's own review of the code: what its reviewer is asked, and how its answer
 * becomes findings. Pure, so the shape of a review is testable without an agent.
 */
import type { PersonaConfig } from './config'

export type Severity = 'critical' | 'high' | 'medium' | 'low'

export const SEVERITY_WEIGHT: Record<Severity, number> = { critical: 10, high: 6, medium: 3, low: 1 }

export type Finding = {
  id: string
  title: string
  /** One or two sentences an owner who isn't an engineer understands. */
  explanation: string
  /** A file and line, e.g. src/api/login.ts:42. */
  where: string
  severity: Severity
  foundAt: string
}

/** What `.team-mood/findings/<persona>.json` holds: committed, so everyone sees the same team. */
export type FindingsFile = {
  persona: string
  reviewedAt: string
  /** The commit the review read, when the project is a git repository. */
  commit?: string
  findings: Finding[]
  /** Findings that a later check found gone, newest first (kept for the history). */
  resolved: (Finding & { resolvedAt: string })[]
}

export const FINDINGS_DIR = '.team-mood/findings'

export function findingsPath(cwd: string, persona: string): string {
  return `${cwd}/${FINDINGS_DIR}/${persona}.json`
}

const ANSWER_SHAPE =
  '{"findings": [{"id": "...", "title": "...", "explanation": "...", "where": "path:line", ' +
  '"severity": "critical|high|medium|low"}]}'

/** The task a persona's reviewer is given. */
export function reviewPrompt(p: PersonaConfig, previous: Finding[], maxFindings: number): string {
  const earlier =
    previous.length === 0
      ? ''
      : '\n\nProblems you reported last time. Check each: if it is still there, report it again ' +
        'with the same id; if it is gone, leave it out.\n' +
        previous.map(f => `- id ${f.id}: ${f.title} (${f.where})`).join('\n')

  return (
    `You are the ${p.name} on the small team building this app. ` +
    `What you look for: ${p.focus || 'anything that would hurt the people using the app.'}\n\n` +
    'Review this project\'s code from that angle: the whole codebase, not just recent changes. ' +
    'Read the code; change nothing.' +
    earlier +
    `\n\nReport at most ${maxFindings} problems, the ones that matter most, most serious first. ` +
    'Only report problems you actually found in this code, never general advice. For each:\n' +
    '- title: a few plain words\n' +
    '- explanation: one or two sentences the app\'s owner, who is not an engineer, understands: ' +
    'what could go wrong for the people using the app, and why it matters. No jargon.\n' +
    '- where: the file and line, e.g. src/api/login.ts:42\n' +
    '- severity: critical, high, medium or low\n' +
    '- id: the id from last time if it is the same problem; leave it out for a new one\n\n' +
    'If nothing is worth reporting, return an empty list. ' +
    `End your answer with only this JSON, nothing after it:\n${ANSWER_SHAPE}`
  )
}

/** The task of checking whether one finding is gone, after Claude tried to fix it. */
export function verifyPrompt(p: PersonaConfig, f: Finding): string {
  return (
    `You are the ${p.name} on the team building this app. Earlier you reported this problem:\n` +
    `"${f.title}" at ${f.where}: ${f.explanation}\n\n` +
    'Someone has just tried to fix it. Read the code (the place named and anything related) and ' +
    'decide whether the problem is really gone. Change nothing. A fix that hides the problem ' +
    '(switching off a check, skipping a test, an ignore comment) does not count.\n\n' +
    'End your answer with only this JSON: {"fixed": true|false, "why": "one plain sentence"}'
  )
}

/** The last JSON object in an answer that has `key`, or undefined. */
function lastJson(text: string, key: string): Record<string, unknown> | undefined {
  const fenced = [...text.matchAll(/```(?:json)?\s*([\s\S]*?)```/g)].map(m => m[1] ?? '')
  const tail = text.lastIndexOf(`{"${key}"`) >= 0 ? text.slice(text.lastIndexOf(`{"${key}"`)) : ''
  const loose = text.slice(text.lastIndexOf('{', text.lastIndexOf(`"${key}"`)))
  for (const candidate of [...fenced.reverse(), tail, loose]) {
    const end = candidate.lastIndexOf('}')
    if (end < 0) continue
    try {
      const parsed: unknown = JSON.parse(candidate.slice(candidate.indexOf('{'), end + 1))
      if (typeof parsed === 'object' && parsed !== null && key in parsed) {
        return parsed as Record<string, unknown>
      }
    } catch {
      // not this one
    }
  }

  return undefined
}

const SEVERITIES = new Set<string>(['critical', 'high', 'medium', 'low'])
const str = (v: unknown, max: number) => (typeof v === 'string' ? v.trim().slice(0, max) : '')

/**
 * The findings in a reviewer's answer, ids kept for problems seen before and minted for new
 * ones; undefined when the answer holds no readable list (the old findings then stand).
 */
export function parseFindings(
  answer: string,
  previous: Finding[],
  now: string,
  mint: (i: number) => string,
): Finding[] | undefined {
  const json = lastJson(answer, 'findings')
  if (json === undefined || !Array.isArray(json.findings)) return undefined
  const before = new Map(previous.map(f => [f.id, f]))
  const out: Finding[] = []
  json.findings.forEach((raw: unknown, i) => {
    if (typeof raw !== 'object' || raw === null) return
    const r = raw as Record<string, unknown>
    const title = str(r.title, 140)
    if (title === '') return
    const old = before.get(str(r.id, 60))
    const severity = SEVERITIES.has(str(r.severity, 10).toLowerCase())
      ? (str(r.severity, 10).toLowerCase() as Severity)
      : 'medium'
    out.push({
      id: old?.id ?? mint(i),
      title,
      explanation: str(r.explanation, 600),
      where: str(r.where, 200),
      severity,
      foundAt: old?.foundAt ?? now,
    })
  })

  return out
}

/** A check's verdict, or undefined when the answer can't be read (the finding then stays). */
export function parseVerdict(answer: string): { isFixed: boolean; why: string } | undefined {
  const json = lastJson(answer, 'fixed')
  if (json === undefined || typeof json.fixed !== 'boolean') return undefined

  return { isFixed: json.fixed, why: str(json.why, 300) }
}

/** A new review's findings over the old file: what disappeared moves to `resolved`. */
export function nextFindingsFile(
  old: FindingsFile | undefined,
  persona: string,
  findings: Finding[],
  now: string,
  commit: string | undefined,
): FindingsFile {
  const kept = new Set(findings.map(f => f.id))
  const gone = (old?.findings ?? []).filter(f => !kept.has(f.id)).map(f => ({ ...f, resolvedAt: now }))

  return {
    persona,
    reviewedAt: now,
    ...(commit === undefined ? {} : { commit }),
    findings,
    resolved: [...gone, ...(old?.resolved ?? [])].slice(0, 50),
  }
}

/** The file with one finding moved to `resolved`, after a check found it gone. */
export function resolveFinding(file: FindingsFile, id: string, now: string): FindingsFile {
  const hit = file.findings.find(f => f.id === id)
  if (hit === undefined) return file

  return {
    ...file,
    findings: file.findings.filter(f => f.id !== id),
    resolved: [{ ...hit, resolvedAt: now }, ...file.resolved].slice(0, 50),
  }
}

/**
 * Whether a prompt that reached the main conversation is one of this mod's reviewers reporting
 * back: the engine hands a finished agent's answer to the session, which would start a turn
 * about it. The answer is already on the card, so it is dropped. Only prompts no person typed.
 */
export function isOwnReport(originKind: string, text: string, ownAgentIds: Iterable<string>): boolean {
  if (originKind === 'composer' || originKind === 'plugin') return false
  for (const id of ownAgentIds) if (id.length >= 6 && text.includes(id)) return true

  return false
}
