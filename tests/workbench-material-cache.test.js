import test from 'node:test';
import assert from 'node:assert/strict';
import { MaterialCache, promptMaterials, readMaterials } from '../lib/workbench/material-cache.js';

const world=(id,content,metadata={})=>({id:'world:w:'+id,kind:'world',world:'w',uid:id,title:'合成条目 '+id,content,
    metadata:{comment:'合成条目 '+id,order:100,...metadata},raw:{private:'宿主原始字段不得作为材料'},original:{private:'原始导入字段不得作为材料'}});
const reading=targets=>({targets,allowed:new Set(targets.map(target=>target.id)),reads:new Map()});
function catalogRows(catalog){return JSON.parse(catalog.split('\n')[1]);}

test('material versions reuse unchanged projections and change with content, metadata or identity while excluding raw host copies',async t=>{
    const digest=crypto.subtle.digest.bind(crypto.subtle);let digests=0;
    t.mock.method(crypto.subtle,'digest',(...args)=>{digests++;return digest(...args);});
    const cache=new MaterialCache(),first=world(1,'合成正文',{key:['甲'],depth:4}),second=world(2,'另一条正文');
    const initial=await cache.capture('chat-a',[first,second]);
    assert.equal(digests,2);assert.match(initial[0].version,/^[0-9a-f]{64}$/);
    assert.doesNotMatch(JSON.stringify(initial),/宿主原始字段|原始导入字段/);
    const reordered={...first,metadata:{depth:4,key:['甲'],order:100,comment:'合成条目 1'}};
    const stable=await cache.capture('chat-a',[reordered,second]);
    assert.equal(digests,2,'equivalent metadata key order must not force a new digest');assert.equal(stable[0].version,initial[0].version);
    first.metadata.key.push('乙');
    assert.deepEqual(initial[0].metadata.key,['甲'],'host mutations cannot rewrite an already captured projection');
    const metadataChanged=await cache.capture('chat-a',[first,second]);
    assert.notEqual(metadataChanged[0].version,initial[0].version);assert.equal(digests,3);
    const contentChanged=await cache.capture('chat-a',[{...first,content:'更新正文'},second]);
    assert.notEqual(contentChanged[0].version,metadataChanged[0].version);assert.equal(digests,4);
    const renamed=await cache.capture('chat-a',[{...first,content:'更新正文',title:'更新标题'},second]);
    assert.notEqual(renamed[0].version,contentChanged[0].version);assert.equal(digests,5);
    await cache.capture('chat-a',[second]);assert.equal(cache.rows.size,1,'unselected targets must leave the reusable cache');
    await cache.capture('chat-b',[second]);assert.equal(digests,6,'a new chat starts a fresh checked material capture');
    assert.equal(cache.scopeKey,'chat-b');assert.equal(cache.rows.size,1);
});

test('catalog versions alone cannot suppress unread text, metadata or a different range',async()=>{
    const [target]=await new MaterialCache().capture('read-scopes',[world(1,'甲乙丙丁戊己',{key:['合成']})]);
    const state=reading([target]),versions={[target.id]:target.version};
    const first=readMaterials({ids:[target.id],fields:['content'],offset:0,length:2,versions},state);
    assert.equal(first.values[0].content,'甲乙');assert.equal(first.values[0].unchanged,undefined);assert.equal(first.returnedChars,2);
    const repeated=readMaterials({ids:[target.id],fields:['content'],offset:0,length:2},state);
    assert.equal(repeated.values[0].unchanged,true);assert.equal(repeated.values[0].content,undefined);assert.equal(repeated.hits,1);assert.equal(repeated.returnedChars,0);
    const next=readMaterials({ids:[target.id],fields:['content'],offset:2,length:2,versions},state);
    assert.equal(next.values[0].content,'丙丁');assert.equal(next.hits,0);
    const metadata=readMaterials({ids:[target.id],fields:['metadata'],offset:0,length:2,versions},state);
    assert.deepEqual(metadata.values[0].metadata,target.metadata);assert.equal(metadata.values[0].content,undefined);assert.equal(metadata.hits,0);
    metadata.values[0].metadata.key.push('不能修改缓存');assert.deepEqual(target.metadata.key,['合成']);
    const whole=readMaterials({ids:[target.id],versions},state);
    assert.equal(whole.values[0].content,target.content);assert.equal(whole.values[0].truncated,false);assert.equal(whole.hits,0);
    const oldVersion=readMaterials({ids:[target.id],versions:{[target.id]:'different-version'}},state);
    assert.equal(oldVersion.values[0].content,target.content);assert.equal(oldVersion.hits,0);
});

