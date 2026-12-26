import test from 'node:test';
import assert from 'node:assert/strict';
import 'fake-indexeddb/auto';
import { parseHTML } from 'linkedom/worker';
import { WorkbenchController } from '../lib/workbench/controller.js';
import { WorkbenchView } from '../lib/workbench/view.js';
import { reviewBatch } from '../lib/workbench/review.js';
import * as targets from '../lib/workbench/targets.js';
import * as storage from '../lib/workbench/store.js';
import { planWorldMerge, resolveWorldMerge } from '../lib/workbench/world-merge.js';
import { settingsWithDefaults } from '../lib/workbench/model.js';

const copy=structuredClone;
function fixture(){
    const scope={chatKey:crypto.randomUUID(),worldNames:['合成:书'],enabledWorlds:['合成:书']};
    const entries=Object.fromEntries([0,1,2].map(uid=>[uid,{uid,content:'原文'+uid,comment:'条目'+uid,
        key:['词'],position:0,role:0,order:100,custom:{untouched:1}}]));
    const book={entries,originalData:{entries:Object.values(entries).map(({uid,content})=>({uid,content,extensions:{other:true}}))}};
    const f={scope,book,reads:0,writes:0,checks:0,jobId:crypto.randomUUID()};
    f.adapter={
        readWorld:async()=>{f.reads++;return copy(f.book);},
        readWorldPersisted:async()=>{f.checks++;return copy(f.book);},
        saveWorld:async(name,data)=>{f.writes++;f.book=copy(data);},
    };
    f.propose=async(n=1,action='replace')=>{
        const selected=(await targets.listTargets(scope,{adapter:f.adapter})).targets.slice(0,n);
        const items=await targets.prepareOperations(selected.map(t=>({action,target:t.id,content:'定稿'+t.uid,metadata:{key:['审核词']}})),
            {scope,targets:selected,allowedIds:new Set(selected.map(t=>t.id))});
        f.reads=0;
        return f.options={items,scope,adapter:f.adapter,jobId:f.jobId,batchId:f.jobId+':b'};
    };
    f.controller=async()=>{
        const c=new WorkbenchController({storage:{...storage,saveBatch:opts=>storage.saveBatch({...opts,adapter:f.adapter})},
            targets:{...targets,captureScope:async()=>scope,readTarget:(ref,bound)=>targets.readTarget(ref,bound,{adapter:f.adapter})}});
        Object.assign(c,{job:await storage.getJob(f.jobId),scope,settings:settingsWithDefaults(),state:{mode:'archive'},targets:[],worlds:[],selected:new Set()});
        c.restrictJobMaterials(c.job);
        return c;
    };
    return f;
}
test('same book preserves unrelated edits, TT defaults and host-only changes with one grouped write',async()=>{
    const f=fixture(),opts=await f.propose(2),original=copy(opts.items);
    const {entries}=f.book;
    entries[2].content='手动修改未选条目';
    Object.assign(entries[0],{role:null,triggers:[],order:42,custom:{untouched:2}});
    Object.assign(entries[1],{delayUntilRecursion:false,characterFilter:{tags:[]},key:['审核词']});
    const result=await storage.saveBatch(opts);
    assert.equal(result.applied,2);assert.deepEqual([f.reads,f.writes,f.checks],[2,1,1]);
    assert.deepEqual(opts.items,original);
    assert.equal(f.book.entries[2].content,'手动修改未选条目');
    assert.deepEqual(f.book.entries[0],{...entries[0],content:'定稿0',key:['审核词']});
    assert.deepEqual(f.book.entries[1].characterFilter,{tags:[]});
    const snap=await storage.getSnapshot(result.outcomes[0].snapshotId);
    assert.equal(snap.before.metadata.order,42);assert.equal(snap.after.metadata.role,null);
    assert.deepEqual(snap.after.metadata.triggers,[]);assert.equal(snap.after.raw.custom.untouched,2);
    assert.deepEqual(snap.after.original.extensions,{other:true});
    await storage.saveBatch(opts);assert.equal(f.writes,1);
});
test('only truly conflicting fields are listed; lamp and role pairs cannot produce a hybrid',async()=>{
    const f=fixture(),opts=await f.propose(),item=opts.items[0];
    Object.assign(item.after.metadata,{constant:true,position:4,role:1});
    Object.assign(f.book.entries[0],{key:['外部'],comment:'新标题',vectorized:true,position:4,role:2,content:'外部正文'});
    const result=await storage.saveBatch(opts);
    assert.match(result.outcomes[0].error,/正文.*主关键词.*灯号.*插入位置与角色/);
    assert.doesNotMatch(result.outcomes[0].error,/条目名称/);assert.equal(f.writes,0);
    const current=await targets.readTarget(item.target,f.scope,{adapter:f.adapter});
    const plan=planWorldMerge(item,current);
    assert.throws(()=>resolveWorldMerge(plan,new Map()),/正文/);
    const merged=resolveWorldMerge(plan,new Map([['content','host'],['key','draft'],['constant','host'],['position','draft']]));
    assert.equal(merged.after.content,'外部正文');assert.equal(merged.after.metadata.comment,'新标题');
    assert.deepEqual(merged.after.metadata.key,['审核词']);assert.equal(merged.after.metadata.role,1);
    assert.equal(merged.after.metadata.constant,undefined);assert.equal(merged.after.metadata.vectorized,true);
    assert.equal(item.after.content,'定稿0');assert.equal(item.before.content,'原文0');
});
test('deletion accepts only default backfill, blocks real changes and missing targets',async()=>{
    for(const type of ['default','changed','missing']){
        const f=fixture(),opts=await f.propose(1,'delete');
        Object.assign(f.book.entries[0],{role:null,triggers:[],depth:4});
        if(type==='changed')f.book.entries[0].order=22;
        if(type==='missing')delete f.book.entries[0];
        const result=await storage.saveBatch(opts);
        assert.equal(result.outcomes[0].status,type==='default'?'applied':'conflict');
        assert.equal(f.writes,type==='default'?1:0);
        if(type==='changed')assert.match(result.outcomes[0].error,/顺序/);
    }
});
test('auto-merged journal survives lost acknowledgement without relaxing exact draft checks',async()=>{
    const f=fixture(),opts=await f.propose();
    f.book.entries[0].order=43;
    const save=f.adapter.saveWorld,read=f.adapter.readWorldPersisted;
    f.adapter.saveWorld=async(...args)=>{await save(...args);throw Error('lost');};
    f.adapter.readWorldPersisted=async()=>{throw Error('offline');};
    assert.equal((await storage.saveBatch(opts)).outcomes[0].status,'unknown');
    f.adapter.readWorldPersisted=read;
    const invalid=copy(opts.items);invalid[0].after.metadata.order=123;
    assert.equal((await storage.saveBatch({...opts,items:invalid})).outcomes[0].status,'conflict');
    assert.equal((await storage.saveBatch(opts)).outcomes[0].recovered,true);
    assert.equal(f.writes,1);assert.equal(f.book.entries[0].order,43);
});
test('a change during the journal write is blocked and can be reviewed on the next attempt',async()=>{
    const f=fixture(),opts=await f.propose(),read=f.adapter.readWorld;
    f.adapter.readWorld=async()=>{if(f.reads===1)f.book.entries[0].content='保存前外部编辑';return read();};
    const first=await storage.saveBatch(opts);
    assert.equal(first.outcomes[0].unwritten,true);assert.equal(first.outcomes[0].snapshotId,undefined);
    assert.equal(f.writes,0);assert.equal(f.book.entries[0].content,'保存前外部编辑');
    assert.equal((await storage.getBatchOutcomes(opts)).length,0);
    const item=opts.items[0],current=await targets.readTarget(item.target,f.scope,{adapter:f.adapter});
    Object.assign(item,resolveWorldMerge(planWorldMerge(item,current),new Map([['content','draft']])));
    assert.equal((await storage.saveBatch(opts)).complete,true);assert.equal(f.writes,1);
});

