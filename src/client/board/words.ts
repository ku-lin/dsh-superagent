/**
 * Fact → sentence, for the words the board prints.
 *
 * Trimmed from dsh-superworker's `words.ts`: only the functions the ported drawings call survive. Two are
 * deliberately absent rather than ported and unused:
 *
 * - `strandedTitle` prints `cell.stranded`, whose sentence contains a `cycle retry … --drop` command that
 *   does not exist in this repository; offering an unrunnable remedy is worse than saying nothing.
 * - the issue/pool/legacy words belong to panes that were not ported.
 *
 * Everything here reads a reading and a translator only: no DOM, no clock beyond what it is handed.
 */
import type { DayParts, DepsReading, ElapsedParts, GateReading, NodeReading, NodeState } from './reading.ts'
import { clock, dayParts, elapsedParts } from './reading.ts'
import type { WordKey } from './keys.ts'
import type { Translate } from './locale.tsx'

/**
 * Pick the singular spelling at exactly one, the other spelling everywhere else.
 *
 * Chinese has one form and English has two, so a table ships both; a language with more forms would need
 * this widened, and none does today.
 */
export function unit(t: Translate, one: WordKey, other: WordKey, n: number): string {
  return t(n === 1 ? one : other)
}

/** What each of a node's three states reads as. */
export const NODE_WORDS: Readonly<Record<NodeState, WordKey>> = {
  todo: 'state.todo',
  shelved: 'state.shelved',
  completed: 'state.done',
}

/** What each of the three gate kinds reads as; the shelved gate says the state's own word. */
const GATE_WORDS: Readonly<Record<GateReading['kind'], WordKey>> = {
  shelved: 'state.shelved',
  manual: 'gate.manual',
  checkpoint: 'gate.checkpoint',
}

/** A node's state, in words. */
export function nodeWord(t: Translate, state: NodeState): string {
  return t(NODE_WORDS[state])
}

/** Which kind of person-wait this is, in words. */
export function gateWord(t: Translate, gate: GateReading): string {
  return t(GATE_WORDS[gate.kind])
}

/** The cell's gate: which word, since when. */
export function gateTitle(t: Translate, node: NodeReading, at: Date): string {
  if (node.gate === null) return ''
  const word = gateWord(t, node.gate)
  return node.gate.since === null ? word : `${word} · ${timeOf(t, node.gate.since, at)}`
}

/** The dependency sentence in pieces: the number stays separate so the panel can style it. */
export interface DepsSentence {
  /** The whole sentence, for a tooltip or any place that prints it flat. */
  readonly said: string
  /** What stands before the number; empty in a language that leads with the number. */
  readonly head: string
  /** How many prerequisites are owed; `null` for the ready sentence, which carries no number. */
  readonly count: number | null
  /** What stands after the number. */
  readonly tail: string
}

/**
 * What a node says on the dependency field: ready to start, or how many prerequisites are owed.
 *
 * Which of the two it is comes from the reading itself (`readDeps`); this side only says it.
 */
export function depsSentence(t: Translate, deps: DepsReading): DepsSentence {
  if (deps.ready) return { said: t('state.ready'), head: '', count: null, tail: '' }
  const count = deps.count ?? 0
  const head = t('deps.owed.head')
  const tail = t('deps.owed.tail')
  return { said: `${head}${String(count)}${tail}`, head, count, tail }
}

/** No moment to name is no day to name: the panel prints nothing where a day would stand. */
export function dayLabel(t: Translate, parts: DayParts | null): string {
  if (parts === null) return ''
  if (parts.unit === 'today') return t('date.today')
  if (parts.unit === 'yesterday') return t('date.yesterday')
  if (parts.unit === 'before-yesterday') return t('date.before-yesterday')
  return t('date.month-day', { month: parts.month, day: parts.day })
}

/** The one moment a card prints: which day, and the clock time. */
export function timeOf(t: Translate, moment: Date | null, at: Date): string {
  return moment === null ? '--' : `${dayLabel(t, dayParts(moment, at))} ${clock(moment)}`
}

/**
 * How long something took, said once: the model decided the unit (`elapsedParts`), the table says the words.
 * The number carries no verb — the pane already says what is running.
 */
export function elapsedOf(t: Translate, seconds: number | null): string {
  const parts: ElapsedParts | null = elapsedParts(seconds)
  if (parts === null) return '--'
  if (parts.unit === 'seconds') return t('span.seconds', { seconds: parts.value })
  if (parts.unit === 'minutes') {
    return parts.rest === 0
      ? t('span.minutes', { minutes: parts.value })
      : t('span.minutes-seconds', { minutes: parts.value, seconds: parts.rest })
  }
  return parts.rest === 0
    ? t('span.hours', { hours: parts.value })
    : t('span.hours-minutes', { hours: parts.value, minutes: parts.rest })
}
