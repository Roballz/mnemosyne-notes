import test from 'node:test';
import assert from 'node:assert/strict';
import { WorkbenchController } from '../lib/workbench/controller.js';
import { settingsWithDefaults } from '../lib/workbench/model.js';
import { prepareOperations } from '../lib/workbench/targets.js';
import { runFailure } from '../lib/workbench/failures.js';

const prepareWithHostTemplate=(operations,options)=>prepareOperations(operations,{...options,adapter:{worldEntryTemplate:{role:null,depth:4,order:100}}});
const scope={chatKey:'synthetic-chat',worldNames:['合成世界']};
const state=(content)=>({content,metadata:{}});
function setup(){
    const settings=new Map([['synthetic-chat',{archivedFloor:100}]]),jobs=new Map(),saved=[];
    const targets=[{id:'world:w:1',kind:'world',world:'合成世界',uid:1,title:'合成条目',content:'旧内容',metadata:{},selected:true}];
    const api={
        storage:{
            getSettings:async key=>structuredClone(settings.get(typeof key==='string'?key:key.chatKey)||{}),
            saveSettings:async(key,patch)=>{key=typeof key==='string'?key:key.chatKey;settings.set(key,{...settings.get(key),...patch});},
            putJob:async job=>{jobs.set(job.id,structuredClone(job));},getJob:async id=>structuredClone(jobs.get(id)),
            listJobs:async()=>[],pruneSnapshots:async()=>({deleted:0,hasMore:false}),
            saveBatch:async options=>{saved.push(structuredClone(options));return {complete:true,outcomes:options.items.map(i=>({itemId:i.id,status:i.accepted===false?'skipped':'applied'}))};},
        },
        targets:{captureScope:async()=>scope,listTargets:async()=>({targets,worlds:[{name:'合成世界'}]}),readTarget:async()=>state('当前新版本'),
            prepareOperations:async ops=>ops.map((op,i)=>({id:'item-'+i,target:typeof op.target==='string'?targets.find(t=>t.id===op.target)||{id:op.target}:op.target,title:'合成条目',action:op.action,before:state('旧内容'),after:op.action==='delete'?null:state(op.content||'新内容')}))},
        latestFloor:async()=>250,listPresets:async()=>[],captureTaskContextSeed:async()=>null,
    };
    const c=new WorkbenchController(api);Object.assign(c,{scope,settings:settingsWithDefaults(),state:{mode:'archive',archivedFloor:100},targets,worlds:[],selected:new Set(targets.map(t=>t.id)),lastFloor:250});
    c.captureTargets=targets;c.captureAllowed=new Set(targets.map(t=>t.id));
    c.verifySource=async job=>{if(job.sourceDirty)throw Error('source changed');};
    return {c,api,settings,jobs,saved};
}
const plan={batches:[{title:'第一批',instructions:'整理第一项'},{title:'第二批',instructions:'整理第二项'}]};
test('switching mode retains the unfinished archive task and starts free mode without discarding its drafts',async()=>{
    const {c,jobs,settings}=setup(),job=await c.newJob();
    await c.onTool(job,'plan','plan_archive',plan);job.status='planned';
    await c.switchMode('free');
    assert.equal(c.state.mode,'free');assert.equal(settings.get(scope.chatKey).mode,'free');assert.equal(c.job,null);
    assert.equal(jobs.get(job.id).status,'planned');assert.equal(jobs.get(job.id).plan.length,2);
    const free=await c.newJob();assert.equal(free.mode,'free');assert.notEqual(free.id,job.id);
    c.running=true;await assert.rejects(()=>c.switchMode('archive'),/停止|等待/);assert.equal(c.job,free);
});
test('manual archive resumes at its cursor with available history and carries retained keys into the next task',async()=>{
    const {c,jobs,settings,saved}=setup();
    const historyCutoffs=[];
    const captures=[],requests=[];
    c.api.captureHistory=async({firstFloor})=>{
        historyCutoffs.push(firstFloor);
        return {available:true,text:'已核实前情 '+firstFloor,coverage:{complete:false},warnings:['1034 个正文楼层未覆盖']};
    };
    c.api.captureWorkbenchContext=async options=>{
        captures.push(options);
        return {rawMessages:[{floor:options.firstFloor,role:'assistant',content:'衔接楼'}]};
    };
    c.api.runWorkbench=async(_,options)=>{
        requests.push(options.messages);
        if(options.tools.some(t=>t.name==='plan_archive'))await options.onTool('plan_archive',{batches:[plan.batches[0]]});
        return {text:'第一批计划'};
    };
    await c.send('整理新的 rolling');
    const failed=c.job;
    assert.equal(failed.status,'interrupted');assert.match(failed.error,/1034/);
    assert.equal(requests.length,0);
    // A job stored by the previous release has no manualArchive field.
    delete jobs.get(failed.id).manualArchive;
    await c.resume(failed.id);
    c.lastFloor=270;
    await c.setArchivedFloor(105,true);
    assert.equal(c.job.lastFloor,250);
    c.targets.push({id:'world:w:2',kind:'world',world:'合成世界',uid:2,title:'手动归档',content:'已有前情',metadata:{}});
    await c.select(['world:w:1','world:w:2']);
    await c.resume(failed.id);
    await c.send('',{retry:true});
    assert.equal(c.job.id,failed.id);assert.equal(c.job.status,'discussion');
    assert.deepEqual(captures.map(x=>[x.firstFloor,x.lastFloor,x.historyBlock]),[[105,250,'已核实前情 105']]);
    assert.deepEqual(captures[0].selectedTargets.map(t=>t.id),['world:w:1','world:w:2']);
    assert.deepEqual(requests[0][0],{role:'user',content:'整理新的 rolling'});
    assert.match(requests[0].at(-1).content,/只整理固定正文范围/);
    assert.deepEqual(c.job.carry,[]);
    assert.deepEqual(historyCutoffs,[100,105]);assert.equal(saved.length,0);
    await c.send('可以，开始吧');
    assert.equal(c.job.status,'planned');assert.equal(captures.at(-1).discussionOnly,true);
    assert.deepEqual(historyCutoffs,[100,105]);
    const retained={key:'上轮未收束',reason:'仍在进行',into:['world:w:1']};
    c.api.runWorkbench=async(_,options)=>{
        await options.onTool('propose_changes',{operations:[{action:'replace',target:'world:w:1',content:'新归档'}],report:{retained:[retained]}});
        return {text:'请审核本批'};
    };
    await c.send('',{execute:true});
    assert.equal(c.job.status,'review');
    assert.equal(captures.at(-1).historyBlock,'已核实前情 105');
    assert.equal(saved.length,0);
    await c.saveReviewed(c.currentBatch().items);
    assert.equal(settings.get(scope.chatKey).archivedFloor,250);
    c.api.latestFloor=async()=>270;
    await c.newJob();
    // Resume a job persisted by 0.2.12, which recorded only the manual source.
    jobs.get(c.job.id).history={source:'manualArchive'};
    await c.resume(c.job.id);
    await c.preview();
    assert.equal(captures.at(-1).historyBlock,'已核实前情 250');
    assert.equal(c.job.history.coverage.complete,false);
    assert.deepEqual(c.job.carry,[retained]);
    assert.deepEqual(settings.get(scope.chatKey).retained,[retained]);
    assert.deepEqual(captures.filter(x=>!x.discussionOnly).map(x=>[x.firstFloor,x.lastFloor]),[[105,250],[105,250],[250,270]]);
    assert.deepEqual(historyCutoffs,[100,105,105,250]);
    await c.setArchivedFloor(250,false);
    await assert.rejects(()=>c.preview(),/缺口/);
    assert.deepEqual(historyCutoffs,[100,105,105,250,250]);
});

