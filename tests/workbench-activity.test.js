import test from 'node:test';
import assert from 'node:assert/strict';
import { WorkActivity } from '../lib/workbench/activity.js';

const clone=value=>structuredClone(value);
const deferred=()=>{let resolve,reject;const promise=new Promise((yes,no)=>{resolve=yes;reject=no;});return {promise,resolve,reject};};
const job=(id='synthetic-job')=>({id,scope:{chatKey:'synthetic-chat'},messages:[{content:'完整任务正文不得进入进度存储'.repeat(1000)}],batches:[]});
function harness(t,initial=[]){
    const rows=new Map(initial),writes=[];let jobWrites=0,changes=0;
    const storage={getWorkActivity:async id=>clone(rows.get(id)),putWorkActivity:async(id,value)=>{writes.push({id,value:clone(value)});rows.set(id,clone(value));},putJob:async()=>{jobWrites++;}};
    const activity=new WorkActivity(storage,()=>{changes++;});
    t.after(()=>clearTimeout(activity.timer));
    return {activity,storage,rows,writes,get jobWrites(){return jobWrites;},get changes(){return changes;}};
}
const knownStats=(extra={})=>({version:1,modelRequests:1,modelRounds:1,retries:0,toolCalls:1,toolFailures:0,repairCalls:0,
    inputTokens:10,outputTokens:2,totalTokens:12,cacheReadTokens:null,cacheWriteTokens:null,reasoningTokens:null,
    usageKnownRequests:1,usageUnknownRequests:0,usagePartial:false,usageSource:'provider',elapsedMs:100,modelMs:80,toolMs:5,...extra});

test('activity bounds runs and entries while retaining aggregate counts and unknown token coverage',async t=>{
    const h=harness(t),task=job();
    for(let index=0;index<25;index++){
        const run={id:'run-'+index,phase:'edit'};await h.activity.begin(task,run);
        h.activity.count(run,{materialReads:2,materialCacheHits:1,unrecognized:'不应保存'});
        const stats=index===0?knownStats({inputTokens:null,totalTokens:null,usageKnownRequests:0,usageUnknownRequests:1,usagePartial:true,unknownReason:'not_reported'}):knownStats();
        h.activity.finish(run,'completed',stats);
    }
    const view=h.activity.view();
    assert.equal(view.recentRuns.length,20);assert.equal(view.recentRuns[0].id,'run-24');assert.equal(view.recentRuns.at(-1).id,'run-5');
    assert.equal(view.totals.modelRequests,25);assert.equal(view.totals.inputTokens,240);assert.equal(view.totals.outputTokens,50);
    assert.equal(view.totals.materialReads,50);assert.equal(view.totals.materialCacheHits,25);
    assert.equal(view.totals.cacheReadTokens,null);assert.equal(view.totals.usagePartial,true);assert.equal(view.totals.usageUnknownRequests,1);
    assert.match(view.totals.unknownReason,/not_reported/);
    const run={id:'bounded-events',phase:'edit'};await h.activity.begin(task,run);
    for(let index=0;index<85;index++)h.activity.event(run,{type:'tool_completed',callId:'call-'+index,toolName:'read_settings',at:1000+index});
    assert.equal(h.activity.view().entries.length,60);assert.equal(h.activity.view().entries[0].id,'tool:root:call-25');
    await h.activity.flush();
    assert.ok(h.writes.every(write=>write.value.runs.length<=20&&write.value.runs.every(run=>run.entries.length<=60)));
    assert.equal(h.jobWrites,0);
});

