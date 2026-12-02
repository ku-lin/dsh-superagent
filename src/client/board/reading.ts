/**
 * The board's own reading of a work record: types, then the judgments that turn a record into a card.
 *
 * Lifted from dsh-superworker's `src/model/` (contract, records, format, graph, reading) and merged into
 * one file so the port has a single barrel and no `../model/index.ts` dependency. Pure: no DOM, no React,
 * no clock. `everySourceIs` is deliberately dropped — it judges four host sources this plugin never
 * publishes, so keeping it would describe a reading nobody can supply.
 */
/**
 * The model layer's outward shapes: what goes in is the four records plus a
 * moment; what comes out is the reading at that moment.
 *
 * The input is the records' own shapes, all four passed in verbatim — no
 * field renamed, no default filled in. Readings are always given as lists:
 * when a reading has nothing at all, an empty list is produced, never a `0`
 * for someone to print.
 */
/** What the model needs: the four records, plus "read up to which moment". */
export interface RecordsAtMoment {
  /** Keys are node ids; entries are the records verbatim. */
  readonly nodes: Readonly<Record<string, SuperworkerNode>>
  readonly cycles: readonly SuperworkerCycle[]
  readonly instructions: readonly SuperworkerInstruction[]
  /** The issue pool reading's own input: which entries are on the books is decided by each one's discovered moment. */
  readonly issues: Readonly<Record<string, SuperworkerIssue>>
  /**
   * The issue pool's weight table, when this host could read it: not one of the four records, but
   * the issue plugin's own declaration of how each tier counts, carried in beside them because the
   * pool reading is computed from both. `null` (or absent) means no table was obtained — and then
   * the reading says so rather than inventing a weight.
   */
  readonly poolWeights?: PoolWeights | null
  readonly at: Date
}

/**
 * A card's own state, only three words. A card currently worked on by some
 * cycle is still `todo`: who is working it is recorded in the cycle's
 * holdings (see {@link NodeReading.running}); the two facts each get their
 * own field.
 */
export type NodeState = 'todo' | 'shelved' | 'completed'

/**
 * The one bucket a card sits in on the boards: the reading its frame, ring and mark are all drawn
 * from. Judged once per node, from the criteria the reading already holds — the gate, the line's
 * hold, the card's own state — so the drawing layer maps a bucket to a class and never re-judges.
 *
 * What a bucket is called on the screen is a word, and words are the client's business; this is
 * the bucket and nothing else.
 *
 * `fault` is this port's one addition: dsh-superworker's record has no failed state, this plugin's
 * board does (`blocked`), and a blocked row drawn as "not started" would hide where the work is
 * stuck. See `bucketOf` for the single field it reads.
 */
export type NodeBucket = 'gate' | 'run' | 'shelved' | 'todo' | 'fault' | 'done'

/**
 * Where a card stands in the triage order the board draws its page in, 0 first: a card that wants a
 * person, then one in someone's hands, then what may start, then what still owes a prerequisite, and
 * only then what has already settled.
 *
 * An order over the one classification rather than a second one: the two halves of `todo` are the
 * only place a rank says more than its {@link NodeBucket}, and "ready" is the reading's own answer,
 * not a judgment made again here.
 */
export type NodeRank = 0 | 1 | 2 | 3 | 4

/**
 * The human gate: when a node needs a person. Which of the three it is plus a moment, all criteria
 * in the records — no new data here.
 *
 * The kind is the whole fact. What a reader calls it is a word, and words are the client's business
 * (see `src/client/words.ts`): a reading that carried the word as well as the kind would carry two
 * spellings of one fact, and only one of them could be the reader's language.
 */
export interface GateReading {
  readonly kind: 'shelved' | 'manual' | 'checkpoint'
  /** That moment; `null` when the records have no such moment — none is invented. */
  readonly since: Date | null
}

/** One step a node has taken, at that moment. */
export interface StepReading {
  /** Which cycle took this step; an empty id when the cycle's record has no id. */
  readonly cycleId: string
  readonly node?: string
  /** When the step started, cut by the moment: not yet started means absent. */
  readonly startedAt: Date | null
  /** When the step ended, cut by the moment: not yet ended means absent. */
  readonly endedAt: Date | null
  readonly result?: string
  /** How long the step took; `null` when either end is missing. */
  readonly seconds: number | null
}