test('manual continuation allows history gaps only for its chat and leaves free-mode history intact',async()=>{
    const {c,settings}=setup();let historyCalls=0;
    c.api.captureHistory=async()=>{historyCalls++;return {available:true,text:'之前的历史总结',coverage:{complete:false}};};
    c.api.captureWorkbenchContext=async options=>({...options,rawMessages:[]});
    await c.setArchivedFloor(100,true);
    assert.deepEqual([...settings.keys()],[scope.chatKey]);
    assert.deepEqual(await c.api.storage.getSettings({chatKey:'another-chat'}),{});
    await c.saveState({mode:'free'});
    const free=await c.preview();assert.equal(free.historyBlock,'之前的历史总结');assert.equal(historyCalls,1);
    await c.saveState({mode:'archive'});
    const manual=await c.preview();assert.equal(manual.historyBlock,'之前的历史总结');assert.equal(historyCalls,2);
    c.api.captureWorkbenchContext=async()=>{throw Error('正文楼层未完整返回');};
    await assert.rejects(()=>c.preview(),/正文楼层未完整返回/);
});

test('plan and tool proposals only stage durable drafts, not writes',async()=>{
    const {c,saved,jobs}=setup();const job=await c.newJob();
    await assert.rejects(()=>c.onTool(job,'plan','propose_changes',{operations:[]}));
    await c.onTool(job,'plan','plan_archive',plan);
    await c.onTool(job,'edit','propose_changes',{operations:[{action:'replace',target:'world:w:1',content:'新内容'}],report:{cleared:[{key:'demo',into:['world:w:1']}]}});
    assert.equal(saved.length,0);assert.equal(jobs.get(job.id).batches[0].items.length,1);
    await assert.rejects(()=>c.onTool(job,'edit','propose_changes',{operations:[{action:'replace',target:'outside',content:'无权'}]}),/未选中/);
});
test('each batch saves independently, final cutoff stays fixed while story continues',async()=>{
    const {c,settings,saved}=setup();c.state.throughFloor=250;const job=await c.newJob();
    await c.onTool(job,'plan','plan_archive',plan);
    await c.onTool(job,'edit','propose_changes',{operations:[{action:'replace',target:'world:w:1',content:'第一批'}],report:{cleared:[{key:'demo-a',into:['world:w:1']}]}});
    await c.saveReviewed(c.currentBatch().items);assert.equal(settings.get(scope.chatKey).archivedFloor,100);
    assert.equal(job.status,'ready');assert.equal(saved.length,1);
    await c.onTool(job,'edit','propose_changes',{operations:[{action:'replace',target:'world:w:1',content:'第二批'}],report:{retained:[{key:'demo-b',reason:'进行中',into:['world:w:1']}]}});
    c.lastFloor=280;await c.saveReviewed(c.currentBatch().items);
    assert.equal(job.status,'done');assert.equal(settings.get(scope.chatKey).archivedFloor,250);
    assert.match(job.finalReport,/demo-b/);assert.equal(saved.length,2);
    c.api.latestFloor=async()=>280;
    const next=await c.newJob();assert.equal(next.firstFloor,250);assert.equal(next.lastFloor,280);
});
test('skipped items remain retained and do not block other reviewed writes',async()=>{
    const {c}=setup(),job=await c.newJob();
    await c.onTool(job,'plan','plan_archive',{batches:[plan.batches[0]]});
    await c.onTool(job,'edit','propose_changes',{operations:[{action:'replace',target:'world:w:1',content:'新内容'}],report:{cleared:[{key:'demo',into:['world:w:1']}]}});
    c.currentBatch().items[0].accepted=false;await c.saveReviewed(c.currentBatch().items);
    assert.equal(job.report.cleared.length,0);assert.equal(job.report.retained[0].key,'demo');
});
test('partial or unknown host writes never advance the archive cursor',async()=>{
    const {c,api,settings}=setup(),job=await c.newJob();
    await c.onTool(job,'plan','plan_archive',{batches:[plan.batches[0]]});
    await c.onTool(job,'edit','propose_changes',{operations:[{action:'replace',target:'world:w:1',content:'新内容'}]});
    api.storage.saveBatch=async options=>({complete:false,outcomes:options.items.map(item=>({itemId:item.id,status:'unknown'}))});
    await c.saveReviewed(c.currentBatch().items);
    assert.equal(settings.get(scope.chatKey).archivedFloor,100);assert.equal(c.currentBatch().status,'partial');
});
test('changing a captured floor blocks writes; newer story floors do not invalidate',async()=>{
    const {c,saved}=setup(),job=await c.newJob();
    await c.onTool(job,'plan','plan_archive',{batches:[plan.batches[0]]});
    await c.onTool(job,'edit','propose_changes',{operations:[{action:'replace',target:'world:w:1',content:'新内容'}]});
    c.invalidateSource(251,'MESSAGE_EDITED');assert.equal(job.sourceDirty,undefined);
    c.invalidateSource(220,'MESSAGE_SWIPED');assert.equal(job.sourceDirty,true);
    await assert.rejects(()=>c.saveReviewed(c.currentBatch().items),/source changed/);assert.equal(saved.length,0);
});
test('manual cursor changes are not overwritten by a late task',async()=>{
    const {c,settings}=setup(),job=await c.newJob();
    await c.onTool(job,'plan','plan_archive',{batches:[plan.batches[0]]});
    await c.onTool(job,'edit','propose_changes',{operations:[{action:'replace',target:'world:w:1',content:'新内容'}]});
    settings.set(scope.chatKey,{archivedFloor:230});
    await c.saveReviewed(c.currentBatch().items);assert.equal(settings.get(scope.chatKey).archivedFloor,230);assert.equal(job.cursorConflict,true);
});
test('rollback stages old content against current text, with no direct mutation',async()=>{
    const {c,saved}=setup();
    await c.stageRestore({id:'snap-old',scopeKey:scope.chatKey,title:'合成旧版本',target:{id:'world:w:1',kind:'world',world:'合成世界',uid:1},before:state('更早内容'),after:state('中间版本')});
    assert.equal(c.currentBatch().items[0].before.content,'当前新版本');
    assert.equal(c.currentBatch().items[0].after.content,'更早内容');assert.equal(saved.length,0);
    assert.equal(c.job.mode,'free');
});
test('draft persistence failure prevents any host write',async()=>{
    const {c,api,saved}=setup(),job=await c.newJob();
    await c.onTool(job,'plan','plan_archive',{batches:[plan.batches[0]]});
    await c.onTool(job,'edit','propose_changes',{operations:[{action:'replace',target:'world:w:1',content:'新内容'}]});
    api.storage.putJob=async()=>{throw Error('storage unavailable');};
    await assert.rejects(()=>c.saveReviewed(c.currentBatch().items),/storage unavailable/);assert.equal(saved.length,0);
});

