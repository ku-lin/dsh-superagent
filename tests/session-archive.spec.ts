import {it,expect} from 'vitest'
import {mkdtemp,writeFile,readFile,stat} from 'node:fs/promises'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import {zstdCompressSync} from 'node:zlib'
import {SessionArchive} from '../src/app/session-archive.ts'
import {ArchiveLifecycle} from '../src/app/archive-lifecycle.ts'
it('copies exact frames, keeps tool payloads out of DB, and rejects seq gap',async()=>{
 const root=await mkdtemp(join(tmpdir(),'archive-unit-')),file=join(root,'log.zstd')
 const events=[{type:'session',id:'test',cwd:root,createdAt:1000},
 {seq:0,type:'turn/start',time:1000,data:{turn:1}},
 {seq:1,type:'tool/call',time:1100,data:{turn:1,step:1,callId:'a',name:'read',arguments:'ARGUMENT_SENTINEL'}},
 {seq:2,type:'tool/result',time:1200,data:{message:{toolCallId:'a',content:'RESULT_SENTINEL'}}},
 {seq:3,type:'turn/end',time:1300,data:{turn:1,reason:{kind:'completed'}}}]
 const bytes=Buffer.concat(events.map(e=>zstdCompressSync(Buffer.from(JSON.stringify(e)+'\n'))));await writeFile(file,bytes)
 const store=await SessionArchive.create(join(root,'archive'));const identity={home:root,profile:'test',session:'test'}
 const r=await store.extract(identity,file);expect(await readFile(r.raw)).toEqual(bytes)
 expect(store.db.prepare('SELECT duration,status FROM tool_call').get()).toMatchObject({duration:100,status:'success'})
 expect(store.db.prepare('SELECT count(*) n FROM frame').get()?.n).toBe(5)
 expect((await store.extract(identity,file)).duplicate).toBe(true)
 for(const row of store.db.prepare('SELECT id FROM body_ref').all())expect(await store.dereference(String(row.id))).toBeDefined()
 let archived=false,busy=false,wakes=0
 const lifecycle=new ArchiveLifecycle(store,{hold:async()=>{if(busy)throw Error('busy');return ()=>{}},archived:()=>archived,archiveIdle:async()=>{archived=true},unarchiveIdle:async()=>{archived=false},quiet:async()=>!busy,flush:async()=>{},artifact:async()=>file})
 busy=true;await expect(lifecycle.archive(identity,'busy')).rejects.toThrow('busy');expect(archived).toBe(false)
 busy=false;expect((await lifecycle.archive(identity,'one')).state).toBe('archived')
 for(const source of ['watchdog','recovery','delivery'])if(lifecycle.admit('test',source,'late'))wakes++
 expect(wakes).toBe(0);expect(store.db.prepare('SELECT count(*) n FROM wake_attempt').get()?.n).toBe(3)
 expect(await lifecycle.restore(identity)).toMatchObject({state:'active_visible',resumed:false})
 expect(archived).toBe(false);expect(lifecycle.admit('test','delivery','new')).toBe(true)
 store.close();const db=await readFile(join(root,'archive','sessions.db'))
 expect(db.includes(Buffer.from('ARGUMENT_SENTINEL'))).toBe(false);expect(db.includes(Buffer.from('RESULT_SENTINEL'))).toBe(false)
 const broken=events.map((x,index)=>index===3?{...x,seq:8}:x);await writeFile(file,Buffer.concat(broken.map(e=>zstdCompressSync(Buffer.from(JSON.stringify(e)+'\n')))))
 const other=await SessionArchive.create(join(root,'broken'));await expect(other.extract(identity,file)).rejects.toThrow('seq_gap');other.close()
})
