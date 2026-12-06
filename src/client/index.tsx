/** Browser plugin entry point registering Settings, the management panel, Plugin Manager config view and virtual Router group. */
import { useCallback, useEffect, useRef } from 'react'
import type { Context } from '@deepseek-ai/cordis'
import type { MainPanelId } from '@deepseek-ai/dsh-client-ui-layout/client'
import type { SettingsSectionOwnerProps } from '@deepseek-ai/dsh-client-ui-settings/client'
import type {} from '@deepseek-ai/dsh-client-locale/client'
// Registers the sidebar's own slot names (`sidebar.footer.action` among them) with the slot registry's type union.
import type {} from '@deepseek-ai/dsh-client-ui-sidebar/client'
// Declares the conversation-header corner and the right pane's tab seat, which this plugin also registers into.
import type {} from './slot-seats.ts'
import type {} from '@deepseek-ai/dsh-client-ui-renderer/client'
import type {} from '@deepseek-ai/dsh-client-ui-workspace/client'
import type {} from '@deepseek-ai/dsh-client-ui-settings/client'
import type { PluginConfigViewProps } from '@deepseek-ai/dsh-client-ui-plugin-manager/client'
import type { ISessions } from '@deepseek-ai/dsh-api-session-controller/client'
import type { SessionId } from '@deepseek-ai/dsh-session/types'
import { openKnownSession, SessionNavigationError } from '../navigation.ts'
import { App } from './app.tsx'
import { PluginConfig, usePageForm } from './deployment.tsx'
import { en, zh } from './locales.ts'
import { RouterFooterAction } from './router-footer.tsx'
import { RouterWorkspacePanel } from './router-panel.tsx'
import { RouterRefreshAction } from './router-refresh.tsx'
import { TaskRail } from './task-rail.tsx'
import { defaultTreeStyle } from './trajectory-default.ts'
import { loadSessionTitles, mountSessionLinks } from './session-links.ts'
import { mountStyles } from './styles.ts'
import { WorkspaceAction } from './workspace-action.tsx'
import { mountBoardStyles } from './board/styles.ts'
import type { T } from './text.ts'

type ClientContext = Context & { sessions: ISessions }
const NS = 'dshSuperagent'
const PANEL_ID = 'dsh-superagent' as MainPanelId
const ENTRY = 'dsh-superagent'
/** The right pane's tab kind this plugin owns; the keyed seat draws whatever page of it the host opens. */
const RAIL_KIND = 'dsh-superagent-tasks'

/** Mounted panel wrapper; cancels any pending Session navigation when a new one starts or the panel unmounts. */
function Mounted({ ctx, t }: { ctx: ClientContext; t: T }) {
  const pending = useRef<AbortController>(undefined)
  useEffect(() => () => { pending.current?.abort() }, [])
  const openSession = useCallback(async (id: string) => {
    pending.current?.abort()
    const request = new AbortController(); pending.current = request
    try {
      await openKnownSession(ctx.sessions, id as SessionId, target => { ctx.uiWorkspace.openSession(target) }, request.signal)
    } catch (error) {
      // The router owns its own Session, which the client catalog does not always list; open it directly then.
      if (error instanceof SessionNavigationError && error.code === 'not-listed') {
        ctx.uiWorkspace.openSession(id as SessionId)
        return
      }
      if (error instanceof SessionNavigationError) throw new Error(t(error.code === 'not-ready' ? 'sessionListNotReady' : 'sessionNotListed'))
      throw error
    }
  }, [ctx, t])
  const form = usePageForm(ctx.get('configForms')?.get<Record<string, unknown>>(ENTRY))
  return <App t={t} sessions={ctx.sessions} openSession={openSession} deploymentForm={form} />
}

