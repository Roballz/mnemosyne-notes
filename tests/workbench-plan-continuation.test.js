import test from 'node:test';
import assert from 'node:assert/strict';
import { WorkbenchController } from '../lib/workbench/controller.js';
import { settingsWithDefaults } from '../lib/workbench/model.js';
import { prepareOperations } from '../lib/workbench/targets.js';

const copy=value=>structuredClone(value);
const deferred=()=>{let resolve;const promise=new Promise(yes=>{resolve=yes;});return {promise,resolve};};
const tick=()=>new Promise(resolve=>setTimeout(resolve,5));
const wait=async predicate=>{
    const deadline=Date.now()+1500;
    while(!predicate()&&Date.now()<deadline)await new Promise(resolve=>setTimeout(resolve,1));
    assert.ok(predicate(),'the expected continuation did not settle');
};
async function fixture(){
    const scope={chatKey:'synthetic-plan-continuation',worldNames:['w']};
    const targets=[1,2].map(uid=>({id:'world:w:'+uid,kind:'world',world:'w',uid,title:'合成条目 '+uid,
        content:'旧内容 '+uid,metadata:{comment:'合成条目 '+uid,constant:true}}));
    const h={scope,targets,jobs:new Map(),requests:[],planCalls:0,reads:0,histories:0,prepared:0,writes:[],captures:[],settings:{archivedFloor:0}};
    const storage={
        putJob:async job=>{await h.beforePut?.(job);h.jobs.set(job.id,copy(job));},getJob:async id=>copy(h.jobs.get(id)),
        getSettings:async()=>copy(h.settings),saveSettings:async(_,value)=>Object.assign(h.settings,copy(value)),
        saveBatch:async value=>{h.writes.push(copy(value));return {complete:true,outcomes:value.items.map(item=>({itemId:item.id,status:'applied'}))};},
    };
    const c=new WorkbenchController({storage,latestFloor:async()=>4,captureTaskContextSeed:async()=>null,getDefaultPreset:async()=>'',
        captureHistory:async()=>{h.histories++;return {available:true,text:'固定合成前情',coverage:{complete:true}};},
        captureWorkbenchContext:async options=>{h.captures.push(options);return {sourceId:options.sourceId,rawMessages:options.discussionOnly?[]:[{floor:0,role:'assistant',content:'固定合成正文'}]};},
        targets:{captureScope:async()=>copy(scope),listTargets:async()=>{h.reads++;return {targets:copy(targets),worlds:[{name:'w'}]};},
            prepareOperations:async(ops,options)=>{h.prepared++;return prepareOperations(ops,{...options,adapter:{worldEntryTemplate:{role:null,depth:4,order:100}}});}},
        runWorkbench:async(_,options)=>{h.requests.push(c.job.requestPhase);return h.respond(options);},
    });
    Object.assign(c,{scope:copy(scope),targets:copy(targets),worlds:[{name:'w'}],selected:new Set(targets.map(value=>value.id)),enabledWorlds:new Set(['w']),
        settings:settingsWithDefaults(),state:{mode:'archive',archivedFloor:0},lastFloor:4});
    c.verifySource=async()=>{if(c.job.sourceDirty)throw Error('合成来源变化');};h.c=c;
    h.params={nextAction:'start_first_batch',batches:targets.map((target,index)=>({title:'第 '+(index+1)+' 批',targets:[target.id]}))};
    h.register=async options=>{h.planCalls++;return options.onTool('plan_archive',copy(h.params));};
    h.receipt=async(options,text='计划已登记，接下来处理第一批。')=>{
        assert.equal((await options.onToolRoundComplete({round:1})).readyForReply,true);
        await options.onReply({text,path:'output/mnemosyne-workbench.md'});return {text};
    };
    h.respond=async options=>{
        if(options.tools.some(tool=>tool.name==='plan_archive')){await h.register(options);return h.receipt(options);}
        if(options.replyOnly){assert.equal(options.tools.length,0);return h.receipt(options);}
        const batch=c.currentBatch();
        await options.onTool('propose_changes',{operations:[{action:'replace',target:targets[batch.index].id,content:'第一批合成草案'}]});
        return h.receipt(options,'本批草案及改动说明已保存，等待人工审核。');
    };
    const job=await c.newJob();job.status='discussion';
    job.messages.push({role:'user',content:'请先规划。'},{role:'assistant',content:'建议按两个主题分为两批。'});
    await c.persist();return h;
}

