/** Main plugin entry: mounts the Runtime and provides its restart callback for deployment account changes. */
import type { Context } from '@deepseek-ai/cordis'
import { appendFile } from 'node:fs/promises'
import { join } from 'node:path'
import type {} from '@deepseek-ai/dsh-settings'
import { Runtime } from './app/runtime.ts'
import { Config, machineOf, type DeploymentConfig } from './deployment.ts'

export const name = 'dsh-superagent'
// `sessions` is injected because the Router refresh flushes one Session's log before archiving it; without the
// declaration the service is not reachable on `ctx` and the flush throws "cannot get property without inject".
export const inject = ['agents', 'sessions', 'sessionController', 'sessionPersistence', 'workspaceRegistry', 'permissionPresets', 'tools', 'systemPrompt', 'skills', 'webServer', 'llm', 'subprocess']
export { Config }
export async function apply(ctx: Context, config: DeploymentConfig): Promise<void> {
  const machine = machineOf(config)
  // The management panel provides its own settings UI, so disable DSH's auto-generated settings page.
  ctx.inject(['settings'], child => { child.effect(() => child.settings.configure({ auto: false }, ctx.fiber)) })
  // Volatile limits update in place without a restart; account changes restart dsh-superagent. DSH's settings service stops
  // serving this entry while dsh-superagent restarts and rereads it only on a configuration write, so trigger `describe()`
  // after restart to keep open configuration forms editable without a page reload.
  // TODO: drop the read once DSH's settings service rereads an entry whose plugin becomes active again.
  const restart = (): void => {
    ctx.fiber.restart().then(() => { ctx.get('settings')?.describe() }).catch((error: unknown) => { ctx.logger.error('dsh-superagent restart failed: %s', String(error)) })
  }
  try {
    const runtime = new Runtime(ctx, machine, restart)
    ctx.effect(() => async () => { await runtime.stop() })
    // app/context-relief.ts is intentionally NOT installed: it drops the oldest span without archiving it, which loses
    // decisions permanently and violates the Router contract that archiving must succeed before context is replaced.
    // Router context reduction goes through app/router-refresh.ts instead; a future deterministic relief must archive
    // the dropped span into the project knowledge base first.
    await runtime.ready
    // A state directory another process holds keeps the plugin mounted and its routes answering; the panel reports the wait.
    ctx.logger.info(runtime.lockWait ? 'dsh-superagent is waiting for the state directory lock of another process; the panel reports the wait'
      : runtime.configured() ? 'dsh-superagent ready; the Superagent sidebar entry opens the management panel'
        // A deployment with no Source at all is ready too: nothing polls, and a Ticket a person hands it still runs.
        : runtime.setup?.sourceless ? 'dsh-superagent ready without a Source: the Router and its workers run, and nothing polls for work'
          : `dsh-superagent is waiting for setup: ${runtime.setupProblem?.detail ?? ''}`)
  } catch (error) {
    // A mount that fails during a live reload is otherwise visible only in the host's console, and the plugin then answers
    // 404 with no trace of why. Leave the reason beside the state the operator already watches.
    if (typeof config.stateDir === 'string' && config.stateDir !== '') {
      await appendFile(join(config.stateDir, 'apply-error.log'),
        `${new Date().toISOString()} ${String(error)}\n${error instanceof Error ? error.stack ?? '' : ''}\n`).catch(() => {})
    }
    throw error
  }
}
export type { Deployment, DeploymentConfig } from './deployment.ts'
export { DEFAULT_ROLE_CARDS, ROLE_CARD_IDS, RoleCardSchema, cardMatches, filterAllowedSkills, filterAllowedTools, nextRound, parseRoleCard, requireDeclaredSkill, roleCardById } from './app/role-cards.ts'
export type { RoleCard, RoundState } from './app/role-cards.ts'
export { ROLE_CARDS, ROUND_PLANS, ROLE_CARD_VERSION, ROUND_PLAN_VERSION, RouterRolePlan } from './app/router-role-plan.ts'
export type { RouterRole, RouterRound, RouterHandoff, RouterRoleStore, PlanRevision, RouterPlanState, RoundUsage, RoundEvidence } from './app/router-role-plan.ts'
export * from './core/index.ts'
// Workspace coordination and GitHub-backed provisioning: exported so a host (or an out-of-band check against the
// built library) can drive the allocator and the worktree creation without a running management panel.
export { WorkspaceCoordinator } from './app/coordination.ts'
export type { Admission, CoordinationHost, CoordinationStore, HolderView, RegionRequest, RegionView, WriteCandidate } from './app/coordination.ts'
export { ensureWorkspace, ensureWorktree } from './app/workspace-provision.ts'
export type { ProvisionCommands, ProvisionedWorkspace, ProvisionHost, ProvisionRegistry, WorktreeRequest } from './app/workspace-provision.ts'
export { absoluteIn, comparePriority, cycleIn, division, logicalPath, mayWait, relativeInside, waitedOn, youngestOn } from './core/regions.ts'
export type { Priority, Withheld } from './core/regions.ts'
// The intelligent model router's offline surface: the pure scorer and schema can be driven without a running panel.
export { ModelRouter, CATALOG_TIMEOUT_MS, CATALOG_URL_ENV, CATALOG_TTL_MS, catalogFromHost, catalogFromLive, featuresOf,
  liveIncomplete, liveRows, routerConfigOf, taskTextOf } from './app/model-router.ts'
export type { CatalogAuthority, RouterCatalogSnapshot, RouterCatalogView, RouterDecisionRecord, RouterFeedbackEntry,
  RouterModelView, RouterOverrideRecord, RouterOwnership, RouterPanelView } from './app/model-router.ts'
export { extractTaskFeatures, featureBucket, sceneNames, selectModel } from './core/model-router.ts'
export { ModelRouterConfigSchema, ModelProfileSchema, RouterOverrideSchema, TaskInputSchema } from './model-router.ts'
export type { ModelCatalog, ModelDecision, RouterFeedbackRecord } from './core/model-router.ts'
export type { ModelProfile, ModelRouterConfig, RouterOverride, TaskInput } from './model-router.ts'
