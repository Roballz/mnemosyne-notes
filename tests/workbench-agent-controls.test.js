import test from 'node:test';
import assert from 'node:assert/strict';
import { WorkbenchController } from '../lib/workbench/controller.js';
import { settingsWithDefaults } from '../lib/workbench/model.js';
import { prepareOperations } from '../lib/workbench/targets.js';

const copy=value=>structuredClone(value);
const deferred=()=>{let resolve;const promise=new Promise(yes=>{resolve=yes;});return {promise,resolve};};
const wait=async predicate=>{const deadline=Date.now()+1500;while(!predicate()&&Date.now()<deadline)await new Promise(resolve=>setTimeout(resolve,1));assert.ok(predicate());};
function fixture(){
    const scope={chatKey:'synthetic-controls',worldNames:['w']};
    const targets=[1,2].map(uid=>({id:'world:w:'+uid,kind:'world',world:'w',uid,title:'合成条目 '+uid,
        content:'旧内容 '+uid,metadata:{comment:'合成条目 '+uid,constant:true},raw:{content:'旧内容 '+uid,unknown:'仅本地保留'}}));
    const h={scope,targets,jobs:new Map(),activity:new Map(),puts:0,activityPuts:0,reads:0,histories:0,requests:0,prepared:0,writes:[],outcomes:[],settings:{archivedFloor:0},captures:[]};
    const storage={
        putJob:async job=>{await h.beforePut?.(job);h.puts++;h.jobs.set(job.id,copy(job));},getJob:async id=>copy(h.jobs.get(id)),
        getWorkActivity:async id=>copy(h.activity.get(id)),putWorkActivity:async(id,value)=>{h.activityPuts++;h.activity.set(id,copy(value));},
        getSettings:async()=>copy(h.settings),saveSettings:async(_,value)=>Object.assign(h.settings,copy(value)),
        getBatchOutcomes:async()=>copy(h.outcomes),
        saveBatch:async value=>{h.writes.push(copy(value));return h.saveResult||{complete:true,outcomes:value.items.map(item=>({itemId:item.id,status:'applied'}))};},
    };
    const c=new WorkbenchController({storage,latestFloor:async()=>4,captureTaskContextSeed:async()=>null,getDefaultPreset:async()=>'',
        captureHistory:async()=>{h.histories++;return {available:true,text:'固定合成前情',coverage:{complete:true}};},
        captureWorkbenchContext:async options=>{h.captures.push(options);return {sourceId:'own',rawMessages:options.discussionOnly?[]:[{floor:0,role:'assistant',content:'固定合成正文'}]};},
        targets:{captureScope:async()=>copy(scope),listTargets:async()=>{h.reads++;return {targets:copy(targets),worlds:[{name:'w'}]};},
            prepareOperations:async(ops,options)=>{h.prepared++;return prepareOperations(ops,{...options,adapter:{worldEntryTemplate:{role:null,depth:4,order:100}}});}},
        runWorkbench:async(_,options)=>{h.requests++;return h.respond(options);},
    });
    Object.assign(c,{scope:copy(scope),targets:copy(targets),worlds:[{name:'w'}],selected:new Set(targets.map(value=>value.id)),enabledWorlds:new Set(['w']),
        settings:settingsWithDefaults(),state:{mode:'archive',archivedFloor:0},lastFloor:4});
    c.verifySource=async()=>{if(c.job.sourceDirty)throw Error('合成来源变化');};h.c=c;
    h.plan=async(count=1)=>{await c.newJob();await c.onTool(c.job,'plan','plan_archive',{batches:Array.from({length:count},(_,i)=>({title:'第 '+(i+1)+' 批',targets:[targets[0].id]}))});return c.job;};
    h.propose=(options,args={})=>options.onTool('propose_changes',{operations:[{action:'replace',target:targets[0].id,content:'暂存版本甲'}],...args},{callId:'proposal',round:1});
    h.confirm=async(options,text='已暂存本批改动，待人工审核。')=>{const gate=await options.onToolRoundComplete({round:1});assert.equal(gate.readyForReply,true);await options.onReply({text,path:'output/mnemosyne-workbench.md'});return {text};};
    h.ready=async(count=1)=>{const job=await h.plan(count);h.respond=async options=>{await h.propose(options);return h.confirm(options);};await c.send('',{execute:true});assert.equal(c.canReview(),true);return job;};
    return h;
}