test('duplicate send gestures cannot start concurrent workbench requests',async()=>{
    const {c,api}=setup();let release,calls=0;
    c.captureFor=()=>new Promise(resolve=>{release=resolve;});
    api.runWorkbench=async()=>{calls++;return {text:'规划讨论',finishReason:'stop'};};
    c.api.runWorkbench=api.runWorkbench;
    const first=c.send('合成请求');
    await assert.rejects(()=>c.send('重复请求'),/正在处理/);
    for(let i=0;i<20&&!release;i++)await new Promise(resolve=>setImmediate(resolve));
    assert.ok(release);release({});
    await first;assert.equal(calls,1);assert.equal(c.starting,false);
});
test('concurrent save clicks cannot duplicate writes while validating source',async()=>{
    const {c,saved}=setup(),job=await c.newJob();
    await c.onTool(job,'plan','plan_archive',{batches:[plan.batches[0]]});
    await c.onTool(job,'edit','propose_changes',{operations:[{action:'replace',target:'world:w:1',content:'新内容'}]});
    let start,release;
    const verifying=new Promise(resolve=>{start=resolve;});
    c.verifySource=()=>new Promise(resolve=>{release=resolve;start();});
    const first=c.saveReviewed(c.currentBatch().items);
    await verifying;
    await assert.rejects(()=>c.saveReviewed(c.currentBatch().items),/等待/);
    release();await first;assert.equal(saved.length,1);
});

test('multiple proposal calls get unique item ids; created refs use journal UIDs in later batches',async()=>{
    const {c,api,settings}=setup(),job=await c.newJob();
    await c.onTool(job,'plan','plan_archive',plan);
    api.targets.prepareOperations=async ops=>ops.map(op=>({id:'item-0',target:{id:'world:w:new:0',kind:'world',world:'合成世界'},title:op.content,action:'create',before:null,after:state(op.content)}));
    const a=await c.onTool(job,'edit','propose_changes',{operations:[{action:'create',target:{kind:'world',world:'合成世界'},content:'S-010 合成甲'}],report:{cleared:[{key:'demo-a',into:['S-010']}]}});
    const b=await c.onTool(job,'edit','propose_changes',{operations:[{action:'create',target:{kind:'world',world:'合成世界'},content:'S-011 合成乙'}],report:{cleared:[{key:'demo-b',into:['S-011']}]}});
    assert.equal(b.items.length,2);assert.deepEqual(b.items[0],a.items[0]);
    assert.notEqual(a.items[0].id,b.items[1].id);assert.notEqual(a.items[0].target,b.items[1].target);
    api.storage.saveBatch=async options=>({complete:true,outcomes:options.items.map((item,i)=>({itemId:item.id,status:'applied',target:{...item.target,uid:i+10,id:'world:w:'+(i+10)}}))});
    await c.saveReviewed(c.currentBatch().items);
    assert.deepEqual(job.batches[0].items.map(i=>i.target.id),['world:w:10','world:w:11']);
    assert.deepEqual(job.report.cleared.map(r=>r.into[0]),['world:w:10','world:w:11']);
    assert.ok(c.selected.has('world:w:10'));assert.ok(settings.get(scope.chatKey).selectedTargetIds.includes('world:w:11'));
});

test('previewed archive drafts follow range and cursor changes while invalidating the old capture',async()=>{
    const {c,settings,jobs}=setup();
    c.captureFor=async job=>{
        job.sourceSignature='synthetic-preview-signature';job.history={revision:1};
        c.capture={firstFloor:job.firstFloor,lastFloor:job.lastFloor};return c.capture;
    };
    assert.deepEqual(await c.preview(),{firstFloor:100,lastFloor:250});
    await c.saveState({throughFloor:180});
    assert.equal(c.state.throughFloor,180);assert.equal(c.job.lastFloor,180);
    assert.equal(c.capture,null);assert.equal(c.job.sourceSignature,undefined);assert.equal(c.job.history,undefined);
    assert.equal(jobs.get(c.job.id).lastFloor,180);
    await c.preview();await c.setArchivedFloor(120);
    assert.equal(c.job.firstFloor,120);assert.equal(c.job.lastFloor,180);assert.equal(c.job.cursorBase,120);
    assert.equal(c.capture,null);assert.equal(settings.get(scope.chatKey).archivedFloor,120);
    assert.equal(jobs.get(c.job.id).firstFloor,120);
    await c.onTool(c.job,'plan','plan_archive',{batches:[plan.batches[0]]});
    c.job.status='planned'; // send() publishes this status after the complete planning turn.
    await c.setArchivedFloor(150);
    assert.equal(c.job.firstFloor,120,'planned jobs keep their captured range');
    assert.equal(c.job.cursorBase,120,'a manual cursor change must still be detectable at finalization');
});

test('previewed free drafts follow both range boundaries',async()=>{
    const {c,jobs}=setup();Object.assign(c.state,{mode:'free',firstFloor:20,throughFloor:120});
    c.captureFor=async job=>({firstFloor:job.firstFloor,lastFloor:job.lastFloor});
    assert.deepEqual(await c.preview(),{firstFloor:20,lastFloor:120});
    await c.saveState({firstFloor:40,throughFloor:100});
    assert.deepEqual({first:c.job.firstFloor,last:c.job.lastFloor},{first:40,last:100});
    assert.equal(jobs.get(c.job.id).firstFloor,40);assert.equal(c.job.batches.length,1);
});

