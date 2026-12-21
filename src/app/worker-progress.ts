/** Passive observer; shared progress-reader owns parsing, folding and schema for CLI and host. */
import { append, empty, query, type Event, type Fold, type Snapshot } from './progress-reader.ts'
export type ProgressEvent = Event
export type WorkerProgress = Awaited<ReturnType<ProgressObserver['read']>>
export interface ProgressHost {
 live(id:string):{status:string;events():readonly Event[];queued:number;background?:boolean}|undefined
 stored(id:string):Promise<readonly Event[]>
 visible(id:string):Promise<boolean>
}
export class ProgressObserver {
 private readonly states=new Map<string,{fold:Fold;liveAt:number|null}>()
 constructor(private readonly host:ProgressHost,private readonly now=Date.now,private readonly capacity=256){}
 private state(id:string){let s=this.states.get(id);if(!s){if(this.states.size>=this.capacity)this.states.delete(this.states.keys().next().value!);s={fold:empty(),liveAt:null};this.states.set(id,s)}return s}
 observe(id:string,event:Event){const s=this.state(id);if(event.seq<=s.fold.seq)return;append(s.fold,event);if(event.type==='turn/start')s.liveAt=null}
 activity(id:string){this.state(id).liveAt=this.now()}
 forget(id:string){this.states.delete(id)}
 private async snapshot(id:string){
  if(!await this.host.visible(id))throw Error('Unknown or inaccessible conversation')
  const live=this.host.live(id),events=live?live.events():await this.host.stored(id),previous=this.states.get(id)
  const fold=empty();for(const event of events)append(fold,event)
  const liveAt=previous && (previous.fold.turn===null||previous.fold.turn===fold.turn)?previous.liveAt:null
  const first=events[0]
  const snap:Snapshot={fold,source:live?'live_snapshot':'persisted',identity:String(first?.time??'empty'),issues:fold.gap?['seq_gap']:[],prefix:false,torn:false,bytes:0,size:0,frames:0,liveAt}
  const host={running:live?.status==='running',available:!!live,queued:live?.queued??0,background:live?.background??false}
  return {snap,host,live}
 }
 async readCompact(id:string,since?:string,events=false,details=false,afterSeq?:number){
  try{const {snap,host}=await this.snapshot(id);const now=this.now(),r=query(id,snap,host,since,events,now);
   if(details){
    const s=snap.fold,age=(at:number|null|undefined)=>at==null?null:Math.max(0,now-at)
    if(r.unchanged&&!events)return {session:id,unchanged:true,cursor:r.row.cursor,state:r.row.state,phase:r.row.phase,
     tools:[...s.tools.values()].map(t=>t.name),last_activity_age_s:r.row.last_activity_age_s,queued:host.available?host.queued:null}
    return {...r.row,unchanged:r.unchanged,turn:s.turn,step:s.step,tools:[...s.tools.values()].map(t=>t.name),terminal:s.terminal,
     queued:host.available?host.queued:null,source:snap.source,progressAgeMs:age(s.at),liveActivityAgeMs:age(snap.liveAt),lastSeq:s.seq,
     ...(events?{events:afterSeq===undefined?r.events:tail(s,afterSeq)}:{})}
   }
   if(r.unchanged)return {session:id,phase:'unchanged',cursor:r.row.cursor,last_activity_age_s:r.row.last_activity_age_s}
   return events?{...r.row,events:r.events}:r.row
  }catch{return {session:id,phase:'unknown',phase_age_s:null,last_activity_age_s:null,state:'unknown',cursor:'r1.unavailable.-1;source=persisted;asOf=unknown'}}
 }
 /** Detailed diagnostic compatibility; same fold/query, no separate parsing logic. */
 async read(id:string,afterSeq=-1){
  const {snap,host,live}=await this.snapshot(id),s=snap.fold,at=this.now(),age=(t:number|null)=>t===null?null:Math.max(0,at-t)
  const r=query(id,snap,host,undefined,false,at),settled=r.row.state==='idle_done'
  return {...r.row,observedAt:at,source:snap.source,status:settled?'idle':r.row.state==='working'?'running':'unknown',hostStatus:live?.status??'unattached',agentAvailable:!!live,running:host.running,queued:live?.queued??null,
   phase:s.phase,phaseStartedAt:s.phaseAt,phaseAgeMs:age(s.phaseAt),turn:s.turn,step:s.step,tools:[...s.tools.values()].map(t=>t.name),terminal:s.terminal,completedAwaiting:settled,
   lastProgressEventAt:s.at,progressAgeMs:age(s.at),lastLiveActivityAt:snap.liveAt??null,liveActivityAgeMs:age(snap.liveAt??null),freshness:settled?'settled':r.row.state==='working'?'fresh':'stale',timeoutBudgetMs:null,timeoutRatio:null,lastSeq:s.seq,
   events:tail(s,afterSeq),sideEffects:'none' as const}
 }
}
function tail(s:Fold,afterSeq:number){
 return s.events.slice(Math.max(0,s.events.length-(s.seq-afterSeq)))
}