/** One node's reading at that moment. */
export interface NodeReading {
  readonly id: string
  readonly title?: string
  readonly state: NodeState
  /**
   * Running: at that moment some cycle holds it and it is not yet completed;
   * the cycle records' holdings are the authority.
   */
  readonly running: boolean
  /**
   * Ready to start: itself `todo`, every dependency completed, and no cycle
   * holding it. All three conditions are required.
   */
  readonly ready: boolean
  /** The word the record itself wrote, verbatim; absent when not written. */
  readonly recordStatus?: string
  /** The mode this node runs in, verbatim. */
  readonly mode?: string
  /** Which session this node was opened on: carried out when the record itself has the field, absent otherwise. */
  readonly session?: string
  /** The dependencies written in the record, verbatim, not one dropped. */
  readonly dependencies: readonly string[]
  /** The dependencies not yet completed at that moment: not one of them counts as completed. */
  readonly openDependencies: readonly string[]
  /** Ids of the cycles holding it at that moment, in record order. */
  readonly heldBy: readonly string[]
  /** The holdings' own moment: when it was first picked up; `null` when unrecorded or not yet reached. */
  readonly heldSince: Date | null
  /** Creation moment, cut by that moment. */
  readonly createdAt: Date | null
  /** Completion moment, cut by that moment. */
  readonly completedAt: Date | null
  /** When its own step started. */
  readonly startedAt: Date | null
  /** When its own step ended. */
  readonly endedAt: Date | null
  /** How long its own step took. */
  readonly seconds: number | null
  /** How long it has been running (up to that moment); `null` when not running or the moment is absent. */
  readonly elapsedSeconds: number | null
  /** The shelved moment: the verdict step's end moment; `null` when there is none (not 0). */
  readonly parkedSince: Date | null
  /** The steps it has taken. */
  readonly steps: readonly StepReading[]
  /** The cycles that passed through it. */
  readonly cycleIds: readonly string[]
  /** The human gate: which kind, and which moment, if this node needs a person; `null` when it does not. */
  readonly gate: GateReading | null
  /**
   * The one moment this card speaks of: the gate's moment, else the pick-up, else the step's end,
   * else the delivery, else the creation.
   *
   * Which moment is news about this card is a judgment of the reading's, made once here; a card
   * drawn on a board prints this field and does not pick among the moments again.
   */
  readonly stampAt: Date | null
}

/**
 * What a node answers on the dependency field: whether it may start, or how
 * many prerequisites it still owes.
 *
 * Which of the two belongs to a node is stated by the reading's own `ready`;
 * the UI does not re-judge the three conditions. Completed, running, and
 * shelved nodes owe no such answer — dependencies are written only for work
 * not yet started.
 *
 * The sentence itself is not here: a reader's wording differs per language, so
 * the client spells it from these two facts (`src/client/words.ts`).
 */
export interface DepsReading {
  /** Whether it is the ready-to-start answer. */
  readonly ready: boolean
  /** The owed-prerequisite count in the not-ready answer; the ready one has no number. */
  readonly count: number | null
}

/** A cycle holding at that moment. */
export interface HoldingReading {
  readonly nodeId: string
  /** When the hold was taken; `null` when unrecorded or not yet reached. */
  readonly since: Date | null
}

/** Derived 3-state view of a cycle: holding nodes (`running`), blocked at a human gate (`waiting`), or idle. */
export type CycleState = 'running' | 'waiting' | 'idle'

/** One cycle's reading at that moment. */
export interface CycleReading {
  readonly id: string
  readonly title?: string
  /** Derived state at that moment: running (holding nodes), waiting (human gate on last step), or idle. */
  readonly state: CycleState
  readonly holding: readonly HoldingReading[]
  /** The steps it has walked by that moment (a step not yet ended in the records does not count as walked). */
  readonly path: readonly StepReading[]
  /** Its last walked step at that moment; `null` if it has walked none. */
  readonly lastStep: StepReading | null
  /** Ids of the nodes parked under it: which nodes it stopped at, waiting for a person. */
  readonly parked: readonly string[]
}

/**
 * One group on the instruction ledger: the section piled by scope. A key as
 * the group head, a stack of entries beneath.
 *
 * The key is read in exactly one place, where readings are produced: the
 * globals first, then each cycle in record order, then the entries a cycle
 * name could not be read for; empty groups are not collected. What the head
 * says is the client's business — the key is what identifies the bucket, and
 * one of them is headed by a cycle's own id, which is a record's word and
 * reads the same in every language.
 */
export interface InstructionGroupReading {
  /** This group's id: `global` / the bound cycle (`cycle:<cycle id>`). */
  readonly key: string
  /** The entries in this group: still-counting ones first, newly spoken ones first. */
  readonly entries: readonly InstructionReading[]
}