test('complete:false supports multi-round versioned draft inspection and atomic local repair',async()=>{
    const h=fixture(),job=await h.plan();let original;
    h.respond=async options=>{
        assert.ok(options.tools.some(tool=>tool.name==='revise_drafts'));
        const first=await h.propose(options,{complete:false});assert.equal(first.status,'working');
        assert.equal((await options.onToolRoundComplete({round:1})).readyForReply,false);
        const summary=await options.onTool('read_drafts',{}),id=summary.items[0].id;
        assert.equal(summary.items[0].before,undefined);assert.equal(summary.items[0].after,undefined);
        const draft=await options.onTool('read_drafts',{ids:[id]});
        assert.deepEqual(Object.keys(draft.items[0].before).sort(),['content','metadata']);
        original=h.c.currentBatch().items[0];
        const invalid=await options.onTool('revise_drafts',{revision:draft.draftRevision,changes:[{id,action:'patch',edits:[{oldText:'未命中',newText:'修正'}]}]});
        assert.equal(invalid.status,'revision_invalid');assert.equal(h.c.currentBatch().items[0],original);
        assert.equal((await options.onToolRoundComplete({round:2})).readyForReply,false);
        const repaired=await options.onTool('revise_drafts',{revision:draft.draftRevision,changes:[{id,action:'patch',edits:[{oldText:'版本甲',newText:'版本乙'}]}]});
        assert.equal(repaired.status,'pending_review');assert.equal(h.c.currentBatch().items[0].id,id);
        assert.equal(h.c.currentBatch().items[0].before,original.before);
        return h.confirm(options,'暂存版本乙，尚未写入。');
    };
    await h.c.send('',{execute:true});
    assert.equal(job.status,'review');assert.equal(h.c.currentBatch().items[0].after.content,'暂存版本乙');
    assert.equal(h.c.currentBatch().revisionError,undefined);assert.equal(h.prepared,1);assert.equal(h.reads,1);assert.equal(h.writes.length,0);
    assert.equal(h.c.progressState().stats.draftRevisions,1);
});

test('explicit user revision invalidates old review, keeps the original baseline, and requires a new receipt',async()=>{
    const h=fixture(),job=await h.ready(),oldBatch=h.c.currentBatch(),items=copy(oldBatch.items);
    const expected={jobId:job.id,batchId:oldBatch.id,draftRevision:oldBatch.draftRevision},oldReply=oldBatch.reply.messageId;
    h.respond=async options=>{
        assert.equal(job.requestPhase,'revise');assert.equal(h.c.canReview(),false);
        await assert.rejects(h.c.saveReviewed(items,expected),/完整改动说明/);
        const summary=await options.onTool('read_drafts',{}),id=summary.items[0].id;
        assert.ok(summary.draftRevision>expected.draftRevision);
        await options.onTool('revise_drafts',{revision:summary.draftRevision,changes:[{id,action:'replace',content:'按要求修订后的版本'}]});
        return h.confirm(options,'已按要求修订，仍待人工审核。');
    };
    await h.c.send('修改本批措辞',{revise:true});
    const current=h.c.currentBatch();
    assert.equal(h.c.canReview(),true);assert.equal(h.c.canRevise(),true);
    assert.deepEqual(current.items[0].before,items[0].before);assert.equal(current.items[0].id,items[0].id);
    assert.equal(current.items[0].after.content,'按要求修订后的版本');assert.notEqual(current.reply.messageId,oldReply);
    assert.ok(job.messages.some(message=>message.id===oldReply));
    await assert.rejects(h.c.saveReviewed(items,expected),/过期/);assert.equal(h.writes.length,0);
});

test('a durable save intent discovered at revision start prevents any model call or draft mutation',async()=>{
    const h=fixture();await h.ready();const original=copy(h.c.currentBatch()),requests=h.requests;
    h.outcomes=[{itemId:original.items[0].id,status:'prepared',snapshotId:'synthetic-intent'}];
    await assert.rejects(h.c.send('重写',{revise:true}),/保存意图/);
    assert.deepEqual(h.c.currentBatch(),original);assert.equal(h.requests,requests);assert.equal(h.c.starting,false);assert.equal(h.c.canReview(),true);
});

