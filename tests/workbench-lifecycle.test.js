import test from 'node:test';
import assert from 'node:assert/strict';
import { WorkbenchController } from '../lib/workbench/controller.js';
import { settingsWithDefaults } from '../lib/workbench/model.js';
import { prepareOperations, repairPatchGroups } from '../lib/workbench/targets.js';
import { WORKBENCH_OUTPUT_PATH } from '../lib/workbench/tt.js';

const copy=value=>structuredClone(value);
const deferred=()=>{
    let resolve;
    const promise=new Promise(done=>{resolve=done;});
    return {promise,resolve};
};
async function until(predicate,label){
    const deadline=Date.now()+2000;
    while(!predicate()&&Date.now()<deadline)await new Promise(resolve=>setTimeout(resolve,1));
    assert.ok(predicate(),label);
}
async function round(options,index,name,args){
    const id='round-'+index+'-'+name;
    const value=await options.onTool(name,args,{callId:id,round:index});
    const gate=await options.onToolRoundComplete({round:index,calls:[{id,name}],results:[{id,name,value}]});
    return {value,gate};
}
async function reply(options,text){
    await options.onReply({text,path:WORKBENCH_OUTPUT_PATH});
    return {text,finishReason:'stop'};
}

// Keep controller state transitions, material capture, proposal preparation and
// patch/draft repair real. Only model responses and the host/storage boundary
// are synthetic; no test writes to TT or sends a network request.
function setup(t){
    const scope={chatKey:'lifecycle-A',worldNames:['w'],characterAvatar:'a.png',personaAvatar:'u.png'};
    const scopeB={chatKey:'lifecycle-B',worldNames:['b'],characterAvatar:'b.png',personaAvatar:'u.png'};
    const targets=[
        {id:'world:w:1',kind:'world',world:'w',uid:1,title:'甲',content:'旧甲',metadata:{comment:'甲'}},
        {id:'world:w:2',kind:'world',world:'w',uid:2,title:'乙',content:'乙前段\n乙后段',metadata:{comment:'乙'}},
    ];
    const settings=new Map([[scope.chatKey,{mode:'archive',archivedFloor:0,selectedTargetIds:targets.map(target=>target.id)}],
        [scopeB.chatKey,{mode:'archive',archivedFloor:7,selectedTargetIds:['world:b:3']}]]);
    const h={scope,scopeB,targets,settings,jobs:new Map(),liveScope:scope,invocations:[],settingsWrites:[],hostWrites:[]};
    const storage={
        getSettings:async value=>copy(settings.get(typeof value==='string'?value:value.chatKey)||{}),
        saveSettings:async(value,patch)=>{
            const key=typeof value==='string'?value:value.chatKey;
            h.settingsWrites.push({key,patch:copy(patch)});settings.set(key,{...settings.get(key),...copy(patch)});
        },
        putJob:async job=>{await h.beforePut?.(job);h.jobs.set(job.id,copy(job));},
        getJob:async id=>copy(h.jobs.get(id)),
        listJobs:async value=>[...h.jobs.values()].filter(job=>job.scope.chatKey===value.chatKey).map(copy),
        getBatchOutcomes:async()=>[],pruneSnapshots:async()=>({deleted:0,hasMore:false}),
        saveBatch:async options=>{
            h.hostWrites.push(copy(options));await h.beforeSave?.(options);
            const outcomes=options.items.map(item=>({itemId:item.id,status:'applied',
                ...(item.action==='create'?{target:{id:'world:w:99',kind:'world',world:'w',uid:99}}:{})}));
            for(const outcome of outcomes)if(outcome.target){
                const item=options.items.find(value=>value.id===outcome.itemId);
                targets.push({...copy(outcome.target),title:item.title,...copy(item.after)});
            }
            return {complete:true,outcomes};
        },
    };
    const c=new WorkbenchController({storage,
        targets:{captureScope:async()=>copy(h.liveScope),listTargets:async requested=>({
            targets:copy(requested.chatKey===scope.chatKey?targets:[{id:'world:b:3',kind:'world',world:'b',uid:3,title:'B 材料',content:'B',metadata:{}}]),worlds:requested.worldNames.map(name=>({name})),
        }),prepareOperations:(operations,options)=>prepareOperations(operations,{...options,adapter:{worldEntryTemplate:{role:null,depth:4,order:100}}}),repairPatchGroups},
        latestFloor:async()=>10,listPresets:async()=>[],getDefaultPreset:async()=>'',
        captureTaskContextSeed:async()=>null,
        captureHistory:async()=>({available:false,text:'',warnings:[]}),
        captureWorkbenchContext:async options=>({rawMessages:options.discussionOnly?[]:[{floor:0,role:'assistant',name:'角色',content:'固定合成正文'}]}),
        runWorkbench:async(capture,options)=>{
            h.invocations.push({jobId:c.job.id,scopeKey:c.scope.chatKey,batchId:c.currentBatch()?.id,
                phase:c.job.requestPhase,tools:options.tools.map(tool=>tool.name),messages:copy(options.messages)});
            return h.respond(capture,options);
        },
    });
    Object.assign(c,{scope:copy(scope),state:copy(settings.get(scope.chatKey)),settings:settingsWithDefaults(),targets:copy(targets),
        worlds:[{name:'w'}],selected:new Set(targets.map(target=>target.id)),enabledWorlds:new Set(['w']),lastFloor:10});
    // Source verification itself is covered by context/storage integration
    // suites. This boundary keeps these races independent of an actual chat.
    c.verifySource=async job=>{if(job.sourceDirty)throw Error('来源已变化');};
    h.c=c;
    h.plan=async(count=1)=>{
        const job=await c.newJob();
        await c.onTool(job,'plan','plan_archive',{batches:Array.from({length:count},(_,index)=>({title:'批次 '+(index+1),targets:targets.map(target=>target.id)}))});
        return job;
    };
    h.ready=async({count=1,operations=[{action:'replace',target:targets[0].id,content:'已暂存甲'}]}={})=>{
        const job=await h.plan(count);
        h.respond=async(_,options)=>{
            await round(options,1,'propose_changes',{operations});
            return reply(options,'本批草案和完整改动说明已保存，等待人工审核。');
        };
        await c.send('',{execute:true});
        assert.equal(c.canReview(),true,job.error);
        return job;
    };
    t.after(()=>{c.stop();clearTimeout(c.continuationTimer);clearTimeout(c.activity.timer);});
    return h;
}

