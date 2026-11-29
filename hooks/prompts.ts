import type { MoodItem } from '../types'

import type { PersonaConfig } from './config'

const NO_GAMING =
  "Fix the real cause: don't weaken, skip or switch off any check, test, CI workflow or " +
  "ignore list to make it go away, and don't close the issue yourself; the check that " +
  'found it should confirm the fix.'

const ENDING = 'Then explain in simple terms what you changed and why it matters.'

/** What "Fix this" sends Claude. */
export function fixPrompt(p: PersonaConfig, item: MoodItem): string {
  const cares = p.focus ? ` (What the ${p.name} cares about: ${p.focus})` : ''
  if (item.kind === 'issue') {
    return (
      `The ${p.name} is unhappy about issue #${item.number} ("${item.title}"). ` +
      `Read it with \`gh issue view ${item.number}\` and fix the underlying problem in the code. ` +
      `${ENDING} ${NO_GAMING}${cares}`
    )
  }
  if (item.kind === 'finding') {
    return (
      `The ${p.name} found a problem while reviewing the code: "${item.title}" ` +
      `(${item.where || 'location not given'}). ${item.plain ?? ''} ` +
      `Fix the underlying problem. ${ENDING} Don't weaken, skip or switch off any check, test ` +
      `or ignore list to make it go away: the ${p.name} will look at the code again afterwards.${cares}`
    )
  }
  if (item.command === 'secret scan') {
    return (
      `The ${p.name} is unhappy: the secret scan found what look like passwords or keys ` +
      `written into the code at:\n${item.output ?? ''}\n\nMove each one out of the code ` +
      '(for example into an environment variable), and tell me which keys should be replaced ' +
      `because they were exposed. ${ENDING} ${NO_GAMING}`
    )
  }
  const name = item.title.replace(/^Local check failing: /, '')

  return (
    `The ${p.name} is unhappy: the local check "${name}" fails. Run \`${item.command ?? ''}\` ` +
    `to see the problem and fix the underlying code. Its last output ended with:\n` +
    `${item.output ?? ''}\n\n${ENDING} ${NO_GAMING}${cares}`
  )
}

/** What `/team-mood fix` and the page take for an item: the issue number, or the check's name as a slug. */
export function handleOf(item: MoodItem): string {
  if (item.number !== undefined) return String(item.number)

  return item.title
    .replace(/^Local check failing: /, '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-|-$/g, '')
}