test('version conflicts and repeated invalid revisions cannot seal stale or uncorrected drafts',async()=>{
    const h=fixture();await h.ready();let id;
    h.respond=async options=>{
        const summary=await options.onTool('read_drafts',{});id=summary.items[0].id;
        const conflict=await options.onTool('revise_drafts',{revision:summary.draftRevision-1,changes:[{id,action:'replace',content:'过期'}]});
        assert.equal(conflict.status,'revision_conflict');assert.equal(conflict.currentRevision,summary.draftRevision);
        assert.equal((await options.onToolRoundComplete({})).readyForReply,false);
        const invalid={revision:summary.draftRevision,changes:[{id,action:'patch',edits:[{oldText:'不存在',newText:'失败'}]}]};
        assert.equal((await options.onTool('revise_drafts',invalid)).status,'revision_invalid');
        assert.equal((await options.onTool('revise_drafts',invalid)).status,'blocked');
        assert.equal((await options.onToolRoundComplete({})).status,'blocked');
        throw Error('合成运行按 blocked 停止');
    };
    await h.c.send('继续核对',{revise:true});
    assert.equal(h.c.job.status,'interrupted');assert.equal(h.c.canReview(),false);assert.equal(h.c.currentBatch().items[0].after.content,'暂存版本甲');
    h.respond=async options=>{
        const summary=await options.onTool('read_drafts',{});
        await options.onTool('revise_drafts',{revision:summary.draftRevision,changes:[{id,action:'replace',content:'修正成功'}]});
        return h.confirm(options);
    };
    await h.c.send('',{retry:true});assert.equal(h.c.canReview(),true);assert.equal(h.c.currentBatch().items[0].after.content,'修正成功');
});

test('discarding the last draft still requires a new zero-change receipt and explicit human confirmation',async()=>{
    const h=fixture(),job=await h.ready();
    h.respond=async options=>{
        const summary=await options.onTool('read_drafts',{});
        await options.onTool('revise_drafts',{revision:summary.draftRevision,changes:summary.items.map(item=>({id:item.id,action:'discard'}))});
        assert.equal(h.c.canReview(),false);assert.equal(h.c.currentBatch().explicitNoChanges,true);assert.equal(h.settings.archivedFloor,0);
        return h.confirm(options,'本批所有草案均已撤销，0 项改动，等待确认本批。');
    };
    await h.c.send('撤销本批全部草案',{revise:true});
    assert.equal(h.c.canReview(),true);assert.equal(job.status,'review');assert.equal(h.writes.length,0);
    await h.c.saveReviewed([],{draftRevision:h.c.currentBatch().draftRevision});
    assert.equal(h.writes[0].items.length,0);assert.equal(job.status,'done');assert.equal(h.settings.archivedFloor,4);
});

test('save and continue waits for native finish, then starts the next fixed-range batch exactly once',async()=>{
    const h=fixture(),job=await h.plan(2),finish=deferred(),reviewable=deferred();
    h.respond=async options=>{
        await h.propose(options);const response=await h.confirm(options);
        if(h.requests===1){reviewable.resolve();await finish.promise;}
        return response;
    };
    const first=h.c.send('',{execute:true});await reviewable.promise;
    assert.equal(h.c.running,true);assert.equal(h.c.canReview(),true);
    const receipt=await h.c.saveReviewed(copy(h.c.currentBatch().items),{continue:true});
    assert.equal(receipt.continuePending,true);assert.equal(h.requests,1);assert.equal(job.status,'ready');assert.equal(h.settings.archivedFloor,0);
    finish.resolve();await first;await wait(()=>h.requests===2&&!h.c.running);
    assert.equal(h.c.currentBatch().id,'batch-2');assert.equal(h.c.canReview(),true);assert.equal(h.writes.length,1);
    assert.deepEqual(h.captures.map(c=>[c.firstFloor,c.lastFloor]),[[0,4],[0,4]]);assert.equal(job.continueRequested,undefined);
});