test('revision checkpoint blocks task switching until the original task starts its model work',async t=>{
    const h=setup(t),c=h.c,job=await h.ready(),entered=deferred(),release=deferred();
    t.after(()=>release.resolve());
    const other=copy(job);other.id='same-chat-task-B';h.jobs.set(other.id,other);
    let held=false;
    h.beforePut=async value=>{
        if(!held&&value.id===job.id&&value.requestPhase==='revise'){
            held=true;entered.resolve();await release.promise;
        }
    };
    h.respond=async(_,options)=>{
        const current=c.currentBatch();
        await round(options,1,'revise_drafts',{revision:current.draftRevision,
            changes:[{id:current.items[0].id,action:'replace',content:'按 A 的要求修订'}],complete:true});
        return reply(options,'已按 A 的要求完成本批修订，等待审核。');
    };
    const sending=c.send('只修订 A 的草案',{revise:true});
    await entered.promise;
    assert.equal(c.starting,true);assert.equal(c.running,false);assert.equal(c.canReview(),false);
    await assert.rejects(c.resume(other.id),/等待当前操作/);
    await assert.rejects(c.abandon(),/停止生成|等待保存/);
    await assert.rejects(c.newJob(),/等待当前操作/);
    assert.equal(c.job,job);assert.equal(h.invocations.length,1,'no model request before the revision checkpoint commits');
    release.resolve();await sending;
    assert.equal(h.invocations.length,2);assert.equal(h.invocations[1].jobId,job.id);
    assert.equal(h.invocations[1].phase,'revise');assert.match(h.invocations[1].messages.at(-1).content,/只修订 A 的草案/);
    assert.equal(c.currentBatch().items[0].after.content,'按 A 的要求修订');
    assert.equal(c.canReview(),true,job.error);assert.deepEqual(h.jobs.get(other.id),other);
    assert.equal(h.hostWrites.length,0);
});

