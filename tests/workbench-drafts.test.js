import test from 'node:test';
import assert from 'node:assert/strict';
import { reviseDraftItems } from '../lib/workbench/drafts.js';

const clone=value=>structuredClone(value);
const scope={chatKey:'synthetic-drafts',worldNames:['w'],enabledWorlds:['w'],characterAvatar:'c',personaAvatar:'u'};
function item(id,options={}){
    const target={kind:'world',world:'w',uid:id,id:'world:w:'+id};
    const before={content:'宿主原始甲\n宿主原始乙',metadata:{comment:'合成条目 '+id,order:100,excludeRecursion:false},raw:{content:'宿主原始甲\n宿主原始乙',custom:'保留未知字段'}};
    return {id:'draft-'+id,target,title:'合成条目 '+id,action:'replace',before,after:{...clone(before),content:'当前草案甲\n当前草案乙'},reason:'原改动理由',accepted:true,...options};
}
const options=items=>({scope,allowedIds:new Set(items.filter(item=>item.before!==null).map(item=>item.target.id))});

test('draft revisions patch the current after atomically while preserving identities and original versions',async()=>{
    const items=[item(1),item(2),item(3)],before=clone(items);
    const result=await reviseDraftItems(items,[
        {id:items[0].id,action:'patch',edits:[{oldText:'当前草案甲',newText:'修订后的甲'}],reason:'补充明确动机'},
        {id:items[1].id,action:'metadata',metadata:{order:7},reason:'调整顺序'},
    ],options(items));
    assert.deepEqual(items,before);
    assert.deepEqual(result.changedIds,['draft-1','draft-2']);assert.deepEqual(result.discardedIds,[]);
    assert.equal(result.items[0].after.content,'修订后的甲\n当前草案乙');
    assert.equal(result.items[0].reason,'原改动理由\n补充明确动机');
    assert.equal(result.items[1].after.content,items[1].after.content);assert.equal(result.items[1].after.metadata.order,7);
    for(const [index,value] of result.items.entries()){
        assert.equal(value.id,items[index].id);assert.equal(value.target,items[index].target);assert.equal(value.before,items[index].before);
    }
    assert.equal(result.items[2],items[2],'untouched items need no deep copy');
});

test('revising a creation keeps its frozen template, stable temporary ID and create semantics without host access',async()=>{
    const created=item(1,{id:'draft-created',target:{id:'world:w:new:stable',kind:'world',world:'w'},action:'create',before:null,
        after:{content:'现有新建草案',metadata:{comment:'待新建',order:80,excludeRecursion:true,preventRecursion:true,delayUntilRecursion:false},raw:{custom:'模板未知属性'}}});
    const result=await reviseDraftItems([created],[{id:created.id,action:'patch',edits:[{oldText:'现有',newText:'经过修订的'}],metadata:{comment:'新标题'}}],options([created]));
    assert.equal(result.items[0].action,'create');assert.equal(result.items[0].before,null);
    assert.equal(result.items[0].id,created.id);assert.equal(result.items[0].target,created.target);
    assert.equal(result.items[0].after.content,'经过修订的新建草案');
    assert.deepEqual(result.items[0].after.metadata,{...created.after.metadata,comment:'新标题'});
    assert.deepEqual(result.items[0].after.raw,created.after.raw);
    await assert.rejects(()=>reviseDraftItems([created],[{id:created.id,action:'metadata',metadata:{order:1}}],{...options([created]),scope:{...scope,enabledWorlds:[]}}),/未启用/);
});

test('discard removes a draft only; replacing a deletion starts from the original before',async()=>{
    const deleted=item(1,{action:'delete',after:null}),other=item(2),items=[deleted,other],before=clone(items);
    const restored=await reviseDraftItems(items,[{id:deleted.id,action:'replace',content:'从原始版本重新修改',metadata:{order:8}}],options(items));
    assert.equal(restored.items[0].action,'replace');assert.equal(restored.items[0].before,deleted.before);
    assert.equal(restored.items[0].after.content,'从原始版本重新修改');
    assert.deepEqual(restored.items[0].after.raw,deleted.before.raw);
    assert.deepEqual(restored.items[0].after.metadata,{...deleted.before.metadata,order:8});
    const discarded=await reviseDraftItems(items,[{id:deleted.id,action:'discard'}],options(items));
    assert.deepEqual(discarded.items,[other]);assert.deepEqual(discarded.discardedIds,[deleted.id]);
    assert.deepEqual(items,before);
    const failure=await reviseDraftItems(items,[{id:deleted.id,action:'patch',edits:[{oldText:'宿主',newText:'新'}]}],options(items));
    assert.equal(failure.status,'revision_invalid');assert.equal(failure.failures[0].code,'deleted_draft');
    assert.equal(failure.failures[0].base.source,'before');assert.equal(failure.failures[0].base.content,deleted.before.content);
});