test('invalid draft ranges are rejected before changing persisted settings or task state',async()=>{
    const {c,settings,jobs}=setup();await c.newJob();
    const beforeState=structuredClone(c.state),beforeSettings=structuredClone(settings.get(scope.chatKey)),beforeJob=structuredClone(c.job);
    await assert.rejects(()=>c.saveState({throughFloor:99}),/范围|楼层/);
    assert.deepEqual(c.state,beforeState);assert.deepEqual(settings.get(scope.chatKey),beforeSettings);
    assert.deepEqual(c.job,beforeJob);assert.deepEqual(jobs.get(c.job.id),beforeJob);
});

async function preparedArchive(){
    const env=setup();env.api.targets.prepareOperations=prepareWithHostTemplate;env.c.captureCatalogTargets=env.c.targets;
    const job=await env.c.newJob();await env.c.onTool(job,'plan','plan_archive',{batches:[plan.batches[0]]});
    return {...env,job};
}
const createFormal=content=>({action:'create',target:{kind:'world',world:'合成世界'},content,metadata:{comment:'合成归档容器'}});

test('running, stale-list and stale-task review drafts cannot overwrite complete proposals',async()=>{
    const {c,job}=await preparedArchive();
    await c.onTool(job,'edit','propose_changes',{operations:[createFormal('## S-121 合成甲\n事实甲')]});
    const expected={jobId:job.id,batchId:c.currentBatch().id},old=structuredClone(c.currentBatch().items);
    c.running=true;
    await assert.rejects(()=>c.saveDraft(old,0,expected),/等待|生成/);
    c.running=false;
    await c.onTool(job,'edit','propose_changes',{operations:[createFormal('## S-122 合成乙\n事实乙')]});
    const complete=structuredClone(c.currentBatch().items);
    await assert.rejects(()=>c.saveDraft(old,0,expected),/新版本|过期/);
    await assert.rejects(()=>c.saveDraft(complete,0,{...expected,jobId:'stale-job'}),/过期/);
    await assert.rejects(()=>c.saveDraft(complete,0,{...expected,batchId:'stale-batch'}),/过期/);
    assert.deepEqual(c.currentBatch().items,complete);
    const edit=structuredClone(complete);edit[0].after.content='## S-121 合成甲\n人工确认事实';
    await c.saveDraft(edit,0,expected);assert.equal(c.currentBatch().items.length,2);
    assert.equal(c.currentBatch().items[0].after.content,edit[0].after.content);
});

test('archive proposals accept more than 100 operations, repeated formal numbers, long sections and 了',async()=>{
    const {c,job,jobs}=await preparedArchive();
    c.targets[0].content='## P-131 现有同编号\n旧记录';
    const content='## P-131 合成甲\n已经记录了事实。'+'甲'.repeat(801);
    await c.onTool(job,'edit','propose_changes',{operations:Array.from({length:125},()=>createFormal(content))});
    assert.equal(c.currentBatch().items.length,125);assert.equal(jobs.get(job.id).batches[0].items.length,125);
    assert.ok(c.currentBatch().items.every(item=>item.after.content===content));
    const accepted=structuredClone(c.currentBatch().items);
    await c.onTool(job,'edit','propose_changes',{operations:[createFormal('## P-131 合成甲\n事实甲')]});
    assert.equal(c.currentBatch().items.length,126);
    assert.deepEqual(c.currentBatch().items.slice(0,125),accepted);
    assert.deepEqual(jobs.get(job.id).batches[0].items,c.currentBatch().items);
});

test('manual review can save duplicate formal numbers and unvalidated wording',async()=>{
    const {c,job,saved}=await preparedArchive();
    await c.onTool(job,'edit','propose_changes',{operations:[
        createFormal('## R-141 合成关系甲\n事实甲'),createFormal('## R-142 合成关系乙\n事实乙'),
    ]});
    const edits=structuredClone(c.currentBatch().items);
    edits[1].after.content='## R-141 人工确认的同编号关系\n已经确认了。'+'乙'.repeat(801);
    await c.saveReviewed(edits);
    assert.equal(saved.length,1);assert.equal(c.saving,false);
    assert.equal(saved[0].items[1].after.content,edits[1].after.content);
});

test('failed proposals retain drafts and diagnostic history across reload, discussion and manual retry',async()=>{
    const {c,job,jobs,saved}=await preparedArchive();let requests=0;
    c.captureFor=async()=>{c.captureTargets=c.targets;c.captureAllowed=new Set(c.targets.map(t=>t.id));return {};};
    c.api.runWorkbench=async(_,options)=>{
        requests++;
        options.onText('已返回的正文','已返回的正文');
        await options.onTool('propose_changes',{operations:[createFormal('## S-191 已完成草案\n事实甲')]});
        throw runFailure(Error('补丁原文未唯一命中'),'tool',{toolName:'propose_changes',callId:'failed-call'});
    };
    await c.send('',{execute:true});
    assert.equal(requests,1);assert.equal(job.status,'interrupted');assert.match(job.error,/工具执行失败.*propose_changes/);
    assert.equal(job.batches[0].items.length,1);assert.equal(job.batches[0].status,'review');assert.equal(saved.length,0);
    c.job=structuredClone(jobs.get(job.id));
    const originalFailure=structuredClone(c.job.messages.find(m=>m.kind==='failure'));
    assert.equal(originalFailure.failure.message,'补丁原文未唯一命中');
    assert.ok(c.job.messages.some(m=>m.incomplete&&m.content==='已返回的正文'));
    c.api.runWorkbench=async(_,options)=>{
        requests++;assert.ok(!options.tools.some(t=>t.name==='propose_changes'));
        return {text:'记下补充要求，等你重新提交。'};
    };
    await c.send('失败的条目先保留更多上下文');
    assert.equal(requests,2);assert.equal(c.job.status,'interrupted');assert.equal(c.job.failure.phase,'edit');
    const priorTarget=c.job.batches[0].items[0].target.id;
    c.api.runWorkbench=async(_,options)=>{
        requests++;assert.ok(options.tools.some(t=>t.name==='propose_changes'));
        assert.match(options.messages.at(-1).content,/补丁原文未唯一命中/);
        assert.ok(priorTarget.startsWith('world:'+encodeURIComponent('合成世界')+':new:entry-'));
        assert.ok(options.messages.at(-1).content.includes(decodeURIComponent(priorTarget)));
        assert.ok(!options.messages.at(-1).content.includes(priorTarget));
        assert.match(options.messages.at(-1).content,/补充的重试要求/);
        await options.onTool('propose_changes',{operations:[createFormal('## S-192 手动重试草案\n事实乙')]});
        return {text:'请审核本批修改。'};
    };
    await c.send('补充的重试要求',{retry:true});
    assert.equal(requests,3);assert.equal(c.job.status,'review');assert.equal(c.job.failure,undefined);
    assert.equal(c.job.batches[0].items.length,2);assert.equal(saved.length,0);
    assert.equal(c.job.batches[0].items[0].target.id,priorTarget);
    assert.deepEqual(c.job.messages.find(m=>m.kind==='failure'),originalFailure);
    assert.deepEqual(jobs.get(job.id).messages.find(m=>m.kind==='failure'),originalFailure);
    c.job.failure=originalFailure.failure;c.job.batches[0].status='partial';
    await assert.rejects(c.send('',{retry:true}),/先审核并保存/);
});