test('an approved plan starts only the first draft once, with no host write or redundant material read',async()=>{
    const h=await fixture();await h.c.send('可以，开始吧');
    h.c.queueContinuation();h.c.queueContinuation();
    await wait(()=>h.requests.length===2&&!h.c.running&&!h.c.starting);
    assert.deepEqual(h.requests,['plan','edit']);assert.equal(h.planCalls,1);
    assert.equal(h.c.job.status,'review');assert.equal(h.c.canReview(),true);
    assert.equal(h.c.job.batches[1].status,'pending');assert.equal(h.c.job.batches[1].items.length,0);
    assert.equal(h.c.job.planContinuation.version,1);assert.equal(h.c.job.planContinuation.action,'start_first_batch');
    assert.equal(h.jobs.get(h.c.job.id).planContinuation.planRevision,h.c.job.planRevision);
    assert.equal(h.writes.length,0);assert.equal(h.settings.archivedFloor,0);
    assert.equal(h.reads,1);assert.equal(h.histories,1);assert.equal(h.prepared,1);
    assert.deepEqual(h.captures.map(value=>[value.firstFloor,value.lastFloor,value.discussionOnly===true]),[[0,4,true],[0,4,false]]);
    await h.c.saveReviewed(copy(h.c.currentBatch().items));await tick();
    assert.equal(h.c.job.status,'ready');assert.equal(h.requests.length,2);assert.equal(h.writes.length,1);
});

test('explicit pause and a legacy omitted choice leave the registered plan waiting for manual start',async t=>{
    for(const nextAction of ['wait_for_user',undefined])await t.test(String(nextAction),async()=>{
        const h=await fixture();delete h.params.nextAction;
        if(nextAction)Object.assign(h.params,{nextAction,pauseReason:'需确认第一批的归属。'});
        await h.c.send('可以');await tick();
        assert.deepEqual(h.requests,['plan']);assert.equal(h.c.job.status,'planned');assert.equal(h.prepared,0);
        if(nextAction)assert.equal(h.c.job.planContinuation.reason,'需确认第一批的归属。');
        await h.c.send('',{execute:true});assert.deepEqual(h.requests,['plan','edit']);assert.equal(h.c.canReview(),true);
    });
});

test('a contextual confirmation can register through negotiate and continue the first batch',async()=>{
    const h=await fixture();await h.c.send('这个方案我确认了，就按讨论的两批整理。');
    await wait(()=>h.requests.length===2&&!h.c.running&&!h.c.starting);
    assert.deepEqual(h.requests,['negotiate','edit']);assert.equal(h.c.canReview(),true);
    assert.equal(h.planCalls,1);assert.equal(h.writes.length,0);
});

test('invalid continuation choices and pause reasons cannot mutate a registered plan',async()=>{
    const h=await fixture();h.params.nextAction='wait_for_user';await h.c.send('可以');
    const before=JSON.stringify(h.c.job);
    for(const patch of [{nextAction:true},{nextAction:'auto'},{nextAction:7},{pauseReason:{}},{pauseReason:'问'.repeat(1001)}]){
        await assert.rejects(h.c.onTool(h.c.job,'batchChat','plan_archive',{...h.params,...patch}));
        assert.equal(JSON.stringify(h.c.job),before);
    }
    assert.equal(h.requests.length,1);assert.equal(h.prepared,0);
});

test('a saved plan receipt cannot start drafting while the native run is still finishing',async()=>{
    const h=await fixture(),ready=deferred(),finish=deferred(),respond=h.respond;
    h.respond=async options=>{
        const phase=h.c.job.requestPhase,result=await respond(options);
        if(phase==='plan'){ready.resolve();await finish.promise;return {...result,runId:'synthetic-native-plan'};}
        return result;
    };
    const sending=h.c.send('可以');await ready.promise;
    h.c.queueContinuation();await tick();assert.equal(h.c.running,true);assert.equal(h.requests.length,1);assert.equal(h.prepared,0);
    finish.resolve();await sending;await wait(()=>h.requests.length===2&&!h.c.running&&!h.c.starting);
    assert.equal(h.c.canReview(),true);assert.equal(h.writes.length,0);
});

test('failed plan receipts preserve the plan, and an explicit confirmation-only retry can continue it',async()=>{
    const h=await fixture(),respond=h.respond;
    h.respond=async options=>{
        await h.register(options);await options.onToolRoundComplete({round:1});throw Error('合成登记回执请求失败');
    };
    await h.c.send('可以');await tick();
    assert.deepEqual(h.requests,['plan']);assert.equal(h.c.job.pendingReply.phase,'plan');assert.equal(h.prepared,0);
    const revision=h.c.job.planRevision;h.respond=respond;
    await h.c.send('',{retry:true});await wait(()=>h.requests.length===3&&!h.c.running&&!h.c.starting);
    assert.deepEqual(h.requests,['plan','confirm','edit']);assert.equal(h.planCalls,1);
    assert.equal(h.c.job.planRevision,revision);assert.equal(h.c.canReview(),true);assert.equal(h.c.job.pendingReply,undefined);
    assert.equal(h.reads,1);assert.equal(h.histories,1);assert.equal(h.writes.length,0);
});

