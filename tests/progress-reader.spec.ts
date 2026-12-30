import { it, expect } from 'vitest'
import { mkdtemp, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { zstdCompressSync } from 'node:zlib'
import { empty, append, disk, query, render, type Event } from '../src/app/progress-reader.ts'
import { ProgressObserver } from '../src/app/worker-progress.ts'
const e=(seq:number,type:string,data:unknown,time=1000):Event=>({seq,type,data,time})
it('CLI disk and host share the same six fields and terminal classification', async()=>{
 const events=[e(0,'turn/start',{turn:1}),e(1,'step/start',{turn:1,step:2}),e(2,'turn/end',{turn:1,reason:{kind:'completed'}})]
 const dir=await mkdtemp(join(tmpdir(),'peek-reader-')),file=join(dir,'session.zstd')
 await writeFile(file,Buffer.concat(events.map(e=>zstdCompressSync(Buffer.from(JSON.stringify(e)+'\n')))))
 const snap=await disk(file),r=query('ordinary',snap,{running:false,available:false},undefined,false,5000)
 const host=new ProgressObserver({visible:async()=>true,live:()=>undefined,stored:async()=>events},()=>5000)
 const row=await host.readCompact('ordinary')
 expect(Object.keys(row).sort()).toEqual(['session','phase','phase_age_s','last_activity_age_s','state','cursor'].sort())
 expect(row).toMatchObject({session:r.row.session,phase:r.row.phase,phase_age_s:r.row.phase_age_s,last_activity_age_s:r.row.last_activity_age_s,state:r.row.state})
 const again=await host.readCompact('ordinary',row.cursor)
 expect(again.phase).toBe('unchanged')
 const unchanged=query('ordinary',snap,{running:false,available:false},r.row.cursor,false,7000)
 expect(unchanged.unchanged).toBe(true);expect(render(unchanged).split('\n')).toHaveLength(1)
 expect(render(unchanged)).toContain('|unchanged|')
})
it('live chunks change age without repeatedly invalidating cursor; stale transition does',()=>{
 const fold=empty();append(fold,e(0,'step/start',{turn:1,step:3}))
 const snap={fold,source:'live_snapshot' as const,identity:'test',issues:[],prefix:false,torn:false,bytes:0,size:0,frames:0,liveAt:31000}
 const first=query('ordinary',snap,{running:true,available:true},undefined,false,32000)
 expect(first.row).toMatchObject({last_activity_age_s:1,state:'working'})
 const second=query('ordinary',{...snap,liveAt:32000},{running:true,available:true},first.row.cursor,false,33000)
 expect(second.unchanged).toBe(true)
 const stale=query('ordinary',snap,{running:true,available:true},first.row.cursor,false,65000)
 expect(stale.unchanged).toBe(false);expect(stale.row.state).toBe('suspicious')
})
it('gap, torn tail and unobserved history do not become healthy completion',async()=>{
 const fold=empty();append(fold,e(0,'turn/start',{turn:1}));append(fold,e(2,'turn/end',{reason:{kind:'completed'}}))
 const snap={fold,source:'persisted' as const,identity:'test',issues:['seq_gap'],prefix:true,torn:false,bytes:0,size:0,frames:0}
 expect(query('x',snap,{running:false}).row.state).toBe('suspicious')
})
it('event summaries are opt-in, bounded to three, and tool names never include path text',()=>{
 const fold=empty();for(let i=0;i<8;i++)append(fold,e(i,'tool/call',{name:'SECRET/file/path prompt arguments',arguments:'PRIVATE'}))
 const snap={fold,source:'persisted' as const,identity:'test',issues:[],prefix:false,torn:false,bytes:0,size:0,frames:0}
 const plain=query('x',snap,{running:true},undefined,false,2000),verbose=query('x',snap,{running:true},undefined,true,2000)
 expect(plain.events).toBeUndefined();expect(verbose.events).toHaveLength(3)
 expect(render(verbose)).not.toContain('SECRET');expect(render(verbose)).not.toContain('PRIVATE');expect(render(verbose)).toContain('redacted')
})