test('review preparation recovers journal locks and applied creations despite an older skipped draft',async()=>{
    const {c,api,settings,jobs,saved}=setup(),journalReads=[];
    api.targets.prepareOperations=prepareWithHostTemplate;c.captureCatalogTargets=c.targets;
    const job=await c.newJob();await c.onTool(job,'plan','plan_archive',plan);
    await c.onTool(job,'edit','propose_changes',{operations:[
        createFormal('## S-151 合成已写入条目\n事实甲'),createFormal('## S-152 合成待确认条目\n事实乙'),
    ],report:{cleared:[{key:'recovered-key',into:['S-151']}],retained:[{key:'ongoing-key',reason:'继续使用',into:['S-152']}]}});
    const batch=c.currentBatch(),[created,pending]=batch.items;
    created.accepted=false;await c.persist();
    const actualCreated={...created.target,id:'world:w:151',uid:151},actualPending={...pending.target,id:'world:w:152',uid:152};
    api.storage.getBatchOutcomes=async options=>{
        journalReads.push(structuredClone(options));
        return [
            {itemId:created.id,status:'applied',target:actualCreated,snapshotId:'synthetic-applied-journal'},
            {itemId:pending.id,status:'prepared',target:actualPending,snapshotId:'synthetic-prepared-journal'},
        ];
    };
    await c.prepareReview();
    assert.equal(journalReads.length,1);assert.equal(journalReads[0].jobId,job.id);
    assert.equal(journalReads[0].batchId,job.id+':'+batch.id);assert.equal(journalReads[0].items[0].accepted,false);
    assert.equal(batch.items[0].accepted,true);assert.deepEqual(batch.items[0].target,actualCreated);
    assert.equal(batch.outcomes.find(o=>o.itemId===pending.id).status,'prepared');
    assert.equal(batch.outcomes.find(o=>o.itemId===pending.id).snapshotId,'synthetic-prepared-journal');
    assert.equal(jobs.get(job.id).batches[0].outcomes[1].snapshotId,'synthetic-prepared-journal');
    api.storage.saveBatch=async options=>{
        saved.push(structuredClone(options));
        return {complete:true,outcomes:options.items.map(item=>({itemId:item.id,status:'applied',target:item.target,snapshotId:'synthetic-'+item.target.uid}))};
    };
    await c.saveReviewed(structuredClone(batch.items),{jobId:job.id,batchId:batch.id});
    assert.equal(saved[0].items[0].accepted,true);assert.equal(job.status,'ready');assert.equal(c.currentBatch().id,'batch-2');
    assert.ok(c.selected.has(actualCreated.id));assert.ok(settings.get(scope.chatKey).selectedTargetIds.includes(actualCreated.id));
    assert.deepEqual(job.report.cleared,[{key:'recovered-key',into:[actualCreated.id]}]);
    assert.deepEqual(job.report.retained,[{key:'ongoing-key',reason:'继续使用',into:[actualPending.id]}]);
    c.targets.push(...batch.items.map(item=>({...item.target,...item.after,title:item.title})));
    let nextCapture;
    c.api.captureHistory=async()=>({available:false,text:'',warnings:[]});c.api.getDefaultPreset=()=>'';
    c.api.captureWorkbenchContext=async options=>{nextCapture=options;return {rawMessages:[]};};
    await c.captureFor(job);
    assert.ok(nextCapture.selectedTargets.some(target=>target.id===actualCreated.id),'the next batch must receive the journal-confirmed creation');
});

test('stale review saves cannot write another batch even when item counts match',async()=>{
    const {c,saved}=setup(),job=await c.newJob();await c.onTool(job,'plan','plan_archive',plan);
    await c.onTool(job,'edit','propose_changes',{operations:[{action:'replace',target:'world:w:1',content:'第一批确认文本'}]});
    const oldItems=structuredClone(c.currentBatch().items),oldIdentity={jobId:job.id,batchId:c.currentBatch().id};
    await c.saveReviewed(oldItems,oldIdentity);assert.equal(saved.length,1);
    await c.onTool(job,'edit','propose_changes',{operations:[{action:'replace',target:'world:w:1',content:'第二批确认文本'}]});
    const current=structuredClone(c.currentBatch().items),identity={jobId:job.id,batchId:c.currentBatch().id};
    assert.equal(current.length,oldItems.length);
    await assert.rejects(()=>c.saveReviewed(oldItems,oldIdentity),/过期|新版本/);
    await assert.rejects(()=>c.saveReviewed(current,oldIdentity),/过期|新版本/);
    await assert.rejects(()=>c.saveReviewed(current,{...identity,jobId:'other-job'}),/过期|新版本/);
    const oldIds=structuredClone(current);oldIds[0].id=oldItems[0].id;
    await assert.rejects(()=>c.saveReviewed(oldIds,identity),/过期|新版本/);
    assert.equal(saved.length,1);assert.deepEqual(c.currentBatch().items,current);assert.equal(c.saving,false);
    await c.saveReviewed(current,identity);assert.equal(saved.length,2);assert.equal(job.status,'done');
});