/** One instruction's reading at that moment. */
export interface InstructionReading {
  readonly id: string
  readonly text?: string
  /** The note the record itself wrote, verbatim; absent when not written. */
  readonly note?: string
  /** The scope, verbatim: global / bound to a cycle, plus any other spellings the records carry; absent when not written. */
  readonly scope?: string
  /** Which cycle it is bound to; `null` when unbound. */
  readonly cycleId: string | null
  /** When it was spoken, cut by that moment. */
  readonly saidAt: Date | null
  /** When it was closed, cut by that moment: not yet closed at that moment means absent. */
  readonly closedAt: Date | null
  /** The word the record itself wrote, verbatim (legacy old values come out verbatim too, no folding); absent when not written. */
  readonly recordState?: string
  /**
   * Whether it still stands at that moment: the word says `live`, and no
   * already-reached moment has collected it.
   */
  readonly standing: boolean
  /** Whether it applies at that moment: the scope says "whose head this sentence counts on". */
  readonly inScope: boolean
  /** In force = spoken (hence present in the reading) + still standing + in scope. */
  readonly inForce: boolean
}

/** Each of the four columns on the word table, mutually exclusive: a node appears in exactly one. */
export interface ColumnReadings {
  readonly completed: readonly NodeReading[]
  /** Running: held by some cycle at that moment and not yet completed. */
  readonly running: readonly NodeReading[]
  /** Shelved: parked waiting for a person at that moment; when there are none, the column is an empty list — not drawn, and no 0 written. */
  readonly shelved: readonly NodeReading[]
  /** Not started: in play, not yet completed, and nobody working it (running nodes are not in this column). */
  readonly todo: readonly NodeReading[]
  /** Ready: the half of not-started whose dependencies are all completed and which nobody holds. */
  readonly ready: readonly NodeReading[]
  /** The half with uncompleted prerequisites. */
  readonly blocked: readonly NodeReading[]
}

/** An edge on the dependency field: `from` is the prerequisite, `to` the node waiting on it, and `span` how many layers apart the two are (at least 1). */
export interface GraphEdge {
  readonly from: string
  readonly to: string
  readonly span: number
}

/**
 * The dependency field's reading at that moment: a layered graph.
 *
 * A node's layer number is its longest-path tier: it stands one layer to the
 * right of its deepest prerequisite.
 */
export interface GraphReading {
  /** The nodes in each layer, in record order. Empty when there are no nodes at all. */
  readonly layers: readonly (readonly NodeReading[])[]
  readonly maxDepth: number
  readonly edges: readonly GraphEdge[]
}

/** The four states of an issue in the pool, the records' own words. */
export type IssueState = 'open' | 'acknowledged' | 'rejected' | 'resolved'

/** One issue at that moment. */
export interface IssueReading {
  readonly id: string
  readonly title?: string
  /** The severity tier, verbatim. */
  readonly severity?: string
  /**
   * How many times that tier counts in the weight table; `null` when no table was obtained, and `0`
   * when the table has no such tier. No table is not a weight of zero: the two read differently.
   */
  readonly weight: number | null
  /** Which state it sits in at that moment: the record's own word, `open` when not yet written down by that moment. */
  readonly status: IssueState
  /** The word the record itself wrote, verbatim; absent when not written. */
  readonly recordStatus?: string
  readonly module?: string
  /** Who reported it. */
  readonly source?: string
  /** The verdict. */
  readonly decision?: string
  /** Whether this issue weighs on the line: `false` when the verdict exempts it from the scale — still on the books, still standing, just left out of the weighted sum. */
  readonly payable: boolean
  /** When it was discovered, cut by that moment: not yet discovered at that moment means absent. */
  readonly discoveredAt: Date | null
  /** Last modified moment, cut by that moment. */
  readonly updatedAt: Date | null
  readonly checkCount: number | null
  readonly files: readonly string[]
  readonly description?: string
  readonly suggestion?: string
  readonly reason?: string
  readonly planPath?: string
}

/** One pile in the issue pool: the issues under one state. */
export interface IssueGroupReading {
  /** Which state this pile holds; what it is called is the client's word. */
  readonly key: IssueState
  /** Whether this pile counts as still owed by the pool: the two standing piles count, the two set-down piles do not. */
  readonly standing: boolean
  /** The issues in this pile, ordered as in {@link PoolReading}. */
  readonly entries: readonly IssueReading[]
  readonly count: number
  /** This pile's weighted sum: non-paying issues stay out of the sum; `null` when a term could not be weighed (no table). */
  readonly weight: number | null
}