test('a failed patch rolls back the whole revision group and exposes only failed bases for correction',async()=>{
    const items=[item(1),item(2),item(3)],before=clone(items);
    const changes=[{id:items[0].id,action:'replace',content:'本组有效但未提交'},
        {id:items[1].id,action:'patch',edits:[{oldText:'宿主原始甲',newText:'不应直接修改宿主版本'}]},
        {id:items[2].id,action:'discard'}];
    const result=await reviseDraftItems(items,changes,options(items));
    assert.equal(result.status,'revision_invalid');assert.equal(result.items,undefined);
    assert.deepEqual(result.failedIds,[items[1].id]);assert.deepEqual(result.retryIds,items.map(item=>item.id));
    assert.equal(result.failures[0].base.content,items[1].after.content);
    assert.equal(result.failures[0].errors[0].code,'patch_not_found');
    assert.equal(result.failures[0].errors[0].oldText,'宿主原始甲');
    assert.deepEqual(items,before);assert.doesNotMatch(JSON.stringify(result),/本组有效但未提交/);
    const corrected=await reviseDraftItems(items,[changes[0],{...changes[1],edits:[{oldText:'当前草案甲',newText:'修正甲'}]},changes[2]],options(items));
    assert.equal(corrected.items.length,2);assert.equal(corrected.items[0].after.content,'本组有效但未提交');
    assert.equal(corrected.items[1].after.content,'修正甲\n当前草案乙');
});

test('revision field and patch failures are recoverable without treating absent or null replacement text as deletion',async()=>{
    const items=[item(1)],before=clone(items);
    for(const change of [
        {action:'metadata',metadata:{order:'非法顺序'}},
        {action:'replace',content:null},
        {action:'patch',edits:[{oldText:'当前草案甲',newText:null}]},
        {action:'patch',edits:[{oldText:'当前草案甲'}]},
        {action:'patch',edits:[{oldText:'',newText:'新'}]},
        {action:'patch',edits:[{oldText:'当前草案',newText:'新'}]},
        {action:'patch',edits:[{oldText:'当前草案甲',newText:'甲'},{oldText:'草案甲',newText:'乙'}]},
        {action:'metadata',metadata:{order:1},content:'不能混用'},
        {action:'discard',metadata:{order:1}},
        {action:'delete'},
    ]){
        const result=await reviseDraftItems(items,[{id:items[0].id,...change}],options(items));
        assert.equal(result.status,'revision_invalid',JSON.stringify(change));assert.equal(result.items,undefined);assert.deepEqual(items,before);
    }
    const deletedText=await reviseDraftItems(items,[{id:items[0].id,action:'patch',edits:[{oldText:'当前草案甲\n',newText:''}]}],options(items));
    assert.equal(deletedText.items[0].after.content,'当前草案乙');
});

test('unknown identities, scope changes, durable intents and unexpected exceptions remain hard errors',async()=>{
    const items=[item(1)],change={id:items[0].id,action:'replace',content:'合成修改'},before=clone(items);
    for(const changes of [[{...change,id:'unknown'}],[change,change],[{...change,target:'world:w:2'}],[{...change,before:{content:'替换基线'}}]])
        await assert.rejects(()=>reviseDraftItems(items,changes,options(items)),/编号|身份|保存记录/);
    await assert.rejects(()=>reviseDraftItems(items,[change],{...options(items),allowedIds:new Set()}),/未选中/);
    await assert.rejects(()=>reviseDraftItems(items,[change],{...options(items),lockedIds:new Set([items[0].id])}),/保存意图/);
    await assert.rejects(()=>reviseDraftItems(items,[change],{...options(items),scope:{...scope,worldNames:[]}}),/未启用/);
    await assert.rejects(()=>reviseDraftItems([{...items[0],snapshotId:'existing-intent'}],[change],options(items)),/保存意图/);
    await assert.rejects(()=>reviseDraftItems(items,[{...change,metadata:{order:()=>1}}],options(items)),{name:'DataCloneError'});
    const character=item(2,{target:{id:'char:c:description',kind:'char',avatar:'c',field:'description'}});
    await assert.rejects(()=>reviseDraftItems([character],[{id:character.id,action:'replace',content:'新'}],{...options([character]),scope:{...scope,characterAvatar:'other'}}),/身份/);
    await assert.rejects(()=>reviseDraftItems([{...character,before:null}],[{id:character.id,action:'replace',content:'新'}],options([character])),/新建草案/);
    assert.deepEqual(items,before);
});

test('draft revision yields across work slices and aborts before publishing any candidate',async()=>{
    const items=[item(1),item(2)],before=clone(items),abort=new AbortController();
    abort.abort();
    await assert.rejects(()=>reviseDraftItems(items,[],{...options(items),signal:abort.signal}),{name:'AbortError'});
    const during=new AbortController();let pauses=0;
    const slice={due:()=>true,pause:async()=>{if(++pauses===4)during.abort();}};
    await assert.rejects(()=>reviseDraftItems(items,items.map(item=>({id:item.id,action:'replace',content:'未发布稿'})),{...options(items),signal:during.signal,slice}),{name:'AbortError'});
    assert.equal(pauses,4);assert.deepEqual(items,before);
    const empty=await reviseDraftItems(items,[],options(items));
    assert.deepEqual(empty.items,items);assert.deepEqual(empty.changedIds,[]);assert.deepEqual(empty.discardedIds,[]);
});
