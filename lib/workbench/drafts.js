import { prepareOperations, PreparationValidationError, verifyTarget } from './targets.js';

const own=(value,key)=>Object.prototype.hasOwnProperty.call(value,key);
const fields=new Set(['id','action','content','edits','metadata','reason']);
const identityFields=['target','kind','world','uid','avatar','field','before','after','snapshotId','intent'];
const invalid=(message,code='invalid_revision')=>new PreparationValidationError(message,code);
function checkAbort(signal){if(signal?.aborted)throw new DOMException('已停止','AbortError');}
function workSlice(signal){
    let deadline=performance.now()+12;
    return {due:()=>performance.now()>=deadline,pause:async()=>{
        await new Promise(resolve=>setTimeout(resolve,0));checkAbort(signal);deadline=performance.now()+12;
    }};
}
function validateChange(change,item){
    const unknown=Object.keys(change).filter(key=>!fields.has(key));
    if(unknown.length)throw invalid('不支持的草案修订字段：'+unknown.join('、'),'invalid_revision_field');
    if(!['patch','replace','metadata','discard'].includes(change.action))throw invalid('修订操作仅允许 patch、replace、metadata 或 discard','invalid_revision_action');
    if(own(change,'reason')&&typeof change.reason!=='string')throw invalid('修订理由必须是文本','invalid_revision_reason');
    if(own(change,'content')&&typeof change.content!=='string')throw invalid('修订正文必须是文本','invalid_text');
    if(item.after===null&&!['replace','discard'].includes(change.action))throw invalid('删除草案只能撤销草案，或从修改前版本重新 replace','deleted_draft');
    if(change.action==='discard'&&['content','edits','metadata'].some(key=>own(change,key)))throw invalid('discard 只撤销本项草案，不能同时提交内容或属性','invalid_revision_field');
    if(change.action==='metadata'&&(!own(change,'metadata')||['content','edits'].some(key=>own(change,key))))throw invalid('metadata 修订只提交 metadata 属性','invalid_revision_field');
    if(change.action==='patch'&&own(change,'content')||change.action==='replace'&&own(change,'edits'))throw invalid('patch 使用 edits，replace 使用 content，不能混用','invalid_revision_field');
    if(change.action==='patch'&&Array.isArray(change.edits)&&change.edits.some(edit=>!edit||typeof edit.newText!=='string'))throw invalid('补丁必须显式提供 newText 文本，删除片段时填写空字符串','invalid_edit');
}
function failedBase(item){
    const value=item.after??item.before;
    return {action:item.action,source:item.after===null?'before':'after',content:value?.content??'',metadata:structuredClone(value?.metadata??{})};
}

/** Pure draft transaction. Callers check the batch revision and durable write
 * journal before invoking this function; lockedIds contains every journaled ID.
 * Nothing reads or writes the host. A failed change rejects this whole group. */
export async function reviseDraftItems(items,changes,{scope,allowedIds,lockedIds=new Set(),signal,slice=workSlice(signal)}={}){
    checkAbort(signal);
    if(!Array.isArray(items)||!Array.isArray(changes))throw Error('草案与修订清单必须是数组');
    if(!allowedIds||typeof allowedIds.has!=='function')throw Error('缺少草案目标权限清单');
    const byId=new Map(),seen=new Set(),permitted=new Set(allowedIds),locked=lockedIds instanceof Set?lockedIds:new Set(lockedIds);
    for(const item of items){
        if(slice.due()){await slice.pause();checkAbort(signal);}
        if(!item?.id||byId.has(item.id))throw Error('已有草案编号缺失或重复');
        byId.set(item.id,item);
    }
    // Resolve all identities before inspecting or returning any target text.
    for(const change of changes){
        if(slice.due()){await slice.pause();checkAbort(signal);}
        if(!change||typeof change!=='object'||Array.isArray(change)||!byId.has(change.id)||seen.has(change.id))throw Error('草案编号未知或重复，请读取当前草案后重试');
        if(identityFields.some(key=>own(change,key)))throw Error('草案修订不得改变目标、身份或保存记录');
        seen.add(change.id);
        const item=byId.get(change.id);
        verifyTarget(item.target,scope);
        if(item.before===null&&item.target.kind!=='world')throw Error('新建草案只能属于世界书目标');
        if(!(item.before===null&&item.target.kind==='world')&&!allowedIds.has(item.target.id))throw Error('草案目标未选中：'+item.target.id);
        if(item.before===null)permitted.add(item.target.id);
        if(locked.has(item.id)||item.intent||item.snapshotId||['saved','applied','prepared'].includes(item.status))throw Error('本项已有保存意图或实际写入记录，不能修改；请恢复原审核流程');
        if(item.before===undefined||item.after===undefined||item.before===null&&item.after===null)throw Error('草案版本不完整，不能继续修订');
    }
    const updated=new Map(),discardedIds=[],failures=[];
    for(const change of changes){
        if(slice.due()){await slice.pause();checkAbort(signal);}
        const item=byId.get(change.id);
        try{
            validateChange(change,item);
            if(change.action==='discard'){discardedIds.push(item.id);continue;}
            // before is immutable baseline data; only the editable after needs
            // isolation while preparing this all-or-nothing revision.
            const seed={...item,after:structuredClone(item.after??item.before)};
            const operation={target:seed.target,action:change.action==='metadata'?'replace':change.action};
            for(const key of ['content','edits','metadata','reason'])if(own(change,key))operation[key]=change[key];
            // A creation already has its host template in after. It remains a
            // creation, without looking up a template or allowing another target.
            const deferred=new Map();
            const prepared=await prepareOperations([operation],{scope,allowedIds:permitted,targets:[],deferred,seed,signal,slice});
            const waiting=deferred.get(item.target.id);
            if(waiting){
                const errors=waiting.pending.map(error=>({code:error.code,reason:error.reason,...(own(error,'oldText')?{oldText:error.oldText,newText:error.newText}:{})}));
                failures.push({id:item.id,code:errors[0]?.code||'invalid_revision',reason:[...new Set(errors.map(error=>error.reason))].join('；'),base:failedBase(item),errors});
                continue;
            }
            if(prepared.length!==1)throw Error('修订未返回唯一草案，原批次保留');
            updated.set(item.id,{...prepared[0],id:item.id,target:item.target,before:item.before});
        }catch(error){
            if(!(error instanceof PreparationValidationError))throw error;
            failures.push({id:item.id,code:error.code,reason:error.message,base:failedBase(item)});
        }
    }
    checkAbort(signal);
    if(failures.length)return {status:'revision_invalid',failedIds:failures.map(failure=>failure.id),retryIds:changes.map(change=>change.id),
        reason:'本组修订均未保存。修正失败项后，按原 revision 重新提交整组 changes；其他既有草案保持原样。',failures};
    const discarded=new Set(discardedIds);
    return {items:items.filter(item=>!discarded.has(item.id)).map(item=>updated.get(item.id)||item),changedIds:changes.map(change=>change.id),discardedIds};
}
