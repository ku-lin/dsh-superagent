/**
 * One entry on a sidebar Session row: open the Router's task view.
 *
 * The host's workspace list gives this seat one session id and a title, and no workspace id; the Router's own rows are
 * project-scoped, not workspace-scoped, so "create a task in this workspace" has nothing to bind to yet. What this can
 * honestly do is open the page where the work is read and acted on — the session it sits on is named there, in the
 * conversation column.
 * @module dsh-superagent/src/client/workspace-action
 */
import type { T } from './text.ts'

export function WorkspaceAction(props: { readonly t: T; readonly openPanel: () => void }): React.ReactElement {
  const label = props.t('tasksViewOpen')
  return <button type="button" className="sa-workspace-action" aria-label={label} title={label}
    onClick={props.openPanel}>{props.t('tasksOpenWorkerShort')}</button>
}