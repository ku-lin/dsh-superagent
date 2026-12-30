/** Content-addressed raw snapshots and metadata-only SQLite indexes. No Session activation. */
import { DatabaseSync } from 'node:sqlite'
import { createHash, randomUUID } from 'node:crypto'
import { mkdir, open, readFile, rename, stat, copyFile } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { zstdDecompressSync } from 'node:zlib'
import { frameLength } from './progress-reader.ts'
const sha = (b: string | Uint8Array) => createHash('sha256').update(b).digest('hex')
export interface ArchiveIdentity { home: string; profile: string; session: string }
export class SessionArchive {
 readonly db: DatabaseSync
 constructor(readonly root: string) {
  this.db = new DatabaseSync(join(root, 'sessions.db'))
  this.db.exec(`PRAGMA foreign_keys=ON; PRAGMA journal_mode=WAL; PRAGMA busy_timeout=3000;
 CREATE TABLE IF NOT EXISTS schema_migration(version INTEGER PRIMARY KEY,applied_at INTEGER NOT NULL);
 INSERT OR IGNORE INTO schema_migration VALUES(1,unixepoch()*1000);
 CREATE TABLE IF NOT EXISTS session(session_key TEXT PRIMARY KEY,home TEXT,profile TEXT,id TEXT,title TEXT,cwd TEXT,created INTEGER,last_active INTEGER,state TEXT NOT NULL DEFAULT 'snapshot_only',epoch INTEGER NOT NULL DEFAULT 0);
 CREATE TABLE IF NOT EXISTS snapshot(id TEXT PRIMARY KEY,session_key TEXT REFERENCES session,sha256 TEXT NOT NULL,raw_path TEXT NOT NULL,bytes INTEGER,frames INTEGER,events INTEGER,last_seq INTEGER,created INTEGER,UNIQUE(session_key,sha256));
 CREATE TABLE IF NOT EXISTS frame(snapshot TEXT REFERENCES snapshot ON DELETE CASCADE,n INTEGER,offset INTEGER,bytes INTEGER,decoded_bytes INTEGER,sha256 TEXT,PRIMARY KEY(snapshot,n));
 CREATE TABLE IF NOT EXISTS body_ref(id TEXT PRIMARY KEY,snapshot TEXT REFERENCES snapshot ON DELETE CASCADE,frame INTEGER,seq INTEGER,pointer TEXT,bytes INTEGER,chars INTEGER,sha256 TEXT);
 CREATE TABLE IF NOT EXISTS turn(snapshot TEXT REFERENCES snapshot ON DELETE CASCADE,seq INTEGER,ordinal INTEGER,start INTEGER,end INTEGER,reason TEXT,PRIMARY KEY(snapshot,seq));
 CREATE TABLE IF NOT EXISTS message(snapshot TEXT REFERENCES snapshot ON DELETE CASCADE,seq INTEGER,role TEXT,time INTEGER,chars INTEGER,ref TEXT REFERENCES body_ref,PRIMARY KEY(snapshot,seq));
 CREATE TABLE IF NOT EXISTS tool_call(snapshot TEXT REFERENCES snapshot ON DELETE CASCADE,seq INTEGER,call_id TEXT,name TEXT,start INTEGER,end INTEGER,duration INTEGER,status TEXT,PRIMARY KEY(snapshot,seq));
 CREATE TABLE IF NOT EXISTS error(snapshot TEXT REFERENCES snapshot ON DELETE CASCADE,seq INTEGER,category TEXT,time INTEGER,ref TEXT REFERENCES body_ref,PRIMARY KEY(snapshot,seq));
 CREATE TABLE IF NOT EXISTS summary(snapshot TEXT PRIMARY KEY REFERENCES snapshot ON DELETE CASCADE,method TEXT,version INTEGER,ref TEXT REFERENCES body_ref);
 CREATE TABLE IF NOT EXISTS operation(id TEXT PRIMARY KEY,session_key TEXT,action TEXT,state TEXT,epoch INTEGER,at INTEGER,error TEXT);
 CREATE TABLE IF NOT EXISTS audit(id INTEGER PRIMARY KEY,operation TEXT,at INTEGER,transition TEXT);
 CREATE TABLE IF NOT EXISTS wake_attempt(id INTEGER PRIMARY KEY,session_key TEXT,epoch INTEGER,at INTEGER,emitter TEXT,causal_id TEXT,decision TEXT);`)
 }
 static async create(root:string) { await mkdir(root,{recursive:true}); return new SessionArchive(root) }
 key(i:ArchiveIdentity) { return sha(JSON.stringify([i.home,i.profile,i.session])) }
 async extract(i:ArchiveIdentity,source:string) {
  const before=await stat(source),original=await readFile(source),digest=sha(original),after=await stat(source)
  if(before.size!==after.size||before.mtimeMs!==after.mtimeMs||original.length!==before.size)throw Error('source_changed')
  const key=this.key(i),snapshot=sha(key+digest),raw=join(this.root,'raw',digest,'session.v4.jsonl.zstd')
  const existing=this.db.prepare('SELECT id FROM snapshot WHERE id=?').get(snapshot)
  if(existing)return {snapshot,sha256:digest,raw,duplicate:true}
  const parsed:{event:any;frame:number}[]=[],frames:{offset:number;bytes:number;decoded:number;hash:string}[]=[]
  let offset=0,expected=0,header:any
  while(offset<original.length){
   const length=frameLength(original,offset);if(length===null)throw Error('torn_frame')
   const bytes=original.subarray(offset,offset+length),decoded=zstdDecompressSync(bytes,{maxOutputLength:64*1024*1024}),text=decoded.toString('utf8')
   if(!text.endsWith('\n'))throw Error('torn_jsonl')
   const n=frames.length;frames.push({offset,bytes:length,decoded:decoded.length,hash:sha(bytes)})
   for(const line of text.split('\n').filter(Boolean)){
    const e=JSON.parse(line)
    if(!header){if(e.type!=='session'||e.seq!==undefined)throw Error('header');header=e;continue}
    if(e.seq!==expected++||!Number.isFinite(e.time))throw Error('seq_gap')
    parsed.push({event:e,frame:n})
   }
   offset+=length
  }
  if(!header||header.id!==i.session)throw Error('session_identity_mismatch')
  await mkdir(dirname(raw),{recursive:true})
  const temp=raw+'.'+randomUUID()+'.tmp';await copyFile(source,temp)
  const copied=await readFile(temp);if(sha(copied)!==digest||sha(await readFile(source))!==digest)throw Error('copy_changed')
  const handle=await open(temp,'r+');await handle.sync();await handle.close();await rename(temp,raw)
  const title=parsed.filter(x=>x.event.type==='session/title').at(-1)?.event.data?.title??''
  this.db.exec('BEGIN IMMEDIATE')
  try{
   this.db.prepare('INSERT OR IGNORE INTO session(session_key,home,profile,id,title,cwd,created,last_active) VALUES(?,?,?,?,?,?,?,?)').run(key,i.home,i.profile,i.session,String(title),header.cwd??null,header.createdAt??null,parsed.at(-1)?.event.time??null)
   this.db.prepare('INSERT INTO snapshot VALUES(?,?,?,?,?,?,?,?,?)').run(snapshot,key,digest,raw,original.length,frames.length,parsed.length,expected-1,Date.now())
   frames.forEach((f,n)=>this.db.prepare('INSERT INTO frame VALUES(?,?,?,?,?,?)').run(snapshot,n,f.offset,f.bytes,f.decoded,f.hash))
   const ref=(seq:number,frame:number,pointer:string,value:unknown)=>{
    const text=JSON.stringify(value)??'null',id=sha(snapshot+':'+seq+':'+pointer)
    this.db.prepare('INSERT OR IGNORE INTO body_ref VALUES(?,?,?,?,?,?,?,?)').run(id,snapshot,frame,seq,pointer,Buffer.byteLength(text),text.length,sha(text));return id
   }
   const calls=new Map<string,{seq:number;time:number}>(),turns=new Map<number,number>()
   for(const {event:e,frame} of parsed){const d=e.data??{}
    if(e.type==='turn/start'){turns.set(d.turn,e.seq);this.db.prepare('INSERT INTO turn VALUES(?,?,?,?,?,?)').run(snapshot,e.seq,d.turn,e.time,null,null)}
    if(e.type==='turn/end'){const seq=turns.get(d.turn);if(seq!==undefined)this.db.prepare('UPDATE turn SET end=?,reason=? WHERE snapshot=? AND seq=?').run(e.time,d.reason?.kind??'unknown',snapshot,seq)}
    const roles:Record<string,string>={'user/message':'user','assistant/message':'assistant','system/message':'system','developer/message':'developer'}
    if(roles[e.type]){const value=d.message?.content??d.content??d.message??null,r=ref(e.seq,frame,d.message?.content?'/data/message/content':d.content?'/data/content':'/data/message',value);this.db.prepare('INSERT INTO message VALUES(?,?,?,?,?,?)').run(snapshot,e.seq,roles[e.type]!,e.time,JSON.stringify(value).length,r)}
    if(e.type==='tool/call'){calls.set(d.callId,{seq:e.seq,time:e.time});this.db.prepare('INSERT INTO tool_call VALUES(?,?,?,?,?,?,?,?)').run(snapshot,e.seq,d.callId,d.name,e.time,null,null,'outcome_unknown')}
    if(e.type==='tool/result'){const c=calls.get(d.message?.toolCallId);if(c)this.db.prepare('UPDATE tool_call SET end=?,duration=?,status=? WHERE snapshot=? AND seq=?').run(e.time,e.time>=c.time?e.time-c.time:null,d.message?.isError?'error':'success',snapshot,c.seq)}
    if(e.type==='tool/result'&&d.error||e.type==='turn/end'&&d.reason?.kind==='error'||e.type==='assistant/attempt'){
     const r=ref(e.seq,frame,'/data',d),code=d.error?.code??(e.type==='assistant/attempt'?'attempt':'turn_error')
     this.db.prepare('INSERT INTO error VALUES(?,?,?,?,?)').run(snapshot,e.seq,/^[A-Z_a-z0-9-]{1,64}$/.test(code)?code:'unknown',e.time,r)
    }
   }
   const stats={events:parsed.length,turns:turns.size,toolCalls:calls.size,lastEvent:parsed.at(-1)?.event.type??null}
   const summaryText=JSON.stringify(stats),summaryHash=sha(summaryText),summaryPath=join(this.root,'raw',digest,'summary.json');writeSummary(summaryPath,summaryText)
   const summaryRef=ref(-1,-1,'sidecar:summary.json',stats)
   this.db.prepare('INSERT INTO summary VALUES(?,?,?,?)').run(snapshot,'rule',1,summaryRef)
   this.db.exec('COMMIT')
   return {snapshot,sha256:digest,raw,events:parsed.length,frames:frames.length,summarySha256:summaryHash,duplicate:false}
  }catch(e){this.db.exec('ROLLBACK');throw e}
 }
 async dereference(refId:string) {
  const row=this.db.prepare('SELECT r.*,s.raw_path,s.sha256 AS artifact_hash FROM body_ref r JOIN snapshot s ON s.id=r.snapshot WHERE r.id=?').get(refId)
  if(!row)throw Error('reference_missing')
  const raw=await readFile(String(row.raw_path));if(sha(raw)!==row.artifact_hash)throw Error('artifact_hash_mismatch')
  let value:unknown
  if(Number(row.frame)===-1){value=JSON.parse(await readFile(join(dirname(String(row.raw_path)),'summary.json'),'utf8'))}
  else {
   const f=this.db.prepare('SELECT * FROM frame WHERE snapshot=? AND n=?').get(String(row.snapshot),Number(row.frame))
   if(!f)throw Error('frame_missing')
   const bytes=raw.subarray(Number(f.offset),Number(f.offset)+Number(f.bytes));if(sha(bytes)!==f.sha256)throw Error('frame_hash_mismatch')
   const events=zstdDecompressSync(bytes).toString('utf8').split('\n').filter(Boolean).map(line=>JSON.parse(line))
   value=events.find(e=>e.seq===Number(row.seq));if(!value)throw Error('event_missing')
   for(const segment of String(row.pointer).split('/').slice(1))value=(value as Record<string,unknown>)?.[segment.replace(/~1/g,'/').replace(/~0/g,'~')]
  }
  const text=JSON.stringify(value)??'null';if(sha(text)!==row.sha256||Buffer.byteLength(text)!==Number(row.bytes))throw Error('value_hash_mismatch')
  return value
 }
 close(){this.db.exec('PRAGMA wal_checkpoint(TRUNCATE)');this.db.close()}
}
import { writeFileSync } from 'node:fs'
function writeSummary(path:string,text:string){writeFileSync(path,text+'\n')}