/**
 * The weight table: how many times a tier written in the pool counts.
 *
 * Its one home is the issue plugin's own declaration (`SEVERITY_WEIGHTS` in that plugin's storage
 * layer), which is also what its `issue weight` command adds up by. Nothing else writes the numbers
 * down: the host reads that declaration, and this layer is handed the table rather than looking for
 * it in the records.
 */
/** The issue pool's reading at that moment. */
export interface PoolReading {
  /** The policy line: the number a cycle set via `issue_pool_weight_limit`; `null` when no record sets it — 0 is never printed. */
  readonly line: number | null
  /** The table the weights were read by: `null` when none was obtained, and then no weight is printed at all. */
  readonly weights: PoolWeights | null
  readonly rows: readonly IssueReading[]
  /** The four piles, in the order a reader meets them; empty piles are not collected. */
  readonly groups: readonly IssueGroupReading[]
  /**
   * The issues still owed: open followed by acknowledged. The pool's weight
   * is the weight of the entries in this list that enter the sum; the list is
   * collected whether or not a weight table was obtained — without one, every
   * weight on it is `null`.
   */
  readonly standing: readonly IssueReading[]
  /** The weighted sum of the standing issues, non-paying ones excluded; `null` when the weight table cannot be read. */
  readonly weight: number | null
  /** Four counts, plus a total. */
  readonly census: PoolCensus
}

/** The issue pool's counts. */
export interface PoolCensus {
  /** How many issues are on the books in total. */
  readonly total: number
  /** How many are standing in total. */
  readonly standing: number
  readonly open: number
  readonly acknowledged: number
  readonly rejected: number
  readonly resolved: number
}

/** The project reading at that moment. */
export interface ProjectReading {
  readonly at: Date
  readonly nodes: readonly NodeReading[]
  /** The same readings keyed by id. */
  readonly nodeById: Readonly<Record<string, NodeReading>>
  readonly columns: ColumnReadings
  readonly cycles: readonly CycleReading[]
  /** The same readings keyed by id. */
  readonly cycleById: Readonly<Record<string, CycleReading>>
  /** The instructions in force at that moment. */
  readonly instructions: readonly InstructionReading[]
  /** The dependency field at that moment: who blocks whom. */
  readonly graph: GraphReading
  readonly pool: PoolReading
}

/**
 * The raw records: field-for-field copies of the four record files' own
 * fields — no field renamed, no unit converted, no moment folded, and any
 * other fields a record carries come along untouched — plus the result shape
 * the host half hands back from one fetch.
 *
 * One thing here is not a record: {@link PoolWeights}, the issue pool's weight table. It sits on this
 * file because it travels with the reading rather than inside any collection, and because this is the
 * one module the host half's compile face includes (see `tsconfig.host.json`) — the host has to name
 * the table's shape to carry it, and a second alias for the shape would be one name too many.
 *
 * This is the model layer's bottom layer: apart from that shape it describes only the records
 * themselves and imports nothing; the host and browser halves both take these
 * shapes from here in turn (on the host side via `src/host/contract.ts`).
 */

/**
 * The weight table: how many times a tier written in the pool counts.
 *
 * Its one home is the issue plugin's own declaration of it (`SEVERITY_WEIGHTS` in that plugin's
 * storage layer), which is also what its `issue weight` command adds up by. Nothing else writes those
 * numbers down: the host half reads that declaration (`src/host/pool-weights.ts`), hands the table
 * over with the reading, and every weighted reading is derived from this one copy.
 */
export type PoolWeights = Readonly<Record<string, number>>

/** The outcome of one source's fetch this round. */
export type SuperworkerSourceState =
  /** Fetched; the collection holds its content. */
  | 'read'
  /** The workspace has no such piece (not listed in the directory). */
  | 'missing'
  /** Listed but unreadable: not readable JSON text, or an error midway. */
  | 'unusable'
  /**
   * The only record directory here is the older layer this reader does not
   * open: nothing was fetched, and no file of that layer was parsed to produce
   * the empty collections this state travels with.
   */
  | 'legacy'

/**
 * Which record layer one fetch answered for. `records` is the layer this
 * reader reads — present and read, or simply absent, which is the ordinary
 * empty reading. `legacy` says the workspace's records sit only in the older
 * layer, and it is a state of its own rather than an empty reading because the
 * two mean different things on the screen: "nothing happened here" and "this
 * workspace needs a migration before anything can be shown" are not one
 * answer, and the panel draws the second one's notice from this state alone.
 */
export type SuperworkerReadingState = 'records' | 'legacy'

