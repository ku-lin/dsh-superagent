/** Shared CLI/host progress reader and compact protocol. No session input or activation. */
import { open } from 'node:fs/promises'
import { createHash } from 'node:crypto'
import { zstdDecompressSync } from 'node:zlib'
export interface Event { seq:number; type:string; time?:number; data?:unknown }
export interface Fold { seq:number; first:number|null; phase:string; phaseAt:number|null; at:number|null; turn:number|null; step:number|null; terminal:string|null; tools:Map<string,{name:string;at:number|null}>; events:{kind:string;at:number|null;tool:string|null}[]; gap:boolean }
const safe=(x:unknown)=>typeof x==='string'&&/^[a-zA-Z0-9_.:-]{1,120}$/.test(x)?x.slice(0,24):'redacted'
const allowed=new Set(['turn/start','turn/end','step/start','step/end','tool/call','tool/result','assistant/message','assistant/attempt','compaction/start','compaction/end','request/header','request/context','agent/inbox/spliced','model/selection','session/title'])
export function empty():Fold{return {seq:-1,first:null,phase:'unknown',phaseAt:null,at:null,turn:null,step:null,terminal:null,tools:new Map(),events:[],gap:false}}
export function append(s:Fold,e:Event):void{
 if(!Number.isSafeInteger(e.seq)||e.seq<0||typeof e.type!=='string'||!Number.isFinite(e.time))throw Error('invalid_event')
 if(s.first===null)s.first=e.seq;else if(e.seq!==s.seq+1)s.gap=true
 s.seq=e.seq;s.at=e.time!
 const d=(e.data??{}) as {turn?:number;step?:number;name?:string;callId?:string;message?:{toolCallId?:string};reason?:{kind?:string}}
 if(Number.isSafeInteger(d.turn))s.turn=d.turn!;if(Number.isSafeInteger(d.step))s.step=d.step!
 let phase:string|undefined
 switch(e.type){
 case 'turn/start':s.terminal=null;s.tools.clear();s.step=null;phase='awaiting_step';break
 case 'step/start':phase='model_working';break
 case 'tool/call':if(s.tools.size<32)s.tools.set(d.callId??String(e.seq),{name:safe(d.name),at:s.at});phase='tool_running';break
 case 'tool/result':s.tools.delete(d.message?.toolCallId??d.callId??'');phase=s.tools.size?'tool_running':'between_steps';break
 case 'step/end':phase='between_steps';break
 case 'assistant/message':case 'assistant/attempt':phase='model_settled';break
 case 'compaction/start':phase='compacting';break
 case 'compaction/end':phase='between_steps';break
 case 'turn/end':s.terminal=['completed','error','interrupted','cancelled','rejected'].includes(d.reason?.kind??'')?d.reason!.kind!:'ended';s.tools.clear();phase=s.terminal==='completed'?'completed':'ended';break
 }
 if(phase){s.phase=phase;s.phaseAt=s.at}
 s.events.push({kind:allowed.has(e.type)?e.type:'other_event',at:s.at,tool:e.type==='tool/call'?safe(d.name):null});if(s.events.length>20)s.events.shift()
}
const magic=Buffer.from([40,181,47,253])
export function frameLength(b:Buffer,start=0):number|null{
 if(b.length-start<5)return null
 if(!b.subarray(start,start+4).equals(magic))throw Error('frame_magic')
 const d=b[start+4]!;if(d&24)throw Error('reserved_header')
 const f=d>>>6,s=!!(d&32),dict=d&3
 let p=start+5+(s?0:1)+(dict===3?4:dict)+(f===0?(s?1:0):1<<f)
 if(p>b.length)return null
 for(;;){if(p+3>b.length)return null;const h=b.readUIntLE(p,3);p+=3;const k=(h>>>1)&3;if(k===3||(h>>>3)>131072)throw Error('block');p+=k===1?1:h>>>3;if(p>b.length)return null;if(h&1)break}
 if(d&4)p+=4
 return p<=b.length?p-start:null
}
export interface Snapshot { fold:Fold; source:'persisted'|'live_snapshot'; identity:string; issues:string[]; prefix:boolean; torn:boolean; bytes:number; size:number; frames:number; liveAt?:number|null }
export async function disk(file:string,options:{bytes?:number;frames?:number;until?:number}={}):Promise<Snapshot>{
 const h=await open(file,'r')
 try{
 const st=await h.stat(),limit=options.bytes??1048576,offset=Math.max(0,st.size-limit),buffer=Buffer.alloc(st.size-offset)
 const head=Buffer.alloc(128);const identityRead=await h.read(head,0,128,0)
 const identity=createHash('sha256').update(head.subarray(0,identityRead.bytesRead)).digest('hex').slice(0,12)
 let used=0;while(used<buffer.length){const r=await h.read(buffer,used,buffer.length-used,offset+used);if(!r.bytesRead)break;used+=r.bytesRead}
 const b=buffer.subarray(0,used),ranges:{start:number;end:number}[]=[],issues:string[]=[];let p=b.indexOf(magic),torn=false
 while(p>=0&&p<b.length){
 if(performance.now()>(options.until??Infinity)){issues.push('budget');break}
 let n;try{n=frameLength(b,p)}catch{issues.push('frame_gap');p=b.indexOf(magic,p+1);continue}
 if(n===null){const next=b.indexOf(magic,p+1);if(next>=0){issues.push('resync');p=next;continue}torn=true;break}
 ranges.push({start:p,end:p+n});p+=n;if(p===b.length)break
 if(!b.subarray(p,p+4).equals(magic)){issues.push('frame_gap');p=b.indexOf(magic,p)}
 }
 const selected=ranges.slice(-(options.frames??32)),s=empty()
 for(const r of selected){
 if(performance.now()>(options.until??Infinity)){issues.push('budget');break}
 try{const text=zstdDecompressSync(b.subarray(r.start,r.end),{maxOutputLength:8*1048576}).toString('utf8');if(!text.endsWith('\n'))throw Error('newline')
 const rows=text.split('\n').filter(x=>x.trim()).map(x=>JSON.parse(x));for(const e of rows){if(e.type==='session'&&e.seq===undefined)continue;append(s,e)}}catch{issues.push('decode_gap')}
 }
 if(s.gap)issues.push('seq_gap');if(s.seq<0)issues.push('empty_window')
 return {fold:s,source:'persisted',identity,issues:[...new Set(issues)],prefix:offset>0||ranges.length>selected.length||(s.first??0)>0,torn,bytes:used,size:st.size,frames:selected.length,liveAt:null}
 }finally{await h.close()}
}
export interface Host { running?:boolean; available?:boolean; queued?:number; background?:boolean }
export interface Row {session:string;phase:string;phase_age_s:number|null;last_activity_age_s:number|null;state:'working'|'idle_done'|'suspicious'|'unknown';cursor:string}
export function query(session:string,snap:Snapshot,host:Host|null,since?:string,events=false,now=Date.now()){
 const s=snap.fold,seconds=(v:number|null|undefined)=>v==null?null:Math.round(Math.max(0,now-v)/1000)
 const liveAge=seconds(snap.liveAt),diskAge=seconds(s.at),age=snap.source==='live_snapshot'&&liveAge!==null?liveAge:diskAge
 let state:Row['state']='unknown'
 if(snap.issues.length||snap.torn)state='suspicious'
 else if(s.terminal==='completed'&&host?.running===false&&!(host.queued??0)&&!host.background)state='idle_done'
 else if(s.terminal&&s.terminal!=='completed')state='suspicious'
 else if(host?.running===true&&!s.terminal)state=age!==null&&age<30?'working':'suspicious'
 else if(host?.running===false&&!s.terminal&&s.turn!==null&&s.seq>=0)state='suspicious'
 const phase=s.phase==='tool_running'?'tool:'+([...s.tools.values()][0]?.name??'unknown'):s.phase==='ended'?'ended:'+s.terminal:s.phase
 // Ages alone do not invalidate a cursor. The 30s state transition does.
 const hash=createHash('sha256').update(JSON.stringify([session,snap.identity,s.seq,phase,s.phaseAt,s.terminal,state,host?.running,host?.available,snap.issues,snap.torn])).digest('hex').slice(0,12)
 const cursor=`r1.${hash}.${s.seq};source=${snap.source};asOf=${s.at??'unknown'}`
 const row:Row={session,phase,phase_age_s:seconds(s.phaseAt),last_activity_age_s:age,state,cursor}
 const sinceSeq=since?.startsWith('r1.')?Number(since.split(';')[0]!.split('.')[2]):-1
 const result:{row:Row;unchanged:boolean;meta:unknown;events?:unknown[]}={row,unchanged:cursor===since,meta:{source:snap.source,asOf:s.at,phaseStartedAt:s.phaseAt,lastProgressEventAt:s.at,progressAgeS:diskAge,lastLiveActivityAt:snap.liveAt??null,liveActivityAgeS:liveAge,seqValidation:snap.issues.length?'gap/unknown':'continuous_in_tail',prefix:snap.prefix?'not_checked':'complete',torn:snap.torn,issues:snap.issues,meaning:'persisted silence is not inactivity; state is tendency only',readBytes:snap.bytes,decodedFrames:snap.frames}}
 if(events)result.events=s.events.slice(-3).filter((_e,i,a)=>!since||s.seq-a.length+i+1>sinceSeq)
 return result
}
export function render(result:ReturnType<typeof query>,format='ts'){
 const r=result.row,value=(x:unknown)=>x===null?'null':String(x)
 if(result.unchanged)return `${r.session}|unchanged|${r.cursor}|${value(r.last_activity_age_s)}`
 const line=[r.session,r.phase,r.phase_age_s,r.last_activity_age_s,r.state,r.cursor].map(value).join('|')
 const base=format==='md'?`|${line}|`:line
 return base+(result.events?.length?'\n'+result.events.map(e=>{const x=e as {kind:string;at:number;tool:string|null};return `event|${x.kind}|${x.at??'null'}|${x.tool??''}`}).join('\n'):'')
}
