/** Archive orchestration contract. No implicit cancellation or activation. */
import type { ArchiveIdentity, SessionArchive } from './session-archive.ts'
export interface ArchiveHost {
 /** Must atomically acquire idle/drained admission; busy must not mutate target. */
 hold(id:string):Promise<()=>void|Promise<void>>
 archived(id:string):boolean
 archiveIdle(id:string):Promise<void>
 unarchiveIdle(id:string):Promise<void>
 flush(id:string):Promise<void>
 artifact(id:string):Promise<string>
 quiet(id:string):Promise<boolean>
}
export class ArchiveLifecycle {
 constructor(private readonly store:SessionArchive,private readonly host:ArchiveHost){}
 blocked(id:string){return this.host.archived(id)||!!this.store.db.prepare("SELECT 1 FROM session WHERE id=? AND state IN ('preparing','fenced','archived','blocked_incomplete','restoring')").get(id)}
 admit(id:string,emitter:string,causalId:string){
  if(!this.blocked(id))return true
  const s=this.store.db.prepare('SELECT session_key,epoch FROM session WHERE id=?').get(id)
  this.store.db.prepare('INSERT INTO wake_attempt(session_key,epoch,at,emitter,causal_id,decision) VALUES(?,?,?,?,?,?)').run(String(s?.session_key??id),Number(s?.epoch??0),Date.now(),emitter,causalId,'suppressed_archived')
  return false
 }
 async archive(identity:ArchiveIdentity,operation:string){
  const old=this.store.db.prepare('SELECT * FROM operation WHERE id=?').get(operation)
  const key=this.store.key(identity)
  if(old){if(old.session_key!==key||old.action!=='archive')throw Error('operation_conflict');return {state:old.state}}
  const release=await this.host.hold(identity.session) // busy throws BEFORE intent, no cancel
  let fenced=false
  try{
   if(!await this.host.quiet(identity.session))throw Error('busy')
   this.store.db.prepare('INSERT OR IGNORE INTO session(session_key,home,profile,id,state) VALUES(?,?,?,?,?)').run(key,identity.home,identity.profile,identity.session,'preparing')
   this.store.db.prepare('INSERT INTO operation VALUES(?,?,?,?,?,?,?)').run(operation,key,'archive','preparing',0,Date.now(),null)
   this.store.db.prepare("UPDATE session SET state='preparing' WHERE session_key=?").run(key)
   await this.host.archiveIdle(identity.session);fenced=true
   this.store.db.prepare("UPDATE session SET state='fenced',epoch=epoch+1 WHERE session_key=?").run(key)
   await this.host.flush(identity.session)
   if(!await this.host.quiet(identity.session))throw Error('residual_activity')
   const snapshot=await this.store.extract(identity,await this.host.artifact(identity.session))
   if(!this.host.archived(identity.session)||!await this.host.quiet(identity.session))throw Error('fence_changed')
   this.store.db.exec('BEGIN IMMEDIATE')
   try{this.store.db.prepare("UPDATE session SET state='archived' WHERE session_key=?").run(key);this.store.db.prepare("UPDATE operation SET state='archived' WHERE id=?").run(operation);this.store.db.exec('COMMIT')}catch(e){this.store.db.exec('ROLLBACK');throw e}
   return {state:'archived',snapshot}
  }catch(e){
   if(fenced){this.store.db.prepare("UPDATE session SET state='blocked_incomplete' WHERE session_key=?").run(key);this.store.db.prepare("UPDATE operation SET state='blocked_incomplete',error=? WHERE id=?").run('archive_failed',operation)}
   throw e
  }finally{await release()}
 }
 async restore(identity:ArchiveIdentity){
  const key=this.store.key(identity),release=await this.host.hold(identity.session)
  try{
   if(!await this.host.quiet(identity.session))throw Error('busy')
   // First version never moves/deletes the original. Missing originals require
   // a separately authorized host import; never overwrite a new live log.
   await this.host.artifact(identity.session)
   this.store.db.prepare("UPDATE session SET state='restoring' WHERE session_key=?").run(key)
   await this.host.unarchiveIdle(identity.session)
   this.store.db.prepare("UPDATE session SET state='active_visible',epoch=epoch+1 WHERE session_key=?").run(key)
   return {state:'active_visible',resumed:false,indexRetained:true}
  }finally{await release()}
 }
}