/** A node in the records: fields copied from the record, value types as written by whichever spelling actually appears in the record. */
export interface SuperworkerNode {
  readonly title?: string
  readonly tags?: readonly string[]
  /** The mode this node runs in, e.g. `auto`／`manual`／`checkpoint`. */
  readonly mode?: string
  /** The node's current verdict: `completed`／`shelved`／`todo`. */
  readonly status?: string
  /** The record writes it as text; copied as such. */
  readonly weight?: string
  readonly dsh_session?: string
  /** The list of prerequisite node ids; each one a dependency edge. */
  readonly dependencies?: readonly string[]
  readonly created_at?: string | null
  readonly completed_at?: string | null
  /** The moment a human approved this delivery; it counts only at or after that delivery. */
  readonly approved_at?: string | null
  readonly updated_at?: string | null
  readonly [field: string]: unknown
}

/** One step walked on a cycle. */
export interface SuperworkerStep {
  readonly node?: string
  readonly started_at?: string | null
  readonly ended_at?: string | null
  readonly result?: string | null
  readonly [field: string]: unknown
}

/** The entry where a cycle holds a node. */
export interface SuperworkerHolding {
  readonly id?: string
  readonly since?: string | null
  readonly [field: string]: unknown
}

/** One cycle in the records. */
export interface SuperworkerCycle {
  readonly id?: string
  readonly title?: string
  readonly status?: string
  readonly tags?: readonly string[]
  readonly created_at?: string | null
  readonly updated_at?: string | null
  /** The policies this cycle hangs: keys and values as in the record. */
  readonly policies?: Readonly<Record<string, unknown>>
  /** Who is working it: the list-of-holdings spelling. */
  readonly holding?: readonly SuperworkerHolding[]
  /** Who is working it: the single-value spelling. */
  readonly current_node?: string | null
  /** The hold moment paired with `current_node`, the record's verbatim text. */
  readonly current_started_at?: string | null
  /** The steps this cycle has walked, in record order. */
  readonly path?: readonly SuperworkerStep[]
  readonly [field: string]: unknown
}

/** One instruction in the records. */
export interface SuperworkerInstruction {
  readonly id?: string
  readonly text?: string
  readonly scope?: string
  /** Which kind of object this instruction lands on. */
  readonly target?: string
  readonly state?: string
  /** Which cycle it binds to; `null` when unbound. */
  readonly cycle?: string | null
  /** Which node it binds to; `null` when unbound. */
  readonly node?: string | null
  /** Which round it takes effect in; `null` when unrecorded. */
  readonly round?: number | null
  /** At which beat it takes effect; `null` when unrecorded. */
  readonly stage?: number | null
  readonly said_by?: string
  readonly at?: string | null
  readonly resolved_at?: string | null
  readonly resolved_by?: string | null
  readonly superseded_by?: string | null
  readonly note?: string | null
  /** Stop after walking so many nodes; only a few entries in the records carry this number. */
  readonly stop_after_nodes?: number | null
  readonly applied_rounds?: readonly unknown[]
  readonly applied?: readonly unknown[]
  readonly [field: string]: unknown
}

/** One issue in the pool. */
export interface SuperworkerIssue {
  readonly id?: string
  readonly title?: string
  /** The severity tier. */
  readonly severity?: string | null
  readonly status?: string
  readonly module?: string
  /** Who reported it. */
  readonly source?: string | null
  /** The verdict. */
  readonly decision?: string | null
  readonly discovered?: string | null
  readonly updated_at?: string | null
  readonly check_count?: number | null
  readonly files?: readonly string[]
  readonly functions?: readonly string[]
  readonly description?: string | null
  readonly suggestion?: string | null
  readonly reason?: string | null
  readonly plan_path?: string | null
  readonly [field: string]: unknown
}

/** The key of each of the four sources in a fetch result, one-to-one with the records' own top-level collections. */
export type RecordSourceKey = 'nodes' | 'cycles' | 'instructions' | 'issues'

