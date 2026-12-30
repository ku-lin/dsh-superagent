/** Shared identity and bounded message format for automatic worker completion copies. */
export interface WorkerCompletion {
  routerId: string
  workerId: string
  title: string
  turn: number
  report: string
  /**
   * Why a turn that did not finish is being reported anyway.
   *
   * Absent for an ordinary completed turn. Present with the committed `turn/end` reason (aborted, blocked,
   * max-tokens) turns the copy into a clearly-labelled partial: the hand-off produced prose, and the Router is the only
   * party that can decide what to do about a turn that stopped on its own.
   */
  ended?: string
}
/**
 * A worker turn has one Router-bound copy, whichever hand-off or observer found it, and whether it finished or was cut
 * short. One identity per turn is what stops a turn that later looks reportable from speaking twice.
 */
export function workerCompletionKey({ routerId, workerId, turn }: Pick<WorkerCompletion, 'routerId' | 'workerId' | 'turn'>): string {
  if (!routerId || !workerId || !Number.isSafeInteger(turn) || turn < 0) throw new Error('Invalid worker completion identity')
  return `worker-answer:${routerId}:${workerId}:turn:${turn}`
}
/** Final prose must contain a result rather than just announce future work. */
export function meaningfulWorkerAnswer(answer: string | undefined): boolean {
  const text = answer?.trim()
  if (!text) return false
  const planned = /^(?:plan\s*[:：]|next steps?[:：]|计划\s*[:：]|接下来(?:我)?(?:会|将)|i(?:['’]ll| will) (?:now )?(?:start|begin|proceed|first|take a look|look|inspect|check|read|continue|work on)\b)/iu
  return !planned.test(text)
}
export const WORKER_REPORT_CHARS = 8_000
/** Keep identity outside the report budget; truncation counts Unicode code points, never half an emoji. */
export function workerCompletionText(completion: WorkerCompletion): string {
  const points = Array.from(completion.report.trim())
  const text = points.slice(0, WORKER_REPORT_CHARS).join('')
  const truncated = points.length > WORKER_REPORT_CHARS
    ? `\n\n[报告已截断：原文 ${points.length} 字符，保留 ${WORKER_REPORT_CHARS} 字符；完整报告见 worker 会话 ${completion.workerId} 的第 ${completion.turn} 轮。]` : ''
  const partial = completion.ended !== undefined
  const header = partial ? `Worker 部分回复（本轮未正常完成，结束原因：${completion.ended}）` : 'Worker 完成回复'
  const label = partial ? '本轮已写出的报告（可能不完整）：' : '最终报告：'
  return `${header}\nworker: ${completion.workerId}\n标题: ${completion.title}\nturn: ${completion.turn}\n\n${label}\n${text}${truncated}`
}
/** A watched turn that ended without completing and left no report at all. */
export interface WorkerAbandonment {
  routerId: string
  workerId: string
  title: string
  turn: number
  reason: string
}
/** Stable id of the single message telling the Router that this turn ended with nothing to hand back. */
export function workerAbandonmentKey({ routerId, workerId, turn }: Pick<WorkerAbandonment, 'routerId' | 'workerId' | 'turn'>): string {
  if (!routerId || !workerId || !Number.isSafeInteger(turn) || turn < 0) throw new Error('Invalid worker abandonment identity')
  return `worker-abandoned:${routerId}:${workerId}:turn:${turn}`
}
/**
 * The absence of a report is itself news: without it a hand-off whose turn was cut short mid-tool simply stops being
 * watched and the Router waits forever. The text says what ended, names the turn, and refuses to read as completion.
 */
export function workerAbandonmentText(abandonment: WorkerAbandonment): string {
  return `Worker 本轮未正常完成，且没有写出可回报的结论\nworker: ${abandonment.workerId}\n标题: ${abandonment.title}\nturn: ${abandonment.turn}`
    + `\n\n结束原因：${abandonment.reason}\n`
    + '这不是完成回复：该轮在留下报告之前结束，工作成果未知。请检查 worker 会话后决定重新指示、更换 worker 或结束这项工作。'
}