async function oldTask({lost=false,large=false}={}){
    const f=fixture();
    if(large)f.book.entries[0].content='前'.repeat(20000)+'旧文'+'后'.repeat(20000);
    const {items}=await f.propose(2);
    items[0].after.content=large?items[0].before.content.replace('旧文','人工审核定稿'):'人工审核定稿';
    const saved=await storage.saveBatch({...f.options,items:items.slice(1)});
    Object.assign(f.book.entries[0],{role:null,triggers:[],order:54});
    const conflict={itemId:items[0].id,target:items[0].target,status:'conflict',error:'目标在生成或审核期间已有其他修改，请重新读取后审核'};
    const outcomes=lost?saved.outcomes:[...saved.outcomes,conflict];
    const batch={id:'b',status:'partial',items,outcomes,index:0,reviewIndex:1,draftRevision:2};
    await storage.putJob({id:f.jobId,mode:'archive',status:'review',scope:f.scope,enabledWorlds:f.scope.worldNames,
        selectedTargetIds:items.map(i=>i.target.id),batches:[batch,{id:'next',index:1,status:'pending',items:[]}],messages:[],plan:[]});
    f.reads=f.writes=0;
    return f;
}
async function openReview(f){
    const {document,Event,HTMLElement,HTMLSelectElement}=parseHTML('<html><body><div class="mn-notebook"></div></body></html>');
    globalThis.document=document;globalThis.Worker=undefined;
    HTMLElement.prototype.showModal=function(){this.open=true;};
    HTMLElement.prototype.close=function(){this.open=false;this.dispatchEvent(new Event('close'));};
    const descriptor=Object.getOwnPropertyDescriptor(HTMLSelectElement.prototype,'value');
    Object.defineProperty(HTMLSelectElement.prototype,'value',{...descriptor,set(v){for(const option of this.options){if(option.value===v)option.setAttribute('selected','');else option.removeAttribute('selected');}}});
    const c=await f.controller();await c.prepareReview();
    const view=new WorkbenchView(document.querySelector('.mn-notebook'),{controller:c});
    const dialog=reviewBatch(view);
    const button=label=>[...dialog.querySelectorAll('button')].find(el=>el.textContent===label);
    async function click(label){const el=button(label);assert.ok(el,label);await el.onclick();await Promise.resolve();}
    await Promise.resolve();
    return {c,dialog,button,click,editor:()=>dialog.querySelector('.mn-wb-editor')};
}
test('v0.2.25 mixed batch keeps first-pass errors and 40k sliced edits through merge, restart and save',async()=>{
    const f=await oldTask({large:true});
    const {c,dialog,click,editor}=await openReview(f);
    assert.equal(c.currentBatch().outcomes.length,2);
    assert.match(dialog.textContent,/生成或审核期间已有其他修改/);
    assert.equal(f.reads,0);assert.ok(editor().value.length<500);
    assert.match(editor().value,/人工审核定稿/);
    editor().value=editor().value.replace('人工审核定稿','又手改了一次');editor().oninput();
    const old=copy(c.currentBatch().items);
    await click('重新读取并合并');
    assert.equal(f.reads,1);assert.equal(f.writes,0);assert.match(dialog.textContent,/已更新审核稿/);
    const batch=c.currentBatch(),expected=old[0].after.content.replace('人工审核定稿','又手改了一次');
    assert.equal(batch.items[0].after.content===expected,true);assert.equal(batch.items[0].after.metadata.order,54);
    assert.equal(batch.items[0].before.metadata.role,null);assert.deepEqual(batch.items[1],old[1]);
    assert.deepEqual(batch.outcomes.map(o=>o.status),['applied']);
    await assert.rejects(()=>c.saveDraft(old,0,{reviewVersion:0}),/过期/);
    dialog.close();await c.persistChain;
    const reopened=await f.controller();await reopened.prepareReview();
    assert.equal(reopened.currentBatch().items[0].after.content===expected,true);
    f.book.entries[1].content='已保存项后来又改过';f.book.entries[2].content='材料外手改';
    const result=await reopened.saveReviewed(copy(reopened.currentBatch().items));
    assert.equal(result.complete,true);assert.equal(f.writes,1);
    assert.equal(f.book.entries[0].content===expected,true);assert.equal(f.book.entries[1].content,'已保存项后来又改过');
    assert.equal(f.book.entries[2].content,'材料外手改');assert.equal(reopened.currentBatch().id,'next');
});
test('old missing outcome still offers merge; cancel preserves all edits and one field can be resolved at a time',async()=>{
    const f=await oldTask({lost:true});
    Object.assign(f.book.entries[0],{content:'当前世界书内容',key:['手动词']});
    const {c,dialog,button,click,editor}=await openReview(f);
    await click('重新读取并合并');assert.equal(editor().readOnly,true);
    assert.match(dialog.textContent,/当前世界书内容/);assert.match(dialog.textContent,/手动词/);
    assert.equal(button('全部保存'),undefined);
    await click('取消合并');assert.equal(editor().value,'人工审核定稿');assert.equal(f.writes,0);
    editor().value='保留最新手改';editor().oninput();
    await click('重新读取并合并');await click('确认合并到草案');
    assert.match(dialog.textContent,/请先确认/);assert.equal(c.currentBatch().items[0].before.content,'原文0');
    const choices=[...dialog.querySelectorAll('.mn-field select')].filter(el=>!el.disabled);
    assert.equal(choices.length,2);
    choices[0].value='draft';choices[1].value='host';assert.deepEqual(choices.map(el=>el.value),['draft','host']);
    await click('确认合并到草案');assert.match(dialog.textContent,/已更新审核稿/);
    assert.equal(editor().value,'保留最新手改');assert.equal(editor().readOnly,false);
    const saved=(await storage.getJob(f.jobId)).batches[0].items[0];
    assert.equal(saved.before.content,'当前世界书内容');assert.equal(saved.after.content,'保留最新手改');
    assert.deepEqual(saved.after.metadata.key,['手动词']);assert.equal(f.writes,0);
    f.book.entries[0].content='合并后再次改动';
    await click('继续下一个');await click('全部保存');
    assert.equal(c.currentBatch().status,'partial');assert.equal(f.writes,0);
    assert.match(c.currentBatch().outcomes.find(o=>o.status==='conflict').error,/正文/);
    assert.equal(f.book.entries[0].content,'合并后再次改动');
});
test('legacy task can retry directly without a reread or a second model call',async()=>{
    const f=await oldTask(),c=await f.controller();await c.prepareReview();
    const result=await c.saveReviewed(copy(c.currentBatch().items));
    assert.equal(result.complete,true);assert.equal(f.writes,1);assert.equal(f.reads,2);
    assert.equal(f.book.entries[0].content,'人工审核定稿');
    assert.equal(f.book.entries[0].order,54);assert.equal(f.book.entries[0].role,null);
    assert.deepEqual(f.book.entries[0].key,['审核词']);
});
test('late read, switched chat, pending intent and deleted target never authorize a merge',async()=>{
    const f=await oldTask(),c=await f.controller(),batch=c.currentBatch(),id=batch.items[0].id;
    const run=()=>c.readReviewTarget(0,id,{jobId:f.jobId,batchId:'b',reviewVersion:0});
    c.api.targets.captureScope=async()=>({...f.scope,chatKey:'different'});
    await assert.rejects(run,/聊天/);
    c.api.targets.captureScope=async()=>f.scope;
    const receipt=batch.outcomes.find(o=>o.itemId===id);
    receipt.snapshotId='existing';await assert.rejects(run,/保存记录/);
    delete receipt.snapshotId;
    assert.equal(f.reads,0);
    delete f.book.entries[0];await assert.rejects(run,/不存在/);
    c.api.targets.readTarget=async()=>{batch.reviewVersion=1;return {content:'迟到结果'};};
    await assert.rejects(run,/过期/);
    assert.equal(batch.items[0].after.content,'人工审核定稿');assert.equal(f.writes,0);
});
test('post-save TT defaults verify, unlike a changed active role or a mismatched UID',async()=>{
    for(const change of ['defaults','role','uid']){
        const f=fixture();
        if(change==='role')f.book.entries[0].position=4;
        const opts=await f.propose(),save=f.adapter.saveWorld;
        f.adapter.saveWorld=async(name,data)=>{
            await save(name,data);
            Object.assign(f.book.entries[0],{triggers:[],role:null});
        };
        if(change==='uid')f.book.entries[0].uid=42;
        const result=await storage.saveBatch(opts);
        assert.equal(result.outcomes[0].status,({defaults:'applied',role:'unknown',uid:'conflict'})[change]);
        assert.equal(f.writes,change==='uid'?0:1);
    }
});
test('an explicit hand-set default is not erased by an external change to the same field',async()=>{
    const f=fixture(),opts=await f.propose();
    opts.items[0].after.metadata.depth=4;
    f.book.entries[0].depth=9;
    const result=await storage.saveBatch(opts);
    assert.equal(f.writes,0);assert.match(result.outcomes[0].error,/深度/);
});
test('merging a legacy task rolls back in memory if the new checkpoint cannot be persisted',async()=>{
    const f=await oldTask(),c=await f.controller(),batch=c.currentBatch(),old=copy(batch);
    const items=copy(batch.items);
    items[0].before=await c.readReviewTarget(0,items[0].id,{jobId:f.jobId,batchId:'b'});
    c.api.storage.putJob=async()=>{throw Error('quota');};
    await assert.rejects(c.saveDraft(items,0,{reviewVersion:0},items[0].id),/quota/);
    assert.deepEqual(batch.items,old.items);assert.deepEqual(batch.outcomes,old.outcomes);
    assert.equal(batch.reviewVersion,old.reviewVersion);
    assert.deepEqual((await storage.getJob(f.jobId)).batches[0].items,old.items);assert.equal(f.writes,0);
});