test('failed registration and failed final persistence never create an automatic request',async t=>{
    for(const stage of ['registration','final'])await t.test(stage,async()=>{
        const h=await fixture();let failed=false,returned=false;
        const respond=h.respond;h.respond=async options=>{const result=await respond(options);returned=true;return result;};
        h.beforePut=async job=>{
            if(!failed&&job.plan.length&&(stage==='registration'||returned)){
                failed=true;throw Error('合成持久化失败');
            }
        };
        if(stage==='final')await assert.rejects(h.c.send('可以'),/持久化失败/);else await h.c.send('可以');
        await tick();assert.equal(failed,true);assert.equal(h.requests.length,1);assert.equal(h.prepared,0);assert.equal(h.c.continuation==null,true);
        if(stage==='registration')assert.equal(h.c.job.plan.length,0);
    });
});

test('stop cancels first-batch continuation while finishing, during final persistence, and after queuing',async t=>{
    for(const stage of ['finish','persist','queued'])await t.test(stage,async()=>{
        const h=await fixture(),blocked=deferred(),release=deferred();let returned=false,held=false;
        const respond=h.respond;h.respond=async options=>{
            const result=await respond(options);
            if(stage==='finish'){blocked.resolve();await release.promise;}
            returned=true;return result;
        };
        h.beforePut=async()=>{if(stage==='persist'&&returned&&!held){held=true;blocked.resolve();await release.promise;}};
        const sending=h.c.send('可以');
        if(stage==='queued')await sending;else await blocked.promise;
        h.c.stop();release.resolve();await sending;await tick();
        assert.deepEqual(h.requests,['plan']);assert.equal(h.prepared,0);assert.equal(h.c.continuation==null,true);
    });
});

test('a late native failure after the saved receipt preserves manual recovery without automatic drafting',async()=>{
    const h=await fixture(),respond=h.respond;
    h.respond=async options=>{await respond(options);throw Error('合成原生结束回执失败');};
    await h.c.send('可以');await tick();
    assert.deepEqual(h.requests,['plan']);assert.equal(h.c.job.status,'planned');assert.equal(h.prepared,0);
    assert.equal(h.c.job.messages.some(message=>message.kind==='receipt'),true);
});

test('reopening the registered task does not replay its persisted automatic-start choice',async()=>{
    const h=await fixture();await h.c.send('可以');const id=h.c.job.id;
    await h.c.resume(id);h.c.queueContinuation();await tick();
    assert.deepEqual(h.requests,['plan']);assert.equal(h.c.job.status,'planned');assert.equal(h.prepared,0);
    assert.equal(h.c.job.planContinuation.action,'start_first_batch');
    await h.c.send('',{execute:true});assert.equal(h.c.canReview(),true);assert.equal(h.requests.length,2);
});

test('queued first-batch requests reject changed chat, source, context, task and plan revision',async t=>{
    for(const change of ['chat','source','context','task','revision'])await t.test(change,async()=>{
        const h=await fixture();await h.c.send('可以');
        if(change==='chat')h.c.scope={...h.c.scope,chatKey:'another-synthetic-chat'};
        if(change==='source')h.c.invalidateSource(1,'MESSAGE_EDITED');
        if(change==='context')h.c.contextEpoch=(h.c.contextEpoch||0)+1;
        if(change==='task')h.c.job=copy(h.c.job);
        if(change==='revision')h.c.job.planRevision++;
        await tick();assert.deepEqual(h.requests,['plan']);assert.equal(h.prepared,0);assert.equal(h.writes.length,0);
    });
});

test('plan discussion and later batch replanning do not inherit first-batch execution authorization',async()=>{
    const h=await fixture();h.params.nextAction='wait_for_user';await h.c.send('可以');
    h.params.nextAction='start_first_batch';await h.c.send('重新登记待处理分组');await tick();
    assert.deepEqual(h.requests,['plan','batchChat']);assert.equal(h.prepared,0);
    assert.equal(h.c.job.planContinuation.action,'wait_for_user');
    await h.c.send('',{execute:true});await h.c.saveReviewed(copy(h.c.currentBatch().items));
    const saved=copy(h.c.job.batches[0]);h.params.batches=[h.params.batches[1]];
    await h.c.send('重新登记后续分组');await tick();
    assert.equal(h.requests.at(-1),'batchChat');assert.equal(h.prepared,1);assert.deepEqual(h.c.job.batches[0],saved);
    assert.equal(h.c.job.planContinuation.action,'wait_for_user');
});
