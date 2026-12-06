/**
 * The board's 37 words — and only those.
 *
 * Lifted from dsh-superworker's `locales/zh.ts` (its key-set source of truth) with the values reused verbatim.
 * The panels that were not ported contribute nothing here: `failure.*`, `overview.*`, `brief.*`, `config.*`
 * and `cell.stranded` are left out on purpose — the last one prints a `cycle retry … --drop` command that does
 * not exist in this repository, so shipping the word would offer a remedy nobody can run.
 *
 * `zh` is the source of truth and `en` is typed against it, so a key added to one and not the other is a
 * compile error rather than a screen with one word in the wrong language. This table has its own namespace: it
 * is registered nowhere near `dshSuperagent`'s 91 KB table.
 */

/** The key set. Adding a key here fails the build until `en` has it too. */
export const zh = {
  'state.done': '已交付',
  'state.running': '进行中',
  'state.todo': '未开始',
  'state.shelved': '等待处理',
  'state.ready': '可开工',
  'state.unknown': '状态未知',
  'tasks.emptyDoneHint': '已完成的任务被隐藏了，所以这里看起来是空的。',
  'tasks.emptyShowDone': '显示已完成',
  'tasks.emptyFiltered': '这个筛选下没有任务。用上方的项目筛选切回「全部项目」。',
  'state.next': '即将进线',
  'gate.manual': '手动节点',
  'gate.checkpoint': '检查点',
  'board.scope.aria': '作用域',
  'board.mode.aria': '这一页怎么画',
  'board.mode.map': '地图',
  'board.mode.detail': '明细',
  'board.row.go': '去这条会话',
  'map.region.aria': '整张图',
  'map.overview.aria': '全览 / 回到焦点',
  'map.refresh.aria': '重新读一遍',
  'map.card.aria': '{node} 的会话',
  'map.card.go': '再按一下去这条会话',
  'detail.folded.cells.one': ' 格',
  'detail.folded.cells.other': ' 格',
  'node.open': '开会话',
  'marks.running.elapsed': '进行中 · {elapsed}',
  'deps.owed.head': '前置节点 ',
  'deps.owed.tail': ' 个',
  'date.today': '今天',
  'date.yesterday': '昨天',
  'date.before-yesterday': '前天',
  'date.month-day': '{month}月{day}日',
  'span.seconds': '{seconds}秒',
  'span.minutes': '{minutes}分',
  'span.minutes-seconds': '{minutes}分{seconds}秒',
  'span.hours': '{hours}小时',
  'span.hours-minutes': '{hours}小时{minutes}分',
  'common.global': '全局',
  'view.nodes': '概览',
  'panel.crashed': '当前页面显示时出现错误。',
  'panel.not-enabled': '当前工作区的记录里还没有节点。',
} as const

/** Every word the board can say. */
export type WordKey = keyof typeof zh

/** One locale's table: same key set, another language. */
export type WordTable = Readonly<Record<WordKey, string>>

/** English, typed against `zh`. `deps.owed.head` is empty on purpose: English puts the whole phrase in `tail`. */
export const en: WordTable = {
  'state.done': 'Delivered',
  'state.running': 'Running',
  'state.todo': 'Not started',
  'state.shelved': 'Waiting',
  'state.ready': 'Ready',
  'state.unknown': 'State unknown',
  'tasks.emptyDoneHint': 'Finished tasks are hidden, which is why this looks empty.',
  'tasks.emptyShowDone': 'Show finished',
  'tasks.emptyFiltered': 'No tasks under this filter. Use the project picker above and switch back to all projects.',
  'state.next': 'Entering next',
  'gate.manual': 'Manual step',
  'gate.checkpoint': 'Checkpoint',
  'board.scope.aria': 'Scope',
  'board.mode.aria': 'How this page draws',
  'board.mode.map': 'Map',
  'board.mode.detail': 'List',
  'board.row.go': 'Go to this session',
  'map.region.aria': 'The whole drawing',
  'map.overview.aria': 'Overview / back to the focus',
  'map.refresh.aria': 'Read the record again',
  'map.card.aria': 'Session for {node}',
  'map.card.go': 'press again to go to this session',
  'detail.folded.cells.one': ' cell',
  'detail.folded.cells.other': ' cells',
  'node.open': 'Open session',
  'marks.running.elapsed': 'Running · {elapsed}',
  'deps.owed.head': '',
  'deps.owed.tail': ' prerequisites owed',
  'date.today': 'Today',
  'date.yesterday': 'Yesterday',
  'date.before-yesterday': 'Two days ago',
  'date.month-day': '{month}/{day}',
  'span.seconds': '{seconds}s',
  'span.minutes': '{minutes}m',
  'span.minutes-seconds': '{minutes}m {seconds}s',
  'span.hours': '{hours}h',
  'span.hours-minutes': '{hours}h {minutes}m',
  'common.global': 'Global',
  'view.nodes': 'Board',
  'panel.crashed': 'An error occurred while displaying this page.',
  'panel.not-enabled': 'Superworker is not enabled in this workspace.',
}

/**
 * Substitutes `{name}` placeholders from `params`, in one pass.
 *
 * A placeholder with no value is left standing rather than replaced with `undefined` or dropped: seeing
 * `{node}` on a card is a visible defect, while a card that says "the session for" is a silent lie.
 */
export function fillParams(text: string, params?: Readonly<Record<string, string | number>>): string {
  if (params === undefined) return text
  return text.replace(/\{(\w+)\}/g, (whole, name: string) => {
    const value = params[name]
    return value === undefined ? whole : String(value)
  })
}