test('large reads are bounded and report the exact next range without claiming a partial read is complete',async()=>{
    const [target]=await new MaterialCache().capture('long-read',[world(1,'😀合成'.repeat(30000))]),state=reading([target]);
    const first=readMaterials({ids:[target.id],versions:{[target.id]:target.version}},state).values[0];
    assert.equal(first.content.length,100000);assert.equal(first.totalChars,120000);assert.equal(first.offset,0);
    assert.equal(first.truncated,true);assert.equal(first.nextOffset,100000);
    const tail=readMaterials({ids:[target.id],offset:first.nextOffset,versions:{[target.id]:first.version}},state).values[0];
    assert.equal(tail.unchanged,undefined);assert.equal(tail.content.length,20000);assert.equal(tail.truncated,false);assert.equal(tail.nextOffset,null);
    assert.equal(first.content+tail.content,target.content);
    const excerpt=readMaterials({ids:[target.id],offset:4,length:8,fields:['content']},state).values[0];
    assert.equal(excerpt.content,target.content.slice(4,12));assert.equal(excerpt.nextOffset,12);
});

test('a 60-target read shares a 200000-character reply budget and deferred targets never become unseen cache hits',()=>{
    const body='甲'.repeat(100000),targets=Array.from({length:60},(_,index)=>({...world(index,body),version:'synthetic-'+index})),state=reading(targets);
    const ids=targets.map(target=>target.id),versions=Object.fromEntries(targets.map(target=>[target.id,target.version]));
    const denied={...state,allowed:new Set(ids.slice(0,-1)),reads:new Map()};
    assert.throws(()=>readMaterials({ids,versions},denied),/未选中/);assert.equal(denied.reads.size,0,'even a target beyond the reply budget must pass permission checks');
    const result=readMaterials({ids,versions},state);
    assert.equal(result.returnedChars,200000);assert.equal(result.values.reduce((sum,value)=>sum+(value.content?.length||0),0),200000);
    assert.equal(result.values.filter(value=>value.deferred).length,58);assert.equal(state.reads.size,2);
    for(const value of result.values.slice(2)){
        assert.equal(value.content,undefined);assert.equal(value.unchanged,undefined);assert.equal(value.truncated,true);assert.equal(value.nextOffset,0);
        assert.ok(value.reason);assert.ok(value.metadata,'requested metadata remains available without spending the body budget');
    }
    const last=readMaterials({ids:[ids.at(-1)],versions},state);
    assert.equal(last.hits,0);assert.equal(last.values[0].unchanged,undefined);assert.equal(last.values[0].content,body);
    const metadata=readMaterials({ids,fields:['metadata'],versions},state);
    assert.equal(metadata.returnedChars,0);assert.ok(metadata.values.every(value=>value.metadata&&!value.deferred&&value.content===undefined));
});

test('a cached budget-shortened range keeps its real endpoint and unseen tails are still returned',()=>{
    const targets=[world(1,'😀'.repeat(75000)),world(2,'乙'.repeat(75000)),world(3,'丙'.repeat(100000)),world(4,'丁'.repeat(40000))]
        .map((target,index)=>({...target,version:'partial-'+index})),state=reading(targets);
    const versions=Object.fromEntries(targets.map(target=>[target.id,target.version]));
    const result=readMaterials({ids:targets.map(target=>target.id),versions},state);
    assert.equal(result.returnedChars,200000);
    assert.deepEqual(result.values.map(value=>value.content?.length),[100000,75000,25000,undefined]);
    assert.equal(result.values[2].nextOffset,25000);assert.equal(result.values[3].deferred,true);
    const repeated=readMaterials({ids:[targets[2].id],versions},state);
    assert.equal(repeated.hits,1);assert.equal(repeated.values[0].unchanged,true);assert.equal(repeated.values[0].content,undefined);
    assert.equal(repeated.values[0].truncated,true);assert.equal(repeated.values[0].nextOffset,25000,'a cache hit must not pretend the original 100000-character request was fully delivered');
    const tail=readMaterials({ids:[targets[2].id],offset:repeated.values[0].nextOffset,versions},state);
    assert.equal(tail.hits,0);assert.equal(tail.values[0].content.length,75000);assert.equal(tail.values[0].truncated,false);assert.equal(tail.values[0].nextOffset,null);
    assert.equal(result.values[2].content+tail.values[0].content,targets[2].content);
    const cachedThenDeferred=readMaterials({ids:[targets[2].id,targets[3].id],versions},state);
    assert.equal(cachedThenDeferred.values[0].unchanged,true);assert.equal(cachedThenDeferred.values[0].nextOffset,25000);
    assert.equal(cachedThenDeferred.values[1].deferred,undefined);assert.equal(cachedThenDeferred.values[1].content,targets[3].content);
});