test('thin activity records coalesce for 750 ms and do not copy whole jobs or tool bodies on each event',async t=>{
    t.mock.timers.enable({apis:['Date','setTimeout']});
    const h=harness(t),run={id:'run-thin',phase:'edit'};await h.activity.begin(job(),run);
    for(let index=0;index<500;index++)h.activity.event(run,{
        type:'tool_completed',callId:'c-'+index,toolName:'read_settings',round:1,at:Date.now(),
        summary:'合成摘要'.repeat(200),targets:[{id:'world:w:1',title:'标题'.repeat(200),action:'replace',content:'目标全文不得保存'}],
        arguments:{content:'参数正文不得保存'},result:{content:'回执正文不得保存'},prompt:'提示正文不得保存',reasoning:'推理正文不得保存',key:'密钥不得保存',
    });
    assert.equal(h.writes.length,0);assert.equal(h.jobWrites,0);
    t.mock.timers.tick(749);await Promise.resolve();assert.equal(h.writes.length,0);
    t.mock.timers.tick(1);await h.activity.chain;
    assert.equal(h.writes.length,1);assert.equal(h.writes[0].value.runs[0].entries.length,60);
    assert.doesNotMatch(JSON.stringify(h.writes[0].value),/完整任务正文|参数正文|回执正文|目标全文|提示正文|推理正文|密钥/);
    assert.ok(h.writes[0].value.runs[0].entries.every(entry=>entry.summary.length<=240&&entry.targets[0].title.length<=160));
    h.activity.event(run,{type:'tool_completed',callId:'last',toolName:'propose_changes'});
    t.mock.timers.tick(750);await h.activity.chain;assert.equal(h.writes.length,2);assert.equal(h.jobWrites,0);
});

test('duplicate tool events reuse one row and equal call IDs in separate invocations remain separate',async t=>{
    const h=harness(t),run={id:'run-tools',phase:'edit'};await h.activity.begin(job(),run);
    const started={type:'tool_started',callId:'same',invocationId:'root',toolName:'repair_patches',at:100};
    h.activity.event(run,started);h.activity.event(run,started);
    const complete={...started,type:'tool_completed',at:125,elapsedMs:25,resultStatus:'repair_required'};
    h.activity.event(run,complete);h.activity.event(run,complete);
    h.activity.event(run,{...complete,invocationId:'child',resultStatus:'pending_review'});
    assert.equal(h.activity.view().entries.length,2);
    const [first,second]=h.activity.view().entries;
    assert.equal(first.status,'repair_required');assert.equal(first.startedAt,100);assert.equal(first.endedAt,125);assert.equal(first.durationMs,25);
    assert.equal(second.status,'completed');assert.notEqual(first.id,second.id);
    await h.activity.flush();
});

test('a native completion without attempt finishes its request rather than overwriting the failed attempt',async t=>{
    const h=harness(t),run={id:'native-retry',phase:'edit'};await h.activity.begin(job(),run);
    h.activity.event(run,{type:'model_started',round:2,attempt:1,requestId:'native:root:2:1',at:100});
    h.activity.event(run,{type:'model_failed',round:2,attempt:1,requestId:'native:root:2:1',at:120,errorCode:'HTTP_502'});
    h.activity.event(run,{type:'model_started',round:2,attempt:2,requestId:'native:root:2:2',at:130});
    h.activity.event(run,{type:'model_completed',round:2,requestId:'native:root:2:2',at:180});
    const first=h.activity.view().entries.find(entry=>entry.attempt===1),second=h.activity.view().entries.find(entry=>entry.attempt===2);
    assert.equal(first.status,'failed');assert.equal(first.endedAt,120);assert.equal(first.error,'HTTP_502');
    assert.equal(second.status,'completed');assert.equal(second.endedAt,180);assert.equal(second.durationMs,50);
    await h.activity.flush();
});

test('retry wait rows retain the failed attempt after success or cancellation',async t=>{
    const h=harness(t),run={id:'retry-finish',phase:'edit'};await h.activity.begin(job(),run);
    h.activity.event(run,{type:'model_started',round:1,attempt:1,at:10});
    h.activity.event(run,{type:'model_failed',round:1,attempt:1,at:20,errorCode:'HTTP_502'});
    h.activity.event(run,{type:'model_retry_scheduled',round:1,attempt:1,at:25});
    h.activity.event(run,{type:'model_started',round:1,attempt:2,at:30});
    assert.equal(h.activity.view().entries[0].status,'failed');
    h.activity.event(run,{type:'model_failed',round:1,attempt:2,at:40,errorCode:'HTTP_502'});
    h.activity.event(run,{type:'model_retry_scheduled',round:1,attempt:2,at:45});
    h.activity.finish(run,'cancelled');
    assert.deepEqual(h.activity.view().entries.map(entry=>entry.status),['failed','failed']);
    assert.deepEqual(h.activity.view().entries.map(entry=>entry.endedAt),[20,40]);
    await h.activity.flush();
});

