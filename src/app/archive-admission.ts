/** Synchronous pre-resolution filter. Archived deliveries are not errors to retry. */
import type { Context } from '@deepseek-ai/cordis'
export function isArchived(ctx:Context,id:string):boolean {
 const registry=ctx.get('workspaceRegistry') as {archivedSessionIds:readonly string[]}|undefined
 return registry?.archivedSessionIds?.includes(id)??false
}
export function suppressArchived(ctx:Context,id:string,emitter:string,causalId:string):boolean {
 if(!isArchived(ctx,id))return false
 // Structured metadata only: preserve cause without storing message text.
 ctx.logger.info('archive wake suppressed: %s %s %s',id,emitter,causalId)
 return true
}
