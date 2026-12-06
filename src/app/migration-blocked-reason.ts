/**
 * Schema 12, written but not yet run: `router_task.blocked_reason`, so a stopped task can still explain itself after a
 * restart.
 *
 * The reason a task is not running currently lives only in the row's status and in the gate that refused it. A restart
 * would lose the second half: the row would read blocked and nobody could say why. This column is that memory. It is
 * nullable and additive — old rows read `NULL`, which means "no reason recorded", never "blocked for no reason".
 *
 * The up and down steps are exported separately and called by nothing: the Runtime still runs schema 11 until the gate is
 * wired. Running them is a deliberate act, and `down` restores the exact pre-up shape (the column and its values gone,
 * every other column untouched).
 * @module dsh-superagent/src/app/migration-blocked-reason
 */
import type { Store } from './store.ts'

/** The schema this column belongs to. Kept beside the steps so a caller cannot apply them at the wrong version by accident. */
export const BLOCKED_REASON_VERSION = 12

type Database = Pick<Store['db'], 'exec' | 'prepare'>

const columns = (db: Database): readonly string[] =>
  (db.prepare('PRAGMA table_info(router_task)').all() as unknown as { name: string }[]).map(column => column.name)

/** Whether the column is already there. Safe to call on a database from any version. */
export function hasBlockedReason(db: Database): boolean {
  return columns(db).includes('blocked_reason')
}

/** Add the column and its index. Idempotent: a second call reports `present`. */
export function upBlockedReason(db: Database): 'added' | 'present' {
  if (hasBlockedReason(db)) return 'present'
  db.exec('ALTER TABLE router_task ADD COLUMN blocked_reason TEXT')
  // Partial index: only rows that actually carry a reason are indexed, which is what the panel filters on.
  db.exec('CREATE INDEX IF NOT EXISTS router_task_blocked ON router_task(blocked_reason) WHERE blocked_reason IS NOT NULL')
  return 'added'
}

/**
 * Remove the column and its index, restoring the schema-11 shape. Refuses rather than guessing when the column is absent
 * in a way that suggests a different database was opened.
 */
export function downBlockedReason(db: Database): 'dropped' | 'absent' {
  if (!hasBlockedReason(db)) return 'absent'
  db.exec('DROP INDEX IF EXISTS router_task_blocked')
  try {
    db.exec('ALTER TABLE router_task DROP COLUMN blocked_reason')
  } catch (error) {
    throw new Error(`could not drop router_task.blocked_reason (SQLite must support DROP COLUMN): ${error instanceof Error ? error.message : String(error)}`,
      { cause: error })
  }
  return 'dropped'
}