test('retrying unfinished business repairs only the failed patch and can read, revise and explicitly complete in the same run',async t=>{
    const h=setup(t),c=h.c,initial=await h.plan();
    h.respond=async(_,options)=>{
        await round(options,1,'propose_changes',{complete:false,operations:[
            {action:'replace',target:h.targets[0].id,content:'成功项保持不变'},
            {action:'patch',target:h.targets[1].id,edits:[{oldText:'未命中的原文',newText:'修好乙'}]},
        ]});
        throw Error('合成中断：草案已暂存但业务尚未完成');
    };
    await c.send('',{execute:true});
    assert.equal(initial.status,'interrupted');assert.equal(c.currentBatch().businessComplete,false);
    const stable=copy(c.currentBatch().items[0]),failedId=c.currentBatch().patchRepair.groups[0].pending[0].id;
    await c.resume(initial.id);
    const job=c.job,observed=[];assert.notEqual(job,initial,'reload uses the durable checkpoint');
    h.respond=async(_,options)=>{
        observed.push(await round(options,1,'repair_patches',{corrections:[{id:failedId,oldText:'乙后段',newText:'修好乙'}]}));
        const repaired=c.currentBatch().items.find(item=>item.target.id===h.targets[1].id);
        observed.push(await round(options,2,'read_drafts',{ids:[repaired.id]}));
        observed.push(await round(options,3,'revise_drafts',{revision:c.currentBatch().draftRevision,
            changes:[{id:repaired.id,action:'patch',edits:[{oldText:'修好乙',newText:'修好乙并补充'}]}],complete:false}));
        observed.push(await round(options,4,'propose_changes',{operations:[],complete:true}));
        observed.push({canReviewBeforeReply:c.canReview()});
        return reply(options,'甲的成功草案保持不变；乙已修补并补充。所有业务完成，等待审核。');
    };
    await c.send('',{retry:true});
    assert.equal(h.invocations.length,2);assert.equal(h.invocations[1].phase,'edit');
    for(const name of ['repair_patches','read_drafts','revise_drafts','propose_changes'])assert.ok(h.invocations[1].tools.includes(name),name);
    assert.match(h.invocations[1].messages.at(-1).content,/尚未声明业务齐全/);
    assert.ok(h.invocations[1].messages.at(-1).content.includes(failedId));
    assert.equal(observed.length,5,job.error);
    assert.deepEqual(observed.slice(0,4).map(value=>value.gate.readyForReply),[false,false,false,true]);
    assert.equal(observed[0].value.status,'working');assert.equal(observed[1].value.items[0].after.content,'乙前段\n修好乙');
    assert.equal(observed[4].canReviewBeforeReply,false);
    assert.deepEqual(c.currentBatch().items.find(item=>item.id===stable.id),stable);
    assert.equal(c.currentBatch().items.find(item=>item.target.id===h.targets[1].id).after.content,'乙前段\n修好乙并补充');
    assert.equal(c.currentBatch().patchRepair,undefined);assert.equal(c.currentBatch().businessComplete,true);
    assert.equal(c.canReview(),true,job.error);assert.equal(h.hostWrites.length,0);
    assert.equal(h.jobs.get(job.id).batches[0].reply.revision,c.currentBatch().draftRevision);
});

test('opening another chat during save cannot move the receipt, selection or continuation away from the saving task',async t=>{
    const h=setup(t),c=h.c,job=await h.ready({count:2,operations:[{action:'create',target:{kind:'world',world:'w'},content:'新建归档',metadata:{comment:'新增条目'}}]});
    const other={id:'other-chat-task-B',scope:copy(h.scopeB),mode:'archive',status:'planned',selectedTargetIds:['world:b:3'],
        batches:[{id:'B-batch',status:'pending',items:[]}],plan:[{title:'B 计划'}],messages:[]};
    h.jobs.set(other.id,copy(other));
    const otherSettings=copy(h.settings.get(h.scopeB.chatKey)),entered=deferred(),release=deferred();
    t.after(()=>release.resolve());
    h.beforeSave=async()=>{entered.resolve();await release.promise;};
    h.respond=async(_,options)=>{
        await round(options,1,'propose_changes',{operations:[{action:'replace',target:h.targets[0].id,content:'A 的第二批草案'}]});
        return reply(options,'A 的第二批草案已经准备好，等待审核。');
    };
    const batch=c.currentBatch(),saving=c.saveReviewed(copy(batch.items),{jobId:job.id,batchId:batch.id,draftRevision:batch.draftRevision,continue:true});
    await entered.promise;h.liveScope=h.scopeB;
    await assert.rejects(c.open(),/另一聊天.*处理|等待.*保存/);
    assert.equal(c.job,job);assert.equal(c.scope.chatKey,h.scope.chatKey);assert.equal(c.saving,true);
    assert.deepEqual(h.settings.get(h.scopeB.chatKey),otherSettings);
    // Return to A before its saved continuation starts. The rejected B open
    // must not have replaced the controller's A identity in the meantime.
    h.liveScope=h.scope;release.resolve();
    const result=await saving;
    assert.equal(result.complete,true);assert.equal(batch.status,'saved');
    assert.deepEqual(job.continueRequested,{fromBatchId:batch.id,toBatchId:'batch-2'});
    assert.equal(c.continuation.job,job);assert.equal(c.continuation.batchId,'batch-2');
    assert.ok(c.selected.has('world:w:99'));assert.ok(c.targets.some(target=>target.id==='world:w:99'));
    assert.ok(h.settings.get(h.scope.chatKey).selectedTargetIds.includes('world:w:99'));
    await until(()=>h.invocations.length===2&&!c.running&&!c.starting,'A continues after the saved receipt');
    assert.equal(h.invocations[1].jobId,job.id);assert.equal(h.invocations[1].scopeKey,h.scope.chatKey);assert.equal(h.invocations[1].batchId,'batch-2');
    assert.equal(h.hostWrites.length,1);assert.equal(h.hostWrites[0].jobId,job.id);assert.equal(h.hostWrites[0].scope.chatKey,h.scope.chatKey);
    assert.equal(h.jobs.get(job.id).batches[0].items[0].target.id,'world:w:99');
    assert.equal(c.canReview(),true,job.error);assert.equal(c.currentBatch().id,'batch-2');
    assert.deepEqual(h.jobs.get(other.id),other);assert.deepEqual(h.settings.get(h.scopeB.chatKey),otherSettings);
    assert.ok(h.settingsWrites.every(write=>write.key!==h.scopeB.chatKey));
});