test('archive discusses, registers an approved revision, and takes direction between independent batches',async()=>{
    const {c,saved}=setup();
    c.captureFor=async()=>{c.captureTargets=c.targets;c.captureAllowed=new Set(c.targets.map(t=>t.id));return {};};
    const toolNames=o=>o.tools.map(t=>t.name);
    c.api.runWorkbench=async(_,o)=>{
        assert.deepEqual(toolNames(o),[]);assert.equal(o.plainReply,true);
        return {text:'合成初稿：按人物分组。'};
    };
    await c.send('整理档案');assert.equal(c.job.status,'discussion');assert.deepEqual(c.job.batches,[]);
    await assert.rejects(c.onTool(c.job,'discuss','plan_archive',plan),/采用方案/);
    c.api.runWorkbench=async(_,o)=>{
        assert.deepEqual(toolNames(o),[]);assert.equal(o.plainReply,true);
        return {text:'合成修订：按时间分为早、晚两批。'};
    };
    await c.send('好，但换成按时间分批');assert.deepEqual(c.job.plan,[]);
    const batches=[{title:'早',targets:['S-001']},{title:'晚',targets:['P-002']}];
    c.api.runWorkbench=async(_,o)=>{
        assert.deepEqual(toolNames(o),['plan_archive']);
        assert.match(JSON.stringify(o.messages),/按时间分为早、晚/);
        await o.onTool('plan_archive',{batches});return {text:'已登记'};
    };
    await c.send('就这样，开始更新');assert.equal(c.job.status,'planned');
    assert.equal(c.job.plan[0].instructions,'');assert.equal(saved.length,0);
    c.api.runWorkbench=async(_,o)=>{
        assert.ok(!toolNames(o).includes('propose_changes'));
        return {text:'已记下，第二批保留原称呼。'};
    };
    await c.send('第二批保留原称呼');assert.equal(c.job.status,'planned');
    c.api.runWorkbench=async(_,o)=>{
        assert.match(o.messages.at(-1).content,/本批目标：S-001/);
        await o.onTool('propose_changes',{operations:[{action:'replace',target:'world:w:1',content:'合成新内容'}]});
        return {text:'请审核'};
    };
    await c.send('开始第一批');assert.equal(c.job.status,'review',c.job.error);
    await c.saveReviewed(c.currentBatch().items);assert.equal(c.job.status,'ready');
    const first=structuredClone(c.job.batches[0]);
    c.api.runWorkbench=async(_,o)=>{
        assert.ok(!toolNames(o).includes('propose_changes'));
        await o.onTool('plan_archive',{batches:[{title:'更新后的晚批',targets:['P-002','R-003']}]});
        return {text:'已调整余下批次'};
    };
    await c.send('确定，把剩下的关系条目移到晚批');assert.equal(c.job.status,'ready');
    assert.deepEqual(c.job.batches[0],first);
    c.api.runWorkbench=async(_,o)=>{
        assert.match(JSON.stringify(o.messages),/第二批保留原称呼/);
        assert.match(o.messages.at(-1).content,/本批目标：P-002、R-003/);return {text:'测试结束'};
    };
    await c.send('继续下一批');assert.equal(saved.length,1);
});

test('a caught hard tool rejection cannot be hidden by a later normal adapter response',async()=>{
    const {c,saved}=setup();
    c.captureFor=async()=>({});
    c.api.runWorkbench=async(_,options)=>{
        await assert.rejects(options.onTool('plan_archive',plan),/采用方案/);
        return {text:'不应成为成功确认的回复'};
    };
    await c.send('先讨论');
    assert.equal(c.job.status,'interrupted');assert.match(c.job.error,/采用方案/);
    assert.deepEqual(c.job.plan,[]);assert.equal(c.job.pendingReply,undefined);assert.equal(saved.length,0);
    assert.equal(c.job.messages.some(message=>message.role==='assistant'&&!message.incomplete&&message.content),false);
});

test('opening or resuming a v0.2.6 archive repairs two saved reports before continuing its third review',async()=>{
    for(const via of ['open','resume']){
        const {c,api,settings,jobs,saved}=setup(),job=await c.newJob();
        const row=(key,...into)=>({key,into});
        const stale={cleared:[],retained:[{key:'旧误报',into:[],reason:'待核对'}],closed:[]};
        function batch(n,content,report){
            const id='item-'+n,target={id:'world:w:'+n,kind:'world',world:'合成世界',uid:n};
            return {id:'batch-'+n,index:n-1,title:'合成第'+n+'批',status:'saved',
                items:[{id,action:'replace',target,before:state('旧文'),after:state(content),accepted:true}],
                outcomes:[{itemId:id,status:'applied',target}],report,savedReport:structuredClone(stale)};
        }
        const first=batch(1,'## S-001 合成甲',{cleared:[row('两批共同归档','S-001','P-002'),row('待第三批','R-003')]});
        const second=batch(2,'**P-002** 合成乙',{cleared:[row('引用第一批','S-001')],
            retained:[{...row('仍在进行','P-002'),reason:'明确保留'}]});
        const third=batch(3,'## R-003 手动修订',{cleared:[row('第三批回指','P-002')]});
        third.status='review';third.reviewIndex=0;delete third.outcomes;delete third.savedReport;
        job.batches=[first,second,third];job.status='review';job.report=stale;
        await c.persist();c.job=null;
        api.storage.listJobs=async()=>[{id:job.id,status:'review',mode:'archive'}];
        const originalDraft=structuredClone(third);
        let puts=0;const put=api.storage.putJob;
        api.storage.putJob=async value=>{puts++;await put(value);};
        if(via==='open'){await c.open();await c.open();}else await c.resume(job.id);
        assert.equal(puts,1,'repair shares resume persistence and repeated open is read-only');
        assert.deepEqual(c.currentBatch(),originalDraft);
        assert.deepEqual(c.job.batches.map(b=>b.status),['saved','saved','review']);
        assert.deepEqual(c.job.report.cleared,[row('两批共同归档','world:w:1','world:w:2'),row('引用第一批','world:w:1')]);
        assert.deepEqual(c.job.report.retained.map(r=>r.key),['待第三批','仍在进行']);
        assert.deepEqual(jobs.get(job.id).report,c.job.report);
        assert.deepEqual(c.job.batches[0].report,first.report);
        assert.equal(saved.length,0);assert.equal(settings.get(scope.chatKey).archivedFloor,100);
        await c.saveReviewed(c.currentBatch().items);
        assert.deepEqual(saved.map(s=>s.batchId),[job.id+':batch-3']);
        assert.deepEqual(c.job.report.cleared.map(r=>r.key),['两批共同归档','待第三批','引用第一批','第三批回指']);
        assert.deepEqual(c.job.report.retained,[{...row('仍在进行','world:w:2'),reason:'明确保留'}]);
        assert.deepEqual(settings.get(scope.chatKey).retained,c.job.report.retained);
        assert.match(c.job.finalReport,/共4个/);
        const next=await c.newJob();assert.deepEqual(next.carry,[{...row('仍在进行','world:w:2'),reason:'明确保留'}]);
    }
});

test('final review checkpoints its edited draft once before checking the source',async()=>{
    const {c,api,jobs,saved}=setup(),job=await c.newJob();
    await c.onTool(job,'plan','plan_archive',plan);
    await c.onTool(job,'edit','propose_changes',{operations:[{action:'replace',target:'world:w:1',content:'生成稿'}]});
    const edits=structuredClone(c.currentBatch().items);edits[0].after.content='手改稿';
    let puts=0;const put=api.storage.putJob;api.storage.putJob=async value=>{puts++;await put(value);};
    c.verifySource=async()=>{throw Error('合成来源变化');};
    await assert.rejects(()=>c.saveReviewed(edits),/合成来源变化/);
    assert.equal(puts,1);assert.equal(jobs.get(job.id).batches[0].items[0].after.content,'手改稿');
    assert.equal(jobs.get(job.id).batches[0].status,'review');assert.equal(saved.length,0);
});