test('reopening an unfinished journal stops unfinished entries without altering completed work',async t=>{
    const task=job(),stored={version:1,scopeKey:task.scope.chatKey,runs:[
        {id:'finished',status:'completed',startedAt:1,endedAt:50,stats:knownStats(),entries:[{id:'done',status:'completed',startedAt:1,endedAt:50}]},
        {id:'unfinished',status:'running',startedAt:100,lastAt:220,stats:{modelRequests:1},entries:[
            {id:'tool-active',kind:'tool',status:'running',startedAt:150},
            {id:'model-wait',kind:'model',status:'retrying',startedAt:200},
        ]},
    ],archived:null};
    const h=harness(t,[[task.id,stored]]);await h.activity.open(task);
    const current=h.activity.view().run;
    assert.equal(current.status,'interrupted');assert.equal(current.endedAt,220);assert.equal(current.stats.usagePartial,true);
    for(const entry of current.entries){assert.equal(entry.status,'interrupted');assert.equal(entry.endedAt,220);assert.ok(entry.durationMs>=0);}
    assert.deepEqual(h.activity.view().recentRuns[1].entries,stored.runs[0].entries);
    await h.activity.flush();
});

test('unknown run statistics stay unknown and a different chat cannot reuse another scope journal',async t=>{
    const task=job(),h=harness(t,[[task.id,{version:1,scopeKey:'different-chat',runs:[{id:'foreign',entries:[],stats:knownStats()}]}]]);
    await h.activity.open(task);assert.equal(h.activity.view().recentRuns.length,0);
    const run={id:'unknown',phase:'discuss'};await h.activity.begin(task,run);h.activity.finish(run,'interrupted');
    assert.equal(h.activity.view().totals.inputTokens,null);assert.equal(h.activity.view().totals.cacheReadTokens,null);
    assert.equal(h.activity.view().totals.usagePartial,true);assert.equal(h.activity.view().totals.usageSource,'unavailable');
    await h.activity.flush();assert.equal(h.writes[0].value.scopeKey,task.scope.chatKey);
});

test('slow progress storage keeps at most an in-flight checkpoint and one latest checkpoint',async t=>{
    t.mock.timers.enable({apis:['Date','setTimeout']});
    const h=harness(t);let release;const wait=new Promise(resolve=>{release=resolve;}),writes=[];
    h.storage.putWorkActivity=async(id,value)=>{writes.push(clone(value));if(writes.length===1)await wait;};
    const run={id:'slow-store',phase:'edit'};await h.activity.begin(job(),run);
    h.activity.event(run,{type:'tool_started',callId:'initial'});t.mock.timers.tick(750);await Promise.resolve();await Promise.resolve();
    assert.equal(writes.length,1);
    for(let index=0;index<6;index++){
        h.activity.event(run,{type:'tool_completed',callId:'next-'+index,at:1000+index});
        t.mock.timers.tick(750);await Promise.resolve();await Promise.resolve();
    }
    assert.equal(writes.length,1,'only the original storage request may be in flight');
    release();await h.activity.flush();
    assert.ok(writes.length<=2,'intermediate progress snapshots should collapse instead of queueing every 750 ms; writes='+writes.length);
    assert.ok(writes.at(-1).runs[0].entries.some(entry=>entry.id.endsWith('next-5')));
    assert.equal(h.jobWrites,0);
});

test('failed progress persistence remains retryable and clears its warning after a successful checkpoint',async t=>{
    const h=harness(t),run={id:'retry-store',phase:'edit'};let attempts=0;
    h.storage.putWorkActivity=async(id,value)=>{if(++attempts===1)throw Error('合成存储暂不可用');h.rows.set(id,clone(value));};
    await h.activity.begin(job(),run);h.activity.event(run,{type:'tool_completed',callId:'saved'});
    await assert.rejects(h.activity.flush(),/存储暂不可用/);assert.match(h.activity.view().persistenceError,/进度记录未保存/);
    await h.activity.flush();
    assert.equal(attempts,2);assert.ok(h.rows.get('synthetic-job').runs[0].entries.some(entry=>entry.id.endsWith('saved')));
    assert.equal(h.activity.view().persistenceError,undefined);
});

