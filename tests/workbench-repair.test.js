import test from 'node:test';
import assert from 'node:assert/strict';
import { prepareOperations, repairPatchGroups, PreparationValidationError } from '../lib/workbench/targets.js';

const scope={chatKey:'repair-tests',worldNames:['synthetic'],characterAvatar:'char.png',personaAvatar:'user.png'};
const target=(uid,content)=>({kind:'world',world:'synthetic',uid,id:`world:synthetic:${uid}`,title:`合成条目 ${uid}`,content,metadata:{comment:`条目 ${uid}`,position:0}});
const fixtures=()=>{
 const targets=[target(1,'甲段。乙段。尾段。'),target(2,'独立原文')];
 let reads=0,writes=0;
 const adapter={worldEntryTemplate:{content:'',position:0,depth:4},readWorld:async()=>{reads++;throw Error('unexpected host read');},saveWorld:async()=>{writes++;throw Error('unexpected host write');}};
 return {targets,scope,allowedIds:new Set(targets.map(t=>t.id)),adapter,get reads(){return reads;},get writes(){return writes;}};
};

test('operation validation retains independent drafts and preserves same-target dependency order',async()=>{
 const options=fixtures(),[one,two]=options.targets,deferred=new Map();
 const items=await prepareOperations([
  {action:'patch',target:one.id,edits:[{oldText:'甲段',newText:'已完成甲段'}],reason:'纠正时间'},
  {action:'replace',target:one.id,content:'待修正文',metadata:{depth:'错误深度'},reason:'纠正时间\n调整条目属性'},
  {action:'patch',target:one.id,edits:[{oldText:'待修正文',newText:'后续定稿'}],reason:'补齐结论'},
  {action:'replace',target:two.id,content:'独立成功'},
 ],{...options,deferred});
 assert.deepEqual(items.map(i=>[i.target.id,i.after.content]),[[two.id,'独立成功']]);
 const group=deferred.get(one.id),original=structuredClone(group),id=group.pending[0].id;
 assert.equal(group.kind,'operation');assert.equal(group.item.after.content,'已完成甲段。乙段。尾段。');
 assert.equal(group.item.reason,'纠正时间\n调整条目属性');
 assert.equal(group.item.before.content,one.content);assert.equal(group.remaining.length,1);
 assert.equal(group.pending[0].code,'invalid_field_value');assert.equal('target' in group.pending[0].operation,false);
 const rejected=await repairPatchGroups([group],[{id,operation:{action:'replace',content:'待修正文',metadata:{depth:-1}}}],options);
 assert.deepEqual(rejected.failedIds,[id]);assert.equal(rejected.failed,true);assert.equal(rejected.items.length,0);
 const still=rejected.deferred.get(one.id);
 assert.deepEqual(still.pending[0].operation,group.pending[0].operation);
 assert.equal(still.pending[0].lastAttempt.operation.metadata.depth,-1);assert.equal(still.pending[0].id,id);
 assert.deepEqual(group,original);
 const repaired=await repairPatchGroups([still],[{id,operation:{action:'replace',content:'待修正文',metadata:{depth:7}}}],options);
 assert.equal(repaired.failed,false);assert.deepEqual(repaired.failedIds,[]);assert.equal(repaired.deferred.size,0);
 assert.equal(repaired.items.length,1);assert.equal(repaired.items[0].before.content,one.content);
 assert.equal(repaired.items[0].after.content,'后续定稿');assert.equal(repaired.items[0].after.metadata.depth,7);
 assert.equal(repaired.items[0].reason,'纠正时间\n调整条目属性\n补齐结论');
 assert.equal(options.reads,0);assert.equal(options.writes,0);
});

test('empty patch text and malformed replacements preserve successful sibling ranges',async()=>{
 const options=fixtures(),one=options.targets[0],deferred=new Map();
 const items=await prepareOperations([{action:'patch',target:one.id,edits:[
  {oldText:'甲段',newText:'已保留甲段'},
  {oldText:'',newText:'乙改稿'},
  {oldText:'尾段',newText:12},
 ]}],{...options,deferred});
 assert.equal(items.length,0);
 const group=deferred.get(one.id),[a,b]=group.pending.map(p=>p.id);
 assert.equal(group.ranges.length,1);assert.deepEqual(group.pending.map(p=>p.code),['empty_old_text','invalid_text']);
 const first=await repairPatchGroups([group],[{id:a,oldText:'乙段',newText:'乙改稿'},{id:b,oldText:'尾段',newText:null}],options);
 assert.deepEqual(first.failedIds,[b]);assert.equal(first.deferred.get(one.id).ranges.length,2);
 const remaining=first.deferred.get(one.id);
 assert.deepEqual(remaining.pending.map(p=>p.id),[b]);assert.equal(remaining.pending[0].newText,12);
 assert.equal(remaining.pending[0].lastAttempt.newText,null);
 await assert.rejects(repairPatchGroups([remaining],[{id:a,oldText:'乙段',newText:'重复修改'}],options),/编号未知/);
 const complete=await repairPatchGroups([remaining],[{id:b,oldText:'尾段',newText:'尾定稿'}],options);
 assert.equal(complete.items[0].after.content,'已保留甲段。乙改稿。尾定稿。');assert.equal(complete.failed,false);
 assert.equal(group.ranges.length,1);assert.equal(options.writes,0);
});