test('archive retries send only unresolved edits and their exact target base across restarts',async()=>{
    const {c,job,jobs,saved}=await preparedArchive();
    const target=c.targets[0],base='甲段\nS-1 重名\nS-2 重名\n尾段';
    target.content=base;
    const op=edits=>({target:target.id,action:'patch',edits});
    job.messages.push({role:'user',content:'仅首次发送的分批讨论'});
    const report={cleared:[{key:'本批记录',into:[target.id]}]};
    const originalCaptures=[],historyCalls=[],requests=[];
    c.api.getDefaultPreset=async()=>({});
    c.api.captureHistory=async()=>{historyCalls.push(1);return {text:'仅首次发送的历史',coverage:{complete:true}};};
    c.api.captureWorkbenchContext=async options=>{originalCaptures.push(options);return {rawMessages:options.discussionOnly?[]:[{content:'仅首次发送的正文'}]};};
    let response,firstReceipt;
    c.api.runWorkbench=async(_,opts)=>{
        requests.push(opts);
        try{return await response(opts);}catch(error){
            if(error.failure||error.name==='AbortError')throw error;
            throw runFailure(error,'tool',{toolName:opts.tools.at(-1)?.name});
        }
    };
    response=async opts=>{
        firstReceipt=await opts.onTool('propose_changes',{operations:[
            op([{oldText:'甲段',newText:'修订甲段'}]),
            op([{oldText:'重名',newText:'乙改稿'},{oldText:'尾段',newText:'已保留尾段'},{oldText:'笔误',newText:'丙改稿'}]),
            op([{oldText:'乙改稿',newText:'乙定稿'}]),
            createFormal('已成功的独立草案'),
        ],report});
        assert.equal(firstReceipt.status,'repair_required');
        const complete=await opts.onToolRoundComplete({round:1,calls:[{id:'initial',name:'propose_changes'}],results:[{id:'initial',name:'propose_changes',value:firstReceipt}]});
        assert.equal(complete.readyForReply,false);
        return {text:''};
    };
    await c.send('',{execute:true});
    const batch=c.currentBatch(),created=batch.items[0],group=batch.patchRepair.groups[0];
    assert.equal(requests.length,1);
    assert.deepEqual(group.pending.map(e=>e.reason),['原文有多处匹配','原文未命中']);
    assert.equal(jobs.get(job.id).batches[0].items[0].id,created.id);
    assert.equal(group.ranges.length,1);assert.equal(group.remaining.length,1);
    assert.equal(job.failure,undefined);assert.equal(firstReceipt.repair[0].patches[0].oldText,'重名');assert.equal(firstReceipt.repair[0].patches[0].newText,'乙改稿');
    assert.equal(saved.length,0);
    await assert.rejects(c.saveReviewed(batch.items),/待修|完整改动说明/);
    const [a,b]=group.pending.map(e=>e.id);
    await c.resume(job.id);
    response=async opts=>{
        assert.deepEqual(opts.tools.map(t=>t.name),['repair_patches']);
        const prompt=opts.messages.map(m=>m.content).join('\n');
        assert.match(prompt,/修订甲段/);assert.match(prompt,/乙改稿/);assert.match(prompt,/补充说明/);
        assert.doesNotMatch(prompt,/已成功的独立草案|已保留尾段|仅首次发送|本批记录/);
        const receipt=await opts.onTool('repair_patches',{corrections:[
            {id:a,oldText:'S-1 重名',newText:'S-1 乙改稿'},
            {id:b,oldText:'尾段',newText:'错误覆盖'},
        ]});
        assert.equal(receipt.status,'repair_required');assert.deepEqual(receipt.remaining,[b]);
        return {text:''};
    };
    await c.send('补充说明',{retry:true});
    const partial=c.currentBatch().patchRepair.groups[0];
    assert.deepEqual(partial.pending.map(e=>[e.id,e.oldText,e.newText,e.lastAttempt.oldText]),[[b,'笔误','丙改稿','尾段']]);
    assert.match(partial.pending[0].reason,/重叠/);assert.equal(partial.ranges.length,2);
    assert.equal(c.job.status,'interrupted');assert.deepEqual(c.currentBatch().items,[created]);
    await c.resume(job.id);
    response=async opts=>{await opts.onTool('repair_patches',{corrections:[{id:a,oldText:'S-2 重名',newText:'不应再次接受'}]});};
    await c.send('',{retry:true});
    assert.match(c.job.error,/编号未知/);assert.deepEqual(c.currentBatch().patchRepair.groups[0],partial);
    response=async opts=>{
        assert.doesNotMatch(opts.messages.at(-1).content,/乙改稿/);
        const receipt=await opts.onTool('repair_patches',{corrections:[{id:b,oldText:'S-2 重名',newText:'S-2 丙改稿'}]});
        assert.equal(receipt.status,'pending_review');assert.equal(receipt.items.length,2);
        await opts.onToolRoundComplete({round:1,calls:[{id:'final-repair',name:'repair_patches'}],results:[{id:'final-repair',name:'repair_patches',value:receipt}]});
        throw runFailure(Error('工具成功后的回复中断'),'model');
    };
    await c.send('',{retry:true});
    const complete=c.currentBatch();assert.equal(complete.patchRepair,undefined);
    assert.equal(c.job.status,'interrupted');assert.equal(complete.items.length,2);
    assert.equal(c.job.pendingReply.batchId,complete.id);assert.equal(c.job.pendingReply.draftRevision,complete.draftRevision);
    assert.equal(c.canReview(),false);await assert.rejects(c.saveReviewed(complete.items),/完整改动说明/);
    assert.equal(complete.items[1].before.content,base);assert.equal(complete.items[1].after.content,'修订甲段\nS-1 乙定稿\nS-2 丙改稿\n已保留尾段');
    assert.deepEqual(complete.items[0],created);assert.deepEqual(complete.report.cleared,report.cleared);
    const persistedItems=structuredClone(complete.items),draftRevision=complete.draftRevision;
    response=async opts=>{
        assert.equal(opts.replyOnly,true);assert.deepEqual(opts.tools,[]);
        assert.doesNotMatch(opts.messages.at(-1).content,/仅首次发送的正文|已保留尾段/);
        const text='本批修改原有条目一项、新增条目一项。草案已暂存，尚未写入世界书，请审核。';
        await opts.onReply({text,path:'output/mnemosyne-workbench.md',signal:opts.signal,round:1});
        assert.equal(c.canReview(),true);
        return {text};
    };
    await c.send('',{retry:true});
    assert.equal(c.job.status,'review');assert.equal(c.job.pendingReply,undefined);assert.equal(c.job.failure,undefined);
    assert.deepEqual(c.currentBatch().items,persistedItems);assert.equal(c.currentBatch().draftRevision,draftRevision);
    assert.equal(originalCaptures.filter(o=>o.discussionOnly).length,4);assert.equal(historyCalls.length,1);
    assert.equal(saved.length,0);await c.saveReviewed(c.currentBatch().items);assert.equal(saved.length,1);
});