export const inject = ['slots', 'locale', 'layout', 'sessions', 'uiWorkspace']
/** Registers the Settings section, management panel, Router group, and the Plugin Manager config view; `configForms` is optional (without it, machine settings are read-only). */
export function apply(ctx: ClientContext): void {
  // Before any slot renders: the sidebar foot renders outside the panel's React tree, so the panel's own <style> never
  // reached it and the Router button there fell back to user-agent button styling. See styles.ts.
  mountStyles()
  // The board's own two sheets (the token ladder first, then the cascade). Mounted here rather than from the board
  // component because the panel can render into more than one React tree, and a stylesheet that lives inside one of
  // them never reaches the other — the same reason `mountStyles` exists.
  mountBoardStyles()
  ctx.effect(() => ctx.locale.register(NS, { zh, en }), 'dsh-superagent: dictionaries')
  // dsh-process-tree's own default renders every tool call as generated Python source; the panel's conversations are
  // about what the Router did, so the default moves to a plain outline unless the person has already chosen a style.
  defaultTreeStyle()
  const t = ctx.locale.bind(NS)
  /** Open a listed Session the way a native row does; a Session the catalog omits still opens directly. */
  const openSession = (id: string): void => {
    void openKnownSession(ctx.sessions, id as SessionId, target => { ctx.uiWorkspace.openSession(target) },
      new AbortController().signal).catch((error: unknown) => {
      if (error instanceof SessionNavigationError && error.code === 'not-listed') ctx.uiWorkspace.openSession(id as SessionId)
      else ctx.logger.warn('dsh-superagent could not open a router Session: %s', String(error))
    })
  }
  // The Router's conversation names the worker it is talking about; that title opens the conversation. DSH's Markdown
  // renderer drops a `dsh:` link, so the title is matched in the transcript instead (see session-links.ts). The titles
  // come from the Router's own rows and from the management catalog, because a worker is listed in its own Workspace.
  ctx.effect(() => mountSessionLinks(openSession, loadSessionTitles),
  'dsh-superagent: Session links in the Router conversation')
  ctx.slots.inject('main', () => ctx.slots.register({ name: 'main', key: PANEL_ID, locale: NS, inject: () => ({}) },
    (props: { t: T }) => <Mounted ctx={ctx} t={props.t} />))
  ctx.slots.inject('settings.section', () => ctx.slots.register({ name: 'settings.section', id: ENTRY, order: 36,
    label: () => t('superagentSettings'), locale: NS },
    (props: SettingsSectionOwnerProps & { t: T }) => <RouterWorkspacePanel t={props.t} close={props.close}
      openSession={id => { props.close(); openSession(id) }}
      openPanel={() => { props.close(); ctx.layout.selectPanel(PANEL_ID) }} />))
  ctx.slots.inject('plugins.row.config', () => ctx.slots.register({ name: 'plugins.row.config', key: `${ENTRY}#${ENTRY}`, locale: NS },
    (props: PluginConfigViewProps & { t: T }) => <PluginConfig t={props.t} view={props.view} form={props.form} />))
  // The Router's own door in the sidebar foot. It opens the conversation; it does not list or hide anything, so it can
  // never disagree with the native group that lists the same conversations.
  ctx.slots.inject('sidebar.footer.action', () => ctx.slots.register({ name: 'sidebar.footer.action', id: ENTRY, locale: NS },
    (props: { t: T; wide?: boolean }) => <RouterFooterAction t={props.t} wide={props.wide}
      openSession={openSession} openPanel={() => { ctx.layout.selectPanel(PANEL_ID) }} />))
  // One hover entry on a sidebar Session row: open the page where this session's task is read and acted on. The seat
  // carries a session id and no workspace id, so a "new task in this workspace" would have nothing to bind to.
  ctx.slots.inject('sidebar.workspaces.session.row.action', () => ctx.slots.register({
    name: 'sidebar.workspaces.session.row.action', id: `${ENTRY}-tasks`, order: 300, locale: NS },
  (props: { t: T }) => <WorkspaceAction t={props.t} openPanel={() => { ctx.layout.selectPanel(PANEL_ID) }} />))
  // Open the committed successor through workspace navigation; cancellation keeps a later header change in control.
  const openRefreshedSession = async (id: string, signal?: AbortSignal): Promise<void> => {
    const request = signal ?? new AbortController().signal
    try {
      await openKnownSession(ctx.sessions, id as SessionId, target => { ctx.uiWorkspace.openSession(target) }, request)
    } catch (error) {
      if (request.aborted) return
      if (error instanceof SessionNavigationError && error.code === 'not-listed') {
        ctx.uiWorkspace.openSession(id as SessionId)
        return
      }
      if (error instanceof SessionNavigationError) throw new Error(t('sessionListNotReady'))
      throw error
    }
  }
  // The host always draws the session corner, even when blank successors hide the title and actions row.
  ctx.slots.inject('conversation.session.header.actions', () => ctx.slots.register({
    name: 'conversation.session.header.actions', id: `${ENTRY}-refresh`, order: 90, locale: NS, priority: 1 },
    (props: { t: T; sessionId?: string }) => <RouterRefreshAction t={props.t} sessionId={props.sessionId}
      openSession={openRefreshedSession} />))
  // The unfinished work the Router is driving, as its own right-pane tab: a column of its own, so it can never squeeze a
  // conversation title or a worker name. Keyed like the other pane tabs the host dispatches through this seat.
  //
  // Two stages, as the pane's own contract requires: registering the TYPE (`id`/`kind`/`title`) is what puts a tab in the
  // strip's add menu and lets `openTab(kind)` name it at all, and the keyed seat below is only the body that type draws.
  // A seat registration alone would be invisible — nothing would ever be added to the strip to dispatch it.
  ctx.effect(() => {
    const registry = ctx.get('sidebarRightTabs') as
      { register(definition: { id: string; kind: string; title: (address: string) => string
        guide?: readonly { id: string; order: number; title: () => string; description?: () => string }[] }): () => void } | undefined
    // A host without the right pane (an older client, or a profile that dropped it) simply has no rail: registering a
    // type nothing can draw would be dead weight, so this stands down instead of throwing during activation.
    if (registry === undefined) return () => {}
    return registry.register({
      id: ENTRY, kind: RAIL_KIND, title: () => t('taskRailTitle'),
      guide: [{ id: `${ENTRY}-tasks`, order: 20, title: () => t('taskRailTitle'),
        description: () => t('taskRailGuide') }],
    })
  }, 'dsh-superagent: task rail tab type')
  ctx.slots.inject('sidebar.right.pane.tab', () => ctx.slots.register({
    name: 'sidebar.right.pane.tab', key: ENTRY, locale: NS },
    (props: { t: T }) => <TaskRail t={props.t} />))
}