/** The result of one fetch. */
export interface SuperworkerReading {
  /** Which workspace root this reading was taken from — the caller-named one, or this session's own when none was named. Absolute path. */
  readonly workspaceRoot: string
  /** The directory layer holding the records, workspace-relative. */
  readonly recordPath: string
  /**
   * Which record layer this reading answers for ({@link SuperworkerReadingState}).
   * On `legacy` every source below answers `legacy` and every collection is
   * empty: the content area's whole job in such a workspace is the migration
   * notice, and nothing else is drawn from this reading.
   */
  readonly state: SuperworkerReadingState
  /**
   * Each of the four sources' outcome this round, keyed by {@link RecordSourceKey}.
   * Sources that could not be fetched yield empty collections below: the panel draws "absent from the records".
   */
  readonly sources: Readonly<Record<RecordSourceKey, SuperworkerSourceState>>
  /**
   * The issue pool's weight table, read off the issue plugin's own declaration of it — the same
   * constant its `issue weight` command adds up by. Not one of the four records and not a record
   * field: it travels with the reading because every weighted reading is computed from it.
   * `null` when this host could not obtain it, and then no weight is printed anywhere.
   */
  readonly poolWeights: PoolWeights | null
  /** Keys are node ids. */
  readonly nodes: Readonly<Record<string, SuperworkerNode>>
  readonly cycles: readonly SuperworkerCycle[]
  readonly instructions: readonly SuperworkerInstruction[]
  /** Keys are issue ids. */
  readonly issues: Readonly<Record<string, SuperworkerIssue>>
}

/**
 * How a moment and a span are measured.
 *
 * This module measures; it does not speak. A span's wording differs per language, so what is given
 * here is the *shape* of a duration — which unit it falls in, how many of that unit — and the client
 * says it. The only spellings that stay here are the ones that read the same in every language:
 * digits and the `--` that marks an absent value.
 *
 * When the moment is absent, an "absent" shape is given (`null`, or `--`) rather than a `0` that
 * reads as "exactly zero". Everything is based on the moment the caller provides; this module never
 * takes the current time itself. A span is measured between the two moments handed in — "how long ago
 * was it" is not a shape given here, because nothing on the panel asks it.
 */
export function two(n: number): string {
  return (n < 10 ? '0' : '') + String(n)
}

export function clock(moment: Date | null): string {
  return moment ? `${two(moment.getHours())}:${two(moment.getMinutes())}` : '--'
}

/** Which unit a span is said in, how many of it, and how much of the smaller unit is left over. */
export interface ElapsedParts {
  readonly unit: 'seconds' | 'minutes' | 'hours'
  /** Whole units the span is said in. */
  readonly value: number
  /** Whole minutes left past the hours, or whole seconds left past the minutes; `0` in the seconds unit. */
  readonly rest: number
}

/**
 * The unit a span is said in: under a minute goes to seconds, a whole minute but under an hour to
 * minutes and the seconds left past them, beyond that to hours and the minutes left past them.
 * Floored, never rounded — a window saying how long it has run may not claim a minute it has not run
 * yet. No span — or a moment not yet reached — has no unit at all.
 */
export function elapsedParts(seconds: number | null): ElapsedParts | null {
  if (seconds === null || seconds < 0) return null
  const whole = Math.floor(seconds)
  if (whole < 60) return { unit: 'seconds', value: whole, rest: 0 }
  if (whole < 3600) return { unit: 'minutes', value: Math.floor(whole / 60), rest: whole % 60 }
  return { unit: 'hours', value: Math.floor(whole / 3600), rest: Math.floor((whole % 3600) / 60) }
}

/**
 * Which day a moment fell on: today, yesterday, the day before, or a calendar date.
 *
 * One member per arm rather than a shared `'today' | 'yesterday' | 'before-yesterday'` literal: the
 * three relative days carry nothing and the calendar day carries a month and a day, and a
 * discriminant that is itself a union of three does not narrow to the other arm once its members
 * have been excluded — the reader would then be looking for a month on "today".
 */
export type DayParts =
  | { readonly unit: 'today' }
  | { readonly unit: 'yesterday' }
  | { readonly unit: 'before-yesterday' }
  | { readonly unit: 'date'; readonly month: number; readonly day: number }

/** The day that moment fell on, measured against the caller's own moment; `null` when there is none. */
export function dayParts(moment: Date | null, at: Date): DayParts | null {
  if (moment === null) return null
  const today = new Date(at.getFullYear(), at.getMonth(), at.getDate())
  const then = new Date(moment.getFullYear(), moment.getMonth(), moment.getDate())
  const diff = Math.round((today.getTime() - then.getTime()) / 86400000)
  if (diff === 0) return { unit: 'today' }
  if (diff === 1) return { unit: 'yesterday' }
  if (diff === 2) return { unit: 'before-yesterday' }
  return { unit: 'date', month: moment.getMonth() + 1, day: moment.getDate() }
}

/**
 * The dependency reading: who blocks whom.
 *
 * A node's layer number takes the longest path: it stands one layer to the
 * right of its deepest prerequisite. A dependency pointing at something no
 * longer on the books is skipped here — a prerequisite that cannot be placed
 * blocks nobody; if the data loops back to the node itself, the walk stops
 * there.
 */