test('a repair checkpoint survives failed persistence, abort and a change of target permissions',async()=>{
    const {c,job,jobs}=await preparedArchive(),target=c.targets[0];
    const receipt=await c.onTool(job,'edit','propose_changes',{operations:[{action:'patch',target:target.id,
        edits:[{oldText:'错字',newText:'改稿'}]}]});
    assert.equal(receipt.status,'repair_required');
    const before=structuredClone(c.currentBatch()),id=before.patchRepair.groups[0].pending[0].id;
    const corrections=[{id,oldText:target.content,newText:'改稿'}];
    const invalid=new AbortController();invalid.abort();
    await assert.rejects(c.onTool(job,'repair','repair_patches',{corrections},{signal:invalid.signal}),{name:'AbortError'});
    c.persist=async()=>{throw Error('存储不可用');};
    await assert.rejects(c.onTool(job,'repair','repair_patches',{corrections}),/存储不可用/);
    assert.deepEqual(c.currentBatch(),before);assert.deepEqual(jobs.get(job.id).batches[0],before);
    c.api.targets.captureScope=async()=>({...scope,worldNames:[]});
    await assert.rejects(c.captureFor(job,'repair'),/超出当前选材/);
});

test('repairs may arrive in several calls and later operations keep their original target order',async()=>{
    const {c,job}=await preparedArchive(),one=c.targets[0];
    const two={...one,id:'world:w:2',uid:2};
    c.captureTargets=[one,two];c.captureAllowed=new Set([one.id,two.id]);
    const op=(target,oldText,newText)=>({target,action:'patch',edits:[{oldText,newText}]});
    const initial=await c.onTool(job,'edit','propose_changes',{operations:[
        op(one.id,'旧错','第一步'),op(two.id,'缺字','独立条目'),op(one.id,'晚一步的错字','第二步'),
    ]});
    assert.equal(initial.status,'repair_required');
    const [a,b]=c.currentBatch().patchRepair.groups.map(g=>g.pending[0].id);
    const repair=(id,oldText,newText)=>c.onTool(job,'repair','repair_patches',{corrections:[{id,oldText,newText}]});
    const independent=await repair(b,two.content,'独立条目');
    assert.equal(independent.status,'repair_required');assert.deepEqual(independent.remaining,[a]);assert.equal(independent.items.length,1);
    const dependency=await repair(a,one.content,'第一步');assert.equal(dependency.status,'repair_required');
    const [later]=c.currentBatch().patchRepair.groups;
    assert.notEqual(later.pending[0].id,a);assert.equal(later.item.after.content,'第一步');
    await repair(later.pending[0].id,'第一步','第二步');
    assert.equal(c.currentBatch().patchRepair,undefined);
    assert.deepEqual(c.currentBatch().items.map(i=>[i.target.id,i.before.content,i.after.content]),
        [[two.id,two.content,'独立条目'],[one.id,one.content,'第二步']]);
});

test('automatic repair is bounded per pending item in archive and free mode while successful drafts stay intact',async t=>{
    for(const mode of ['archive','free'])await t.test(mode,async()=>{
        const env=setup(),{c,api,saved}=env;
        c.state.mode=mode;api.targets.prepareOperations=prepareWithHostTemplate;
        const job=await c.newJob();
        if(mode==='archive')await c.onTool(job,'plan','plan_archive',{batches:[plan.batches[0]]});
        c.captureFor=async()=>{c.captureTargets=c.targets;c.captureAllowed=new Set(c.targets.map(target=>target.id));return {};};
        const target=c.targets[0];let requests=0,pendingId,successful;
        const correction=good=>mode==='archive'
            ?{id:pendingId,oldText:good?target.content:'仍不存在',newText:'修正完成'}
            :{id:pendingId,operation:{action:'replace',content:'修正完成',metadata:{depth:good?5:'仍不合法'}}};
        c.api.runWorkbench=async(_,options)=>{
            requests++;assert.ok(options.tools.some(tool=>tool.name==='repair_patches'));
            const invalid=mode==='archive'
                ?{action:'patch',target:target.id,edits:[{oldText:'错误原句',newText:'拟改正文'}]}
                :{action:'replace',target:target.id,content:'拟改正文',metadata:{depth:'非法值'}};
            const first=await options.onTool('propose_changes',{operations:[createFormal('独立成功草案'),invalid]});
            assert.equal(first.status,'repair_required');pendingId=first.remaining[0];
            successful=structuredClone(c.currentBatch().items[0]);
            for(let attempt=1;attempt<=2;attempt++){
                const receipt=await options.onTool('repair_patches',{corrections:[correction(false)]});
                assert.equal(receipt.status,attempt===1?'repair_required':'blocked');
                assert.equal(receipt.attemptsRemaining[pendingId],2-attempt);
                assert.deepEqual(c.currentBatch().items,[successful]);
            }
            return {text:''};
        };
        await c.send('',{execute:true});
        assert.equal(requests,1);assert.equal(job.status,'interrupted');assert.equal(c.canReview(),false);
        assert.equal(c.currentBatch().patchRepair.blocked,true);assert.equal(c.currentBatch().patchRepair.attempts[pendingId],2);
        assert.equal(job.pendingReply,undefined);assert.equal(saved.length,0);
        await assert.rejects(c.onTool(job,'repair','repair_patches',{corrections:[correction(true)]}),/上限/);
        c.api.runWorkbench=async(_,options)=>{
            requests++;assert.deepEqual(options.tools.map(tool=>tool.name),['repair_patches']);
            const receipt=await options.onTool('repair_patches',{corrections:[correction(true)]});
            assert.equal(receipt.status,'pending_review');assert.equal(receipt.items.length,2);
            await options.onToolRoundComplete({round:1,calls:[{id:'fixed',name:'repair_patches'}],results:[{id:'fixed',name:'repair_patches',value:receipt}]});
            const text='已准备新增一项及修改一项，草案待审核。';
            await options.onReply({text,path:'output/mnemosyne-workbench.md',signal:options.signal,round:2});
            return {text};
        };
        await c.send('核对后继续修这一处',{retry:true});
        assert.equal(requests,2);assert.equal(c.job.status,'review');assert.equal(c.canReview(),true);
        assert.equal(c.currentBatch().patchRepair,undefined);assert.deepEqual(c.currentBatch().items[0],successful);
        assert.equal(c.currentBatch().items[1].after.content,'修正完成');assert.equal(saved.length,0);
    });
});