test('late native tool completion cannot erase a structured repair or blocked result from the callback',async t=>{
    const h=harness(t),run={id:'late-journal',phase:'edit'};await h.activity.begin(job(),run);
    for(const [index,status] of ['repair_required','revision_invalid','revision_conflict','blocked'].entries()){
        const callId='call-'+index;
        h.activity.event(run,{type:'tool_started',callId,toolName:'revise_drafts',at:100+index});
        h.activity.event(run,{type:'tool_completed',callId,toolName:'revise_drafts',resultStatus:status,at:120+index});
        h.activity.event(run,{type:'tool_completed',invocationId:'inv_root',callId,toolName:'revise_drafts',at:160+index,elapsedMs:60});
        const rows=h.activity.view().entries.filter(entry=>entry.id.endsWith(callId));
        assert.equal(rows.length,1,'root and inv_root identify the same tool execution');
        assert.equal(rows[0].resultStatus,status);assert.equal(rows[0].status,status==='blocked'?'blocked':'repair_required');
    }
    await h.activity.flush();
});

test('slow history and an older in-flight write never delay a new live run or replace its local record',async t=>{
    const h=harness(t),oldTask=job('old-write'),nextTask=job('new-read'),read=deferred(),write=deferred();
    const get=h.storage.getWorkActivity,put=h.storage.putWorkActivity;let active=0,peak=0,calls=0;
    h.storage.getWorkActivity=id=>id===nextTask.id?read.promise:get(id);
    h.storage.putWorkActivity=async(id,value)=>{
        active++;peak=Math.max(peak,active);
        try{if(++calls===1)await write.promise;await put(id,value);}finally{active--;}
    };
    await h.activity.open(oldTask);
    const oldRun={id:'old-local',phase:'edit'};h.activity.begin(oldTask,oldRun);
    h.activity.event(oldRun,{type:'tool_completed',callId:'old-tool'});
    const draining=h.activity.flush();assert.equal(active,1);
    const opening=h.activity.open(nextTask),nextRun={id:'next-local',phase:'edit'};
    const record=h.activity.begin(nextTask,nextRun);
    assert.equal(record,nextRun.activity,'begin returns the live record without awaiting either storage operation');
    h.activity.event(nextRun,{type:'model_started',round:1,attempt:1,at:500});
    assert.equal(h.activity.view().run,record);assert.equal(record.status,'running');assert.equal(calls,1);
    for(let index=0;index<80;index++)h.activity.event(nextRun,{type:'tool_completed',callId:'local-'+index,at:600+index});
    read.resolve({version:1,scopeKey:nextTask.scope.chatKey,archived:null,runs:[
        {id:'past-run',status:'completed',startedAt:1,endedAt:3,stats:knownStats(),entries:[]},
        {id:'next-local',status:'completed',startedAt:4,endedAt:5,stats:knownStats(),entries:[{id:'stale-body'}]},
    ]});
    await opening;
    assert.equal(h.activity.view().run,record,'late hydration must preserve the live object used by runtime callbacks');
    assert.equal(record.status,'running');assert.equal(record.entries.length,60);
    assert.deepEqual(h.activity.view().recentRuns.map(run=>run.id),['next-local','past-run']);
    assert.equal(h.activity.view().recentRuns.some(run=>run.id==='old-local'),false);
    assert.equal(calls,1,'the old checkpoint remains the only actual write');
    write.resolve();await draining;await h.activity.flush();
    assert.equal(peak,1);assert.equal(calls,2);
    assert.deepEqual(h.rows.get(oldTask.id).runs.map(run=>run.id),['old-local']);
    assert.deepEqual(h.rows.get(nextTask.id).runs.map(run=>run.id),['past-run','next-local']);
    assert.ok(h.rows.get(nextTask.id).runs.at(-1).entries.some(entry=>entry.id.endsWith('local-79')));
    assert.equal(h.jobWrites,0);
});