/**
 * Each id's depth: the longest prerequisite path that stays inside `ids`.
 *
 * The one longest-path walk in this repo. A prerequisite outside `ids` is skipped rather than
 * counted — the universe is the caller's, and what it does not hold cannot stand to anyone's left.
 * A loop back to the id itself stops the walk there instead of recursing forever.
 *
 * @param ids - The ids to place, in the caller's own order.
 * @param up - Each id's prerequisites; an id absent from the map has none.
 */
export function depthsOf(ids: readonly string[], up: ReadonlyMap<string, readonly string[]>): Map<string, number> {
  const inside = new Set(ids)
  const depth = new Map<string, number>()
  const walking = new Set<string>()

  const walk = (id: string): number => {
    const held = depth.get(id)
    if (held !== undefined) return held
    if (walking.has(id)) return 0
    walking.add(id)
    let deepest = 0
    for (const prerequisite of up.get(id) ?? []) {
      if (!inside.has(prerequisite)) continue
      deepest = Math.max(deepest, walk(prerequisite) + 1)
    }
    walking.delete(id)
    depth.set(id, deepest)
    return deepest
  }

  for (const id of ids) walk(id)
  return depth
}

export function readGraph(nodes: readonly NodeReading[]): GraphReading {
  const depends = new Map<string, readonly string[]>()
  for (const node of nodes) depends.set(node.id, node.dependencies)

  const ids = nodes.map((node) => node.id)
  const depth = depthsOf(ids, depends)

  let maxDepth = -1
  for (const node of nodes) maxDepth = Math.max(maxDepth, depth.get(node.id) ?? 0)

  const layers: NodeReading[][] = []
  for (let level = 0; level <= maxDepth; level += 1) layers.push([])
  for (const node of nodes) layers[depth.get(node.id) ?? 0]?.push(node)

  const edges: GraphEdge[] = []
  for (const node of nodes) {
    const to = node.id
    for (const from of node.dependencies) {
      if (!depends.has(from)) continue
      edges.push({ from, to, span: (depth.get(to) ?? 0) - (depth.get(from) ?? 0) })
    }
  }

  return { layers, maxDepth, edges }
}

/**
 * What a node answers on the dependency field: ready to start, or how many
 * prerequisites are still owed.
 *
 * Ready-to-start trusts only the reading's own value — a running node's state
 * is also `todo` and its owed prerequisites may be down to none; assembling
 * the answer from other fields would print a node currently in someone's
 * hands as ready to start. Completed, running, and shelved nodes owe no such
 * answer and say nothing.
 *
 * The wording is the client's (`src/client/words.ts`): this hands over the two
 * facts and nothing else.
 */
export function readDeps(node: NodeReading): DepsReading | null {
  if (node.ready) return { ready: true, count: null }
  if (node.state !== 'todo' || node.running || node.openDependencies.length === 0) return null
  return { ready: false, count: node.openDependencies.length }
}

/**
 * Two judgments the panel needs before it can put words on the screen: whether
 * the four sources all landed on the same outcome, and which nodes a cycle's
 * detail section collects.
 *
 * Judging belongs to this layer; the drawing layer only consumes the results:
 * these two take readings only and touch no DOM, so they can be measured and
 * pinned down here and nowhere else.
 */
/** The keys of the detail's five groups: shelved, running, ready, not started, completed. */
export type DetailGroupKey = 'shelved' | 'run' | 'ready' | 'wait' | 'done'

/**
 * The one bucket a card sits in: the per-node reading the boards' marks are all drawn from.
 *
 * The gate decides first — a cell that wants a person wants one whatever else it is also doing.
 * The shelved verdict is its own bucket (the mark for waiting); a manual or checkpoint gate is the
 * gate bucket. Then the line's hold, then the card's own state: `todo` and `done` never meet, so
 * their order judges nothing.
 *
 * The criteria are the vocabulary's, judged here and nowhere else: which class a bucket wears on
 * each board is the drawing layer's own mapping.
 */
export function bucketOf(node: NodeReading): NodeBucket {
  if (node.gate !== null) return node.gate.kind === 'shelved' ? 'shelved' : 'gate'
  if (node.running) return 'run'
  if (node.state === 'completed') return 'done'
  /* This port's one addition to the vocabulary: dsh-superworker has no failed state in its record,
   * but this plugin's board carries `blocked` rows, and drawing a blocked row as "not started" erases
   * exactly the reading a person opens the pane for — where the work is stuck. Nothing else is
   * re-judged: the row's own record said `blocked`, and that is all this reads. */
  return node.recordStatus === 'blocked' ? 'fault' : 'todo'
}