test('unattempted errors do not consume repair attempts and newly exposed dependencies get fresh IDs',async()=>{
 const options=fixtures(),[one,two]=options.targets,deferred=new Map();
 await prepareOperations([
  {action:'patch',target:one.id,edits:[]},
  {action:'replace',target:one.id,metadata:{role:9}},
  {action:'patch',target:two.id,edits:[{oldText:'不存在',newText:'独立定稿'}]},
 ],{...options,deferred});
 const original=deferred.get(one.id),id=original.pending[0].id,other=deferred.get(two.id);
 const fixed=await repairPatchGroups([...deferred.values()],[{id,operation:{action:'patch',edits:[{oldText:'甲段',newText:'先修甲段'}]}}],options);
 const next=fixed.deferred.get(one.id),nextId=next.pending[0].id;
 assert.equal(next.kind,'operation');assert.notEqual(nextId,id);assert.equal(next.item.after.content,'先修甲段。乙段。尾段。');
 assert.deepEqual(fixed.failedIds,[nextId]);assert.deepEqual(fixed.deferred.get(two.id),other);
 const complete=await repairPatchGroups([...fixed.deferred.values()],[{id:nextId,operation:{action:'replace',metadata:{role:1}}}],options);
 assert.equal(complete.failed,false);assert.deepEqual(complete.failedIds,[]);
 assert.equal(complete.items[0].after.content,'先修甲段。乙段。尾段。');assert.equal(complete.items[0].after.metadata.role,1);
 assert.equal(complete.deferred.size,1);assert.equal(complete.deferred.get(two.id),other);
});

test('a corrected operation can expose patch errors without losing its captured identity or later work',async()=>{
 const options=fixtures(),one=options.targets[0],deferred=new Map();
 await prepareOperations([
  {action:'patch',target:one.id,edits:[]},
  {action:'patch',target:one.id,edits:[{oldText:'乙改稿',newText:'乙定稿'}]},
 ],{...options,deferred});
 const group=deferred.get(one.id),id=group.pending[0].id;
 const response=await repairPatchGroups([group],[{id,operation:{action:'patch',edits:[{oldText:'甲段',newText:'甲定稿'},{oldText:'错误原句',newText:'乙改稿'}]}}],options);
 const pending=response.deferred.get(one.id),patchId=pending.pending[0].id;
 assert.notEqual(patchId,id);assert.equal(pending.ranges.length,1);assert.equal(pending.remaining.length,1);
 assert.deepEqual(response.failedIds,[patchId]);assert.deepEqual(pending.item.target,group.item.target);
 const final=await repairPatchGroups([pending],[{id:patchId,oldText:'乙段',newText:'乙改稿'}],options);
 assert.equal(final.items[0].before.content,one.content);assert.equal(final.items[0].after.content,'甲定稿。乙定稿。尾段。');
});

test('schema repair of a new entry keeps its temporary identity and remains a create',async()=>{
 const options=fixtures(),deferred=new Map();
 await prepareOperations([{action:'create',target:{kind:'world',world:'synthetic'},content:'新建正文',metadata:{depth:'wrong'}}],{...options,deferred});
 const [group]=deferred.values(),id=group.pending[0].id;
 assert.equal(group.item.before,null);assert.equal(options.allowedIds.has(group.item.target.id),false);
 const fixed=await repairPatchGroups([group],[{id,operation:{action:'create',content:'新建正文',metadata:{depth:5}}}],options);
 assert.equal(fixed.items.length,1);assert.equal(fixed.items[0].action,'create');assert.equal(fixed.items[0].before,null);
 assert.deepEqual(fixed.items[0].target,group.item.target);assert.equal(fixed.items[0].after.metadata.depth,5);
 assert.equal(fixed.items[0].after.metadata.excludeRecursion,true);assert.equal(options.writes,0);
});

test('scope changes, retargeting, host failures and cancellation remain hard errors',async()=>{
 const options=fixtures(),one=options.targets[0],deferred=new Map();
 await prepareOperations([{action:'replace',target:one.id,content:12}],{...options,deferred});
 const group=deferred.get(one.id),id=group.pending[0].id,original=structuredClone(group);
 const hard=pattern=>error=>!(error instanceof PreparationValidationError)&&pattern.test(error.message);
 await assert.rejects(repairPatchGroups([group],[{id,operation:{action:'replace',content:'越权',target:options.targets[1].id}}],options),hard(/目标或身份/));
 await assert.rejects(repairPatchGroups([group],[{id,operation:{action:'replace',content:'改稿'}}],{...options,allowedIds:new Set()}),hard(/未选中/));
 await assert.rejects(prepareOperations([{action:'replace',target:{kind:'char',avatar:'other.png',field:'description'},content:'越权'}],{...options,deferred:new Map()}),hard(/身份/));
 await assert.rejects(prepareOperations([{action:'replace',target:{kind:'world',world:'synthetic',uid:'wrong'},content:'越权'}],{...options,deferred:new Map()}),hard(/UID/));
 await assert.rejects(prepareOperations([{action:'replace',target:one.id,content:'正文'}],{...options,targets:[],deferred:new Map()}),hard(/unexpected host read/));
 const abort=new AbortController();abort.abort();
 await assert.rejects(repairPatchGroups([group],[{id,operation:{action:'replace',content:'改稿'}}],{...options,signal:abort.signal}),{name:'AbortError'});
 await assert.rejects(prepareOperations([{action:'replace',target:one.id,content:'正文'}],{...options,signal:abort.signal,deferred:new Map()}),{name:'AbortError'});
 assert.deepEqual(group,original);assert.equal(options.writes,0);
});