test('out-of-order task history cannot change the active task and the pending sidecar queue stays bounded',async t=>{
    const h=harness(t),a=job('order-a'),b=job('order-b'),readA=deferred(),readB=deferred(),readC=deferred(),write=deferred();
    const put=h.storage.putWorkActivity;let calls=0,active=0,peak=0;
    h.storage.getWorkActivity=id=>id===a.id?readA.promise:id===b.id?readB.promise:id==='order-c'?readC.promise:id==='order-g'?Promise.reject(Error('合成历史读取失败')):Promise.resolve();
    h.storage.putWorkActivity=async(id,value)=>{
        active++;peak=Math.max(peak,active);
        try{if(++calls===1)await write.promise;await put(id,value);}finally{active--;}
    };
    const openA=h.activity.open(a),runA={id:'a-live',phase:'edit'};h.activity.begin(a,runA);
    const openB=h.activity.open(b),runB={id:'b-live',phase:'edit'};h.activity.begin(b,runB);
    readB.resolve({version:1,scopeKey:b.scope.chatKey,runs:[{id:'b-history',status:'completed',entries:[]}],archived:null});
    await openB;
    assert.deepEqual(h.activity.view().recentRuns.map(run=>run.id),['b-live','b-history']);
    const draining=h.activity.flush();assert.equal(active,1);
    readA.resolve({version:1,scopeKey:a.scope.chatKey,runs:[{id:'a-history',status:'completed',entries:[]}],archived:null});
    await openA;
    assert.equal(h.activity.jobId,b.id);assert.equal(h.activity.view().run,runB.activity);
    assert.deepEqual(h.activity.view().recentRuns.map(run=>run.id),['b-live','b-history']);
    h.activity.count(runA,{materialReads:99});h.activity.finish(runA,'failed');
    assert.equal(h.activity.view().run,runB.activity);assert.equal(h.activity.view().totals.materialReads,0);
    let abandonedRead,abandonedSlot;
    for(const suffix of ['c','d','e','f','g']){
        const task=job('order-'+suffix),opening=h.activity.open(task),run={id:suffix+'-live',phase:'edit'};
        const record=h.activity.begin(task,run);
        assert.equal(record,run.activity);h.activity.event(run,{type:'tool_completed',callId:suffix});
        if(suffix==='c'){abandonedRead=opening;abandonedSlot=h.activity.slot;}else await opening;
        assert.ok(h.activity.pending.size<=4,'only latest data for four waiting tasks can be retained');
    }
    assert.equal(h.activity.view().run.id,'g-live');assert.equal(calls,1);
    assert.match(h.activity.view().persistenceError,/较早任务的部分进度可能未保存/);
    assert.match(h.activity.view().persistenceError,/历史读取失败/);
    assert.deepEqual(abandonedSlot.data.runs,[],'an evicted task cannot retain a large journal through its pending read');
    readC.resolve({version:1,scopeKey:a.scope.chatKey,runs:[{id:'c-stale',status:'completed',entries:[]}],archived:null});
    await abandonedRead;
    assert.equal(h.activity.view().run.id,'g-live');assert.equal(h.activity.pending.has('order-c'),false);
    write.resolve();await draining;await h.activity.flush();
    assert.equal(peak,1);assert.ok(calls<=5);assert.equal(h.activity.pending.size,0);
    for(const [id,value] of h.rows){
        const prefix=id.slice(-1)+'-';
        assert.ok(value.runs.every(run=>run.id.startsWith(prefix)),id+' must only receive its own runs');
        assert.ok(value.runs.length<=20&&value.runs.every(run=>run.entries.length<=60));
    }
    assert.equal(h.rows.get('order-g').runs[0].entries[0].id,'tool:root:g');
    assert.equal(h.jobWrites,0);
});

test('missing pre-upgrade usage stays partial and late hydration does not mistake the first new reply for old history',async t=>{
    const h=harness(t),legacy=job('legacy-usage'),fresh=job('fresh-usage'),read=deferred();
    legacy.messages.push({role:'assistant',content:'升级前的合成完整说明'});
    await h.activity.open(legacy);await h.activity.flush();
    assert.equal(h.activity.view().totals.usagePartial,true);
    assert.equal(h.activity.view().totals.modelRequests,null);
    assert.match(h.activity.view().totals.unknownReason,/historical_usage_unavailable/);
    assert.match(h.rows.get(legacy.id).archived.unknownReason,/historical_usage_unavailable/);
    h.storage.getWorkActivity=()=>read.promise;
    const opening=h.activity.open(fresh),run={id:'fresh-run',phase:'discuss'};h.activity.begin(fresh,run);
    fresh.messages.push({role:'assistant',content:'本次开始后才保存的合成说明'});
    h.activity.finish(run,'completed',knownStats());read.resolve();await opening;await h.activity.flush();
    assert.equal(h.activity.view().totals.usagePartial,false);
    assert.equal(h.activity.view().totals.unknownReason,null);
    assert.equal(h.rows.get(fresh.id).archived,null);
});