/**
 * Where a card stands in the triage order: the bucket's own order, with the two halves of `todo`
 * kept apart — what may start outranks what still owes a prerequisite.
 *
 * The order is read off {@link bucketOf} rather than judged a second time, so the two readings of
 * one card cannot drift apart. It is an order and not a priority: a delivered card is not
 * unimportant, it is finished.
 */
export function rankOf(node: NodeReading): NodeRank {
  const bucket = bucketOf(node)
  // A fault ranks with the gate: both are "a person has to look at this", not "work in flight".
  if (bucket === 'gate' || bucket === 'shelved' || bucket === 'fault') return 0
  if (bucket === 'run') return 1
  if (bucket === 'todo') return node.ready ? 2 : 3
  return 4
}

/**
 * Which lines a cell belongs to: every line that has walked it, in record order, plus any line holding
 * it right now.
 *
 * One criterion, judged here and consumed everywhere the question comes up — the detail's sections,
 * the line's own parked count, and the map's ink all read this and not `cycleIds` / `heldBy` on
 * their own. The record lists the walkers in the order they came, so the line the cell happened
 * before stands first; a re-run leaves a second walker, and that line walked the cell too. A hold
 * has not landed in `cycleIds` yet, so a line in whose hand the cell is belongs to it as well.
 */
export function ownersOf(node: NodeReading): readonly string[] {
  const owners = [...node.cycleIds]
  for (const holder of node.heldBy) {
    if (!owners.includes(holder)) owners.push(holder)
  }
  return owners
}

/** Whether that line has this cell: see {@link ownersOf}. */
export function belongsTo(node: NodeReading, cycleId: string): boolean {
  return node.cycleIds.includes(cycleId) || node.heldBy.includes(cycleId)
}

/**
 * Which line to name when a session is opened for this cell: the last line that walked it.
 *
 * The port's call carries a line and a cell, and for a cell that may start there is nothing else to
 * read the line off: a ready cell is held by nobody (`heldBy` is empty by definition, which is
 * one of its three conditions), and a dispatch prompt lands at `<launch>/<line>/<cell>/` — the record
 * keeps no index pointing from a cell back to its lines. So the line that left this cell standing
 * here is the one a fresh round belongs to.
 *
 * `null` when no line has ever touched the cell: there is no line to open the session under, and the
 * panel draws no action rather than guessing one.
 *
 * Only this cell's own record is read. A line's `active` flag says whether the line is in service,
 * which is a different question — the panel answers the one it was asked.
 */
export function dispatchCycleOf(node: NodeReading): string | null {
  const last = node.cycleIds[node.cycleIds.length - 1]
  return last ?? null
}

/**
 * A line's own state, in one word: `running` (holding nodes), `waiting` (stopped at a human gate),
 * or `idle`. Computed once on `CycleReading.state`.
 */
export function lineStateOf(cycle: CycleReading): CycleState {
  return cycle.state
}

/**
 * Whether all four sources landed on the same outcome.
 *
 * When there is not a single source (this reading has not listed any yet), it
 * does not count: the empty set and "all of them are" are two different
 * things — the former has not been read, the latter is the conclusion drawn
 * from reading.
 */
/**
 * Which nodes a scope's own detail section collects: those it walked through,
 * and those it is holding right now — or, for the whole-workspace scope, every
 * node in that section.
 *
 * The scope is a filter and nothing else, so the unfiltered case is the same
 * expression with nothing taken out rather than a second list of its own: the
 * map and the list answer "which cells are in scope" once, here.
 *
 * The completed section sorts newest completion first — reading top to
 * bottom, the reader goes from just-finished to finished long ago.
 * @param cycle - The line to collect for; `null` for the whole workspace.
 */
export function nodesOf(key: DetailGroupKey, cycle: CycleReading | null, project: ProjectReading): readonly NodeReading[] {
  const mine = (list: readonly NodeReading[]): readonly NodeReading[] =>
    cycle === null ? list : list.filter((node) => belongsTo(node, cycle.id))
  if (key === 'shelved') return mine(project.columns.shelved)
  if (key === 'run') return mine(project.columns.running)
  if (key === 'ready') return mine(project.columns.ready)
  if (key === 'wait') return mine(project.columns.blocked)
  return mine(project.columns.completed)
    .slice()
    .sort((left, right) => (right.completedAt?.getTime() ?? 0) - (left.completedAt?.getTime() ?? 0))
}