test('a rejected multi-target read cannot mark its earlier targets as already delivered to the model',async()=>{
    const targets=await new MaterialCache().capture('atomic-read',[world(1,'必须真正返回的正文'),world(2,'未授权正文')]);
    for(const denied of [targets[1].id,'world:w:missing']){
        const state={targets,allowed:new Set([targets[0].id]),reads:new Map()};
        assert.throws(()=>readMaterials({ids:[targets[0].id,denied]},state),/未选中/);
        const retry=readMaterials({ids:[targets[0].id],versions:{[targets[0].id]:targets[0].version}},state);
        assert.equal(retry.values[0].unchanged,undefined,'the failed response never delivered the preceding allowed body');
        assert.equal(retry.values[0].content,targets[0].content);assert.equal(retry.hits,0);
    }
});

test('invalid read requests reject before populating the read ledger and stale versions re-read changed values',async()=>{
    const cache=new MaterialCache(),[target]=await cache.capture('read-validation',[world(1,'原始正文')]),state=reading([target]);
    for(const args of [
        {ids:[]},{ids:[target.id,target.id]},{ids:Array.from({length:61},(_,i)=>'world:w:'+i)},
        {ids:[target.id],fields:[]},{ids:[target.id],fields:['raw']},{ids:[target.id],offset:-1},
        {ids:[target.id],offset:0.5},{ids:[target.id],length:0},{ids:[target.id],length:100001},
    ])assert.throws(()=>readMaterials(args,state));
    assert.equal(state.reads.size,0);
    readMaterials({ids:[target.id]},state);
    const [updated]=await cache.capture('read-validation',[world(1,'原始正文',{order:5})]);
    const result=readMaterials({ids:[target.id],versions:{[target.id]:target.version}},{...state,targets:[updated]});
    assert.equal(result.hits,0);assert.equal(result.values[0].metadata.order,5);assert.equal(result.values[0].content,'原始正文');
    const abort=new AbortController();abort.abort();
    await assert.rejects(()=>cache.capture('read-validation',[target],{signal:abort.signal}),{name:'AbortError'});
});

test('small tasks and initial discussion retain evidence while large edit prompts use a deterministic authorized catalog',async()=>{
    const cache=new MaterialCache(),small=await cache.capture('small',[world(1,'甲'.repeat(20000)),world(2,'乙'.repeat(20000))]);
    const fast=promptMaterials(small,{mode:'free',phase:'edit'});
    assert.deepEqual(fast.inline,small);assert.equal(fast.catalog,'');assert.equal(fast.omittedChars,0);
    const selected=await cache.capture('large',[
        world(3,'无关当前批但允许按需读取'.repeat(2000)),world(1,'P-001 合成人物\n'+'甲'.repeat(18000)),world(2,'乙'.repeat(18000)),
        {id:'char:c:description',kind:'char',avatar:'c',field:'description',title:'角色描述',content:'角色正文',metadata:{}},
        {id:'user:u:description',kind:'user',avatar:'u',field:'description',title:'用户描述',content:'用户正文',metadata:{}},
    ]);
    const discussion=promptMaterials(selected,{mode:'archive',phase:'discuss'});
    assert.deepEqual(discussion.inline,selected);assert.equal(discussion.catalog,'');
    const free=promptMaterials(selected,{mode:'free',phase:'edit'}),rows=catalogRows(free.catalog);
    assert.deepEqual(free.inline.map(target=>target.kind),['char','user']);
    assert.deepEqual(rows.map(row=>row.id),selected.map(target=>target.id).sort((a,b)=>a.localeCompare(b)));
    assert.equal(free.omittedChars,selected.filter(target=>target.kind==='world').reduce((sum,target)=>sum+target.content.length,0));
    assert.ok(rows.every(row=>row.version&&row.content===undefined&&row.raw===undefined&&row.metadata===undefined));
    assert.doesNotMatch(free.catalog,/无关当前批但允许按需读取|角色正文|用户正文|宿主原始字段/);
    assert.match(free.catalog,/不代表已经读过内容/);
    assert.equal(promptMaterials([...selected].reverse(),{mode:'free',phase:'edit'}).catalog,free.catalog);
    const archive=promptMaterials(selected,{mode:'archive',phase:'edit',batch:{targets:['P-001','world:w:2']}});
    assert.deepEqual(archive.inline.filter(target=>target.kind==='world').map(target=>target.id),['world:w:1','world:w:2']);
    assert.equal(catalogRows(archive.catalog).find(row=>row.id==='world:w:3').inline,false);
});
