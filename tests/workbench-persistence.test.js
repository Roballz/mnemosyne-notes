import test from 'node:test';
import assert from 'node:assert/strict';
import 'fake-indexeddb/auto';
import { database } from '../lib/db.js';
import { WorkbenchController } from '../lib/workbench/controller.js';
import { getJob, putJob, getWorkActivity } from '../lib/workbench/store.js';

function largeJob(id){
    const content='合成正文'.repeat(2500);
    return {id,scope:{chatKey:'synthetic-persistence'},mode:'free',status:'review',messages:[{role:'user',content:'合成任务'}],
        batches:[{id:'batch',status:'review',items:Array.from({length:20},(_,index)=>({id:'item-'+index,target:{id:'world:w:'+index},
            before:{content,raw:{content},original:{content}},after:{content:content+'新',raw:{content:content+'新'},original:{content:content+'新'}},
        }))}]};
}

test('a roughly 3.6 MB controller checkpoint makes two full structured clones instead of the former three',async t=>{
    await database();
    const previous=largeJob('clone-baseline'),optimized=largeJob('clone-owned'),originalClone=globalThis.structuredClone;
    const bytes=Buffer.byteLength(JSON.stringify(optimized)),counts={baseline:0,optimized:0};let phase='baseline';
    assert.ok(bytes>3_500_000&&bytes<3_700_000);
    t.mock.method(globalThis,'structuredClone',(value,...args)=>{
        // Include fake IndexedDB's actual insertion clone, but exclude its thin
        // list record and later verification reads from the full-payload count.
        if(phase&&[previous.id,optimized.id].includes(value?.id)&&value?.batches?.[0]?.items?.[0]?.before)counts[phase]++;
        return originalClone(value,...args);
    });
    // Dropping snapshotOwned reproduces the pre-optimization double defensive
    // copy while retaining the real current controller, store and IDB path.
    const oldPath=new WorkbenchController({storage:{putJob:value=>putJob(value)}});
    await oldPath.persist(previous);
    phase='optimized';const current=new WorkbenchController();
    const writing=current.persist(optimized);
    optimized.batches[0].items[0].after.content='调用之后的新状态，不应进入已排队检查点';
    await writing;phase=null;
    assert.deepEqual(counts,{baseline:3,optimized:2});
    const saved=await getJob(optimized.id);
    assert.equal(saved.batches[0].items[0].after.content,previous.batches[0].items[0].after.content);
    assert.equal(saved.batches[0].items.length,20);
    t.diagnostic('Synthetic JSON bytes: '+bytes+'; full-payload structuredClone calls including fake IDB: '+counts.baseline+' -> '+counts.optimized);
});

test('ordinary putJob still detaches nested state before asynchronous storage and isolates its returned value',async()=>{
    const job={id:'public-put-isolation',scope:{chatKey:'original-scope'},mode:'free',status:'review',messages:[{role:'user',content:'调用时的任务'}],
        batches:[{id:'b',items:[{id:'i',target:{id:'world:w:1'},before:{content:'旧文'},after:{content:'待审稿',metadata:{key:['原词']}}}]}]};
    const pending=putJob(job);
    job.scope.chatKey='changed-scope';job.messages[0].content='调用后才改';
    job.batches[0].items[0].before.content='不能覆盖基线';job.batches[0].items[0].after.metadata.key.push('新增词');
    const returned=await pending;
    returned.batches[0].items[0].after.content='返回值后续修改';
    const stored=await getJob(job.id);
    assert.equal(stored.scope.chatKey,'original-scope');assert.equal(stored.scopeKey,'original-scope');
    assert.equal(stored.messages[0].content,'调用时的任务');assert.equal(stored.batches[0].items[0].before.content,'旧文');
    assert.equal(stored.batches[0].items[0].after.content,'待审稿');assert.deepEqual(stored.batches[0].items[0].after.metadata.key,['原词']);
});

test('progress checkpoints use their own meta key without cloning or rewriting the large business job',async t=>{
    const c=new WorkbenchController(),job=largeJob('separate-activity');c.job=job;await c.persist();
    const original=await getJob(job.id),db=await database(),prototype=Object.getPrototypeOf(db.transaction('meta').objectStore('meta'));
    const put=prototype.put,clone=globalThis.structuredClone,writes=[];let fullClones=0;
    t.mock.method(prototype,'put',function(value,key){writes.push({store:this.name,key});return put.call(this,value,key);});
    t.mock.method(globalThis,'structuredClone',(value,...args)=>{
        if(value?.id===job.id&&value?.batches?.[0]?.items?.[0]?.before)fullClones++;
        return clone(value,...args);
    });
    t.after(()=>clearTimeout(c.activity.timer));
    await c.activity.open(job);
    const run={id:'progress-only',phase:'edit'};c.activity.begin(job,run);
    for(let index=0;index<100;index++)c.activity.event(run,{type:'tool_completed',callId:'c-'+index,toolName:'read_settings',round:1});
    await c.activity.flush();
    assert.equal(fullClones,0);assert.deepEqual(writes,[{store:'meta',key:['workbench.activity',job.id]}]);
    // Verification reads also clone their results, so finish the write-only
    // measurement before fetching the stored business payload.
    t.mock.restoreAll();
    assert.deepEqual(await getJob(job.id),original);
    const activity=await getWorkActivity(job.id);
    assert.equal(activity.runs[0].entries.length,60);assert.equal(activity.scopeKey,job.scope.chatKey);
    assert.equal(activity.messages,undefined);assert.equal(activity.batches,undefined);
    assert.doesNotMatch(JSON.stringify(activity),/合成正文/);
});