test('partial saves and failed completion checkpoints never automatically start another batch',async t=>{
    for(const failure of ['partial','checkpoint'])await t.test(failure,async()=>{
        const h=fixture();await h.ready(2);const requests=h.requests;
        if(failure==='partial')h.saveResult={complete:false,outcomes:[{itemId:h.c.currentBatch().items[0].id,status:'unknown'}]};
        else h.beforePut=async job=>{if(job.continueRequested)throw Error('合成完成记录落库失败');};
        if(failure==='partial')assert.equal((await h.c.saveReviewed(copy(h.c.currentBatch().items),{continue:true})).complete,false);
        else await assert.rejects(h.c.saveReviewed(copy(h.c.currentBatch().items),{continue:true}),/落库失败/);
        await new Promise(resolve=>setTimeout(resolve,5));assert.equal(h.requests,requests);assert.equal(h.c.continuation==null,true);
    });
});

test('normal save pauses and stop cancels a pending continue request',async()=>{
    const h=fixture();await h.ready(2);await h.c.saveReviewed(copy(h.c.currentBatch().items));
    await new Promise(resolve=>setTimeout(resolve,5));assert.equal(h.requests,1);assert.equal(h.c.job.status,'ready');
    const k=fixture();await k.ready(2);k.c.running=true;
    await k.c.saveReviewed(copy(k.c.currentBatch().items),{continue:true});k.c.stop();k.c.running=false;k.c.queueContinuation();
    await new Promise(resolve=>setTimeout(resolve,5));assert.equal(k.requests,1);assert.equal(k.c.job.continueRequested,undefined);
});

test('large execution uses a material directory and cannot replace unread or partly read text',async()=>{
    const h=fixture();h.targets[0].content='甲'.repeat(24000);h.targets[1].content='乙'.repeat(24000);h.c.state.mode='free';
    h.respond=async options=>{
        const capture=h.captures.at(-1);assert.deepEqual(capture.selectedTargets,[]);
        assert.match(options.messages.at(-1).content,/workbench_material_catalog/);
        const id=h.targets[0].id,request={ids:[id],fields:['content'],offset:0,length:12000};
        const first=await options.onTool('read_settings',request),repeat=await options.onTool('read_settings',request);
        assert.equal(first[0].content.length,12000);assert.equal(repeat[0].unchanged,true);assert.equal(repeat[0].content,undefined);
        const missing=await h.propose(options);assert.equal(missing.status,'read_required');assert.deepEqual(missing.ids,[id]);assert.equal(h.prepared,0);
        assert.equal((await options.onToolRoundComplete({})).readyForReply,false);
        await options.onTool('read_settings',{...request,offset:12000});await h.propose(options);return h.confirm(options);
    };
    await h.c.send('修订甲');
    assert.equal(h.c.job.status,'review');assert.equal(h.reads,1);assert.equal(h.histories,1);assert.equal(h.prepared,1);
    const stats=h.c.progressState().stats;
    assert.equal(stats.materialReads,3);assert.equal(stats.materialCacheHits,1);assert.equal(stats.materialReturnedChars,24000);assert.equal(stats.materialOmittedChars,48000);
});

test('stream and progress events never persist the whole job or reread material, and final stats remain available',async()=>{
    const h=fixture();await h.plan();
    h.respond=async options=>{
        const before={puts:h.puts,reads:h.reads,histories:h.histories};
        for(let i=0;i<2000;i++){
            options.onText('a','合成流式正文');options.onReasoning('b','合成推理');options.onStatus('生成中');
            options.onActivity({type:i%2?'tool_completed':'tool_started',callId:'synthetic-'+Math.floor(i/2),toolName:'read_settings',round:1,at:Date.now(),
                args:'绝不持久化的参数正文',result:'绝不持久化的工具正文'});
        }
        assert.deepEqual({puts:h.puts,reads:h.reads,histories:h.histories},before);
        await h.propose(options);const reply=await h.confirm(options);
        return {...reply,stats:{modelRequests:2,modelRounds:2,retries:0,toolCalls:1,inputTokens:80,outputTokens:20,totalTokens:100,cacheReadTokens:null,usagePartial:false,usageSource:'provider'}};
    };
    await h.c.send('',{execute:true});await h.c.activity.chain;
    const state=h.c.progressState(),durable=h.activity.get(h.c.job.id);
    assert.equal(state.stats.totalTokens,100);assert.equal(state.totals.modelRequests,2);assert.equal(state.entries.length,60);
    assert.ok(h.activityPuts<=2);assert.ok(JSON.stringify(durable).length<45000);
    assert.doesNotMatch(JSON.stringify(durable),/绝不持久化|合成流式正文|合成推理|旧内容|暂存版本甲/);
});
