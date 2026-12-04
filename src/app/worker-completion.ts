/** Shared identity and bounded message format for automatic worker completion copies. */
export interface WorkerCompletion {
  routerId: string
  workerId: string
  title: string
  turn: number
  report: string
}
/** A completed turn has one identity regardless of which hand-off or observer found it. */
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
  return `Worker 完成回复\nworker: ${completion.workerId}\n标题: ${completion.title}\nturn: ${completion.turn}\n\n最终报告：\n${text}${truncated}`
}
