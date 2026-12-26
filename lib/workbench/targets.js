import { DEFAULTS, planWorldMerge, conflictMessage, sameWorldValues } from './world-merge.js';
import { chatKey, context } from '../host.js';

// This adapter is the only place this module imports TT internals. All writes
// use identities captured before generation, never the current chat selection.
const clone=v=>v==null?v:structuredClone(v);
const own=(o,k)=>Object.prototype.hasOwnProperty.call(o,k);
const CHAR_FIELDS=['description','personality','scenario','first_mes','mes_example','system_prompt','post_history_instructions'];
const CHAR_LABELS={description:'描述',personality:'性格',scenario:'场景',first_mes:'开场白',mes_example:'对话示例',system_prompt:'主提示词',post_history_instructions:'历史后提示词'};
const CHAR_INPUTS={description:'description_textarea',personality:'personality_textarea',scenario:'scenario_pole',first_mes:'firstmessage_textarea',mes_example:'mes_example_textarea',system_prompt:'system_prompt_textarea',post_history_instructions:'post_history_instructions_textarea'};
const WORLD_KEYS=new Set(Object.keys(DEFAULTS));
const ORIGINAL={comment:'comment',key:'keys',keysecondary:'secondary_keys',constant:'constant',selective:'selective',selectiveLogic:'selectiveLogic',order:'insertion_order',position:'extensions.position',depth:'extensions.depth',role:'extensions.role',vectorized:'extensions.vectorized',disable:'enabled',excludeRecursion:'extensions.exclude_recursion',preventRecursion:'extensions.prevent_recursion',delayUntilRecursion:'extensions.delay_until_recursion',probability:'extensions.probability',matchWholeWords:'extensions.match_whole_words',useGroupScoring:'extensions.use_group_scoring',caseSensitive:'extensions.case_sensitive',matchPersonaDescription:'extensions.match_persona_description',matchCharacterDescription:'extensions.match_character_description',matchCharacterPersonality:'extensions.match_character_personality',matchCharacterDepthPrompt:'extensions.match_character_depth_prompt',matchScenario:'extensions.match_scenario',matchCreatorNotes:'extensions.match_creator_notes',scanDepth:'extensions.scan_depth',automationId:'extensions.automation_id',groupOverride:'extensions.group_override',groupWeight:'extensions.group_weight',sticky:'extensions.sticky',cooldown:'extensions.cooldown',delay:'extensions.delay',triggers:'extensions.triggers',ignoreBudget:'extensions.ignore_budget'};
const encode=v=>encodeURIComponent(String(v));
const targetId=r=>r.kind==='world'?`world:${encode(r.world)}:${r.uid}`:`${r.kind}:${encode(r.avatar)}:${r.field}`;
export function stableValue(v){if(Array.isArray(v))return `[${v.map(stableValue).join(',')}]`;if(v&&typeof v==='object')return `{${Object.keys(v).sort().map(k=>`${JSON.stringify(k)}:${stableValue(v[k])}`).join(',')}}`;return JSON.stringify(v);}
export const sameValue=(a,b)=>stableValue(a)===stableValue(b);
export const scopeKey=s=>typeof s==='string'?s:String(s?.chatKey||s?.key||'');
export function materialScope(scope,enabledWorlds=[]) {
 const enabled=new Set(enabledWorlds),names=(scope.worldNames||[]).filter(name=>enabled.has(name));
 // availableWorlds belongs to the local chooser, not a model task or tool scope.
 const {availableWorlds,...base}=scope;
 return {...clone(base),worldNames:names,enabledWorlds:[...names]};
}
const comparable=v=>v==null?null:{content:String(v.content??''),metadata:v.metadata||{}};
const equalState=(a,b)=>a==null||b==null?a==null&&b==null:
 String(a.content??'')===String(b.content??'')&&sameRecord(a.metadata||{},b.metadata||{});
// TT entries are JSON data. Compare long text directly instead of serializing
// the same string in content, raw and original on the last pre-write check.
function sameRecord(a,b){
 if(Object.is(a,b))return true;
 if(!a||!b||typeof a!=='object'||typeof b!=='object'||Array.isArray(a)!==Array.isArray(b))return false;
 const keys=Object.keys(a);
 return keys.length===Object.keys(b).length&&keys.every(k=>own(b,k)&&sameRecord(a[k],b[k]));
}
const mismatchedUid=(value,item)=>value?.raw?.uid!=null&&Number(value.raw.uid)!==Number(item.target.uid);
function deepFreeze(v){if(v&&typeof v==='object'&&!Object.isFrozen(v)){Object.freeze(v);Object.values(v).forEach(deepFreeze);}return v;}
// Only validation errors raised while preparing an authorized operation are
// recoverable. Scope checks, host reads, cancellation and storage errors never
// enter the deferred repair path.
export class PreparationValidationError extends Error {
 constructor(message,code='invalid_operation'){super(message);this.name='PreparationValidationError';this.code=code;}
}
const invalid=(message,code)=>new PreparationValidationError(message,code);
function textValue(v){if(typeof v!=='string')throw invalid('内容必须是文本','invalid_text');if(v.length>2_000_000)throw invalid('单条内容过大，请分批处理','content_too_large');return v;}
function integer(v,min,max,label){if(!Number.isSafeInteger(v)||v<min||v>max)throw invalid(`${label}超出允许范围`,'invalid_field_value');return v;}
function sameProperty(before,after,key){
 if(!before||own(before,key)!==own(after,key))return false;
 const a=before[key],b=after[key];
 return Object.is(a,b)||(Array.isArray(a)&&Array.isArray(b)&&a.length===b.length&&a.every((value,index)=>Object.is(value,b[index])));
}
const NULLABLE_NUMBERS=new Set(['scanDepth','sticky','cooldown','delay']);
function metadata(input,kind,before,creating=false){
 if(!input||typeof input!=='object'||Array.isArray(input))throw invalid('条目属性必须是对象','invalid_metadata');const result=clone(input);
 if(own(result,'light')){if(!['blue','green','vector'].includes(result.light))throw invalid('灯号必须为 blue、green 或 vector','invalid_field_value');result.constant=result.light==='blue';result.vectorized=result.light==='vector';delete result.light;}
 for(const [k,value] of Object.entries(result)){
  let v=value;
  if(kind==='char')throw invalid('角色设定只允许修改指定文本字段','invalid_metadata');
  if(!(kind==='world'?WORLD_KEYS:new Set(['position','depth','role','lorebook','title'])).has(k))throw invalid(`不支持的属性：${k}`,'invalid_metadata');
  if(creating&&(typeof DEFAULTS[k]==='number'||NULLABLE_NUMBERS.has(k))){
   // An empty optional parameter inherits the native template, including null.
   if(v==null||typeof v==='string'&&!v.trim()){delete result[k];continue;}
   if(typeof v==='string'&&/^[+-]?(?:\d+\.?\d*|\.\d+)(?:e[+-]?\d+)?$/i.test(v.trim()))result[k]=v=Number(v);
  }
  // Existing host values need no conversion when a reviewed edit only changes text.
  if(sameProperty(before,result,k))continue;
  if(kind==='world'&&k==='role'&&v===null)continue;
  if(k==='delayUntilRecursion'){
   // TT stores the toggle as a boolean and an explicit recursion level as a number.
   if(typeof v!=='boolean'&&!Number.isFinite(v))throw invalid('delayUntilRecursion 必须是布尔值或有限数字','invalid_field_value');
   continue;
  }
  if(['key','keysecondary','triggers'].includes(k)){if(!Array.isArray(v)||v.length>500||v.some(x=>typeof x!=='string'))throw invalid(`${k} 必须是文本数组`,'invalid_field_value');continue;}
  if(k==='position')integer(v,0,kind==='world'?7:9,'插入位置');else if(k==='depth')integer(v,0,1000000,'深度');else if(k==='order')integer(v,-1000000,1000000,'顺序');else if(k==='role')integer(v,0,2,'消息角色');
  else if(['comment','outletName','group','automationId','lorebook','title'].includes(k))textValue(v);
  else if(kind==='world'&&typeof DEFAULTS[k]==='boolean'&&typeof v!=='boolean')throw invalid(`${k} 必须是布尔值`,'invalid_field_value');
  else if(kind==='world'&&typeof DEFAULTS[k]==='number'&&!Number.isFinite(v))throw invalid(`${k} 必须是有限数字`,'invalid_field_value');
  else if(kind==='world'&&DEFAULTS[k]===null&&v!==null&&typeof v!=='boolean'&&!Number.isFinite(v))throw invalid(`${k} 属性值无效`,'invalid_field_value');
 }
 return result;
}
const originalIndexes=new WeakMap();
function originalIndex(book){
 const entries=book?.originalData?.entries;if(!Array.isArray(entries))return null;
 let index=originalIndexes.get(book);if(!index||index.entries!==entries){const byUid=new Map();for(const entry of entries)if(!byUid.has(String(entry.uid)))byUid.set(String(entry.uid),entry);index={entries,byUid};originalIndexes.set(book,index);}return index.byUid;
}
function worldState(entry,book,detach=true){
 if(!entry)return null;
 const original=originalIndex(book)?.get(String(entry.uid));
 return {content:String(entry.content??''),metadata:Object.fromEntries(Object.entries(entry).filter(([k])=>WORLD_KEYS.has(k))),
  raw:detach?clone(entry):entry,...(original?{original:detach?clone(original):original}:{})};
}
const characterText=(card,field)=>String(card?.data?.[field]??card?.[field]??'');
const charState=(card,field)=>card?{content:characterText(card,field),metadata:{}}:null;
const userState=p=>p?{content:String(p.description??''),metadata:Object.fromEntries(['position','depth','role','lorebook','title'].filter(k=>own(p,k)).map(k=>[k,p[k]]))}:null;
export function personaDescriptor(powerUser,avatar,activeAvatar){
 const descriptor=powerUser.persona_descriptions?.[avatar];if(descriptor)return clone(descriptor);
 if(avatar&&avatar===activeAvatar){const fallback={description:String(powerUser.persona_description??'')};for(const key of ['position','depth','role','lorebook'])if(powerUser[`persona_description_${key}`]!==undefined)fallback[key]=powerUser[`persona_description_${key}`];return fallback;}
 return own(powerUser.personas||{},avatar)?{description:''}:null;
}
export function syncCharacterState(avatar,card,items,{ctx=context(),document:doc=globalThis.document}={}){
 const fields=[...new Set(items.map(item=>item.target.field).filter(field=>CHAR_FIELDS.includes(field)))];
 const current=ctx?.characters?.find(value=>value.avatar===avatar),priorJson=current?.json_data;
 if(current){for(const field of fields){current[field]=characterText(card,field);current.data??={};current.data[field]=characterText(card,field);}if(card.json_data!==undefined)current.json_data=card.json_data;}
 if(doc?.getElementById('avatar_url_pole')?.value===avatar){
  for(const field of fields){const item=items.find(value=>value.target.field===field),el=doc.getElementById(CHAR_INPUTS[field]);if(el&&(el.value===item.before?.content||el.value===item.after?.content))el.value=characterText(card,field);}
  const json=doc.getElementById('character_json_data');if(json&&card.json_data!==undefined&&(json.value===priorJson||json.value===card.json_data))json.value=card.json_data;
 }
}
let hostAdapterPromise;
async function hostAdapter(){
 if(!hostAdapterPromise)hostAdapterPromise=Promise.all([import('/scripts/world-info.js'),import('/scripts/power-user.js'),import('/scripts/personas.js'),import('/script.js'),import('/tauri-bridge.js')]).then(([wi,{power_user},personas,script,bridge])=>{
  const post=async(path,body)=>{const response=await fetch(path,{method:'POST',headers:context()?.getRequestHeaders?.()||{'Content-Type':'application/json'},body:JSON.stringify(body),cache:'no-store'});if(!response.ok)throw Error(`宿主保存/读取失败 (${response.status})`);return response.json();};
  return {
   captureScope(){const ctx=context(),key=chatKey();if(!ctx||!key)throw Error('请先打开一个聊天');const card=ctx.characters?.[ctx.characterId],avatar=personas.user_avatar;let ref;try{ref=globalThis.__TAURITAVERN__?.api?.chat?.current?.ref?.();}catch{}
    const filename=card?.avatar?.replace(/\.[^.]+$/,'');const extras=wi.world_info?.charLore?.find(e=>e.name===filename)?.extraBooks||[];
    const worldNames=[...new Set([...(wi.selected_world_info||[]),card?.data?.extensions?.world,...extras,ctx.chatMetadata?.world_info,power_user.persona_description_lorebook].filter(Boolean))];
    return {chatKey:key,key,chatRef:clone(ref),characterAvatar:card?.avatar||null,characterName:card?.name||'',personaAvatar:avatar||null,personaName:power_user.personas?.[avatar]||ctx.name1||'',worldNames,availableWorlds:[...(wi.world_names||worldNames)],capturedAt:Date.now()};},
   worldEntryTemplate:wi.newWorldInfoEntryTemplate,
   readWorld:name=>(context()?.loadWorldInfo||wi.loadWorldInfo)(name),readWorldPersisted:name=>post('/api/worldinfo/get',{name}),
   saveWorld:(name,data)=>(context()?.saveWorldInfo||wi.saveWorldInfo)(name,data,true),refreshWorld:name=>{(context()?.reloadWorldInfoEditor||wi.reloadEditor)?.(name);},
   readCharacter:avatar=>post('/api/characters/get',{avatar_url:avatar}),
   syncCharacter:(avatar,card,items)=>syncCharacterState(avatar,card,items),
   checkCharacterEditor(avatar,items){const doc=globalThis.document;if(doc?.getElementById('avatar_url_pole')?.value!==avatar)return;for(const item of items){const el=doc.getElementById(CHAR_INPUTS[item.target.field]);if(el&&el.value!==item.before?.content&&el.value!==item.after?.content)throw Error('角色编辑器存在未保存修改，请先保存后重新审核');}},
   async saveCharacter(avatar,updates,items=[]){
    await post('/api/characters/merge-attributes',{avatar,...updates,data:updates});const card=await post('/api/characters/get',{avatar_url:avatar});
    syncCharacterState(avatar,card,items);return card;},
   readPersona(avatar){return personaDescriptor(power_user,avatar,personas.user_avatar);},
   async readPersonaPersisted(avatar){return (await bridge.invoke('get_personas'))?.[avatar]?.description||null;},
   async savePersona(avatar,state){
    if(!own(power_user.personas||{},avatar)&&!power_user.persona_descriptions?.[avatar]&&avatar!==personas.user_avatar)throw Error('已捕获的 User 设定不存在');power_user.persona_descriptions??={};const descriptor=power_user.persona_descriptions[avatar]??={};for(const field of ['position','depth','role','lorebook','title'])if(!own(state.metadata,field))delete descriptor[field];Object.assign(descriptor,state.metadata,{description:state.content});
    if(personas.user_avatar===avatar){power_user.persona_description=state.content;for(const field of ['position','depth','role','lorebook']){if(own(state.metadata,field))power_user[`persona_description_${field}`]=state.metadata[field];else delete power_user[`persona_description_${field}`];}personas.setPersonaDescription();}
    script.cancelPendingSettingsSave?.();if(await script.saveSettings()!==true)throw Error('User 设定保存未完成，可稍后重试同一批次');
    const persisted=(await bridge.invoke('get_personas'))?.[avatar]?.description;if(!equalState(userState(persisted),state))throw Error('User 设定尚未获得独立持久化回执');const ctx=context();await ctx?.eventSource?.emit?.(ctx.eventTypes.PERSONA_UPDATED,avatar);return persisted;
   },
  };
 }).catch(error=>{hostAdapterPromise=null;throw Error(`当前宿主缺少工作台编辑接口：${error.message}`);});return hostAdapterPromise;
}
const adapterFor=a=>a?Promise.resolve(a):hostAdapter();
export async function captureScope({adapter}={}){return deepFreeze(clone(await(await adapterFor(adapter)).captureScope()));}
export function verifyTarget(ref,scope){
 if(!ref||!['world','char','user'].includes(ref.kind))throw Error('编辑目标无效');if(!scopeKey(scope))throw Error('缺少固定聊天身份');
 if(ref.kind==='world'){if(typeof ref.world!=='string'||!ref.world)throw Error('必须指定世界书');if(!scope.worldNames?.includes(ref.world)||Array.isArray(scope.enabledWorlds)&&!scope.enabledWorlds.includes(ref.world))throw Error('目标世界书未启用，不在本次工作台已选择的范围内');if(ref.uid!=null&&(!Number.isSafeInteger(Number(ref.uid))||Number(ref.uid)<0))throw Error('条目 UID超出允许范围');}
 else{if(!ref.avatar||ref.avatar!==(ref.kind==='char'?scope.characterAvatar:scope.personaAvatar))throw Error('目标身份与本次工作台不一致');if(ref.kind==='char'&&!CHAR_FIELDS.includes(ref.field))throw Error('不支持的角色设定字段');if(ref.kind==='user'&&ref.field!=='description')throw Error('不支持的 User 设定字段');}return ref;
}
export async function listTargets(scope,{adapter,worldNames=scope.worldNames||[]}={}){
 const host=await adapterFor(adapter),targets=[],worlds=[];
 if(scope.personaAvatar){const ref={kind:'user',avatar:scope.personaAvatar,field:'description'},value=userState(await host.readPersona(ref.avatar));if(value)targets.push({...ref,id:targetId(ref),title:`User · ${scope.personaName||ref.avatar}`,selected:true,...value});}
 if(scope.characterAvatar){const card=await host.readCharacter(scope.characterAvatar);if(card)for(const field of CHAR_FIELDS){const ref={kind:'char',avatar:scope.characterAvatar,field};targets.push({...ref,id:targetId(ref),title:`Char · ${scope.characterName||ref.avatar} · ${CHAR_LABELS[field]}`,selected:true,...charState(card,field)});}}
 // Read each bound book once; never scan chat history or every installed book.
 for(const name of [...new Set(worldNames)]){const data=await host.readWorld(name),entries=Object.entries(data?.entries||{});worlds.push({name,count:entries.length,active:(scope.worldNames||[]).includes(name)});for(const [uid,value] of entries){const entry={...value,uid:Number(value.uid??uid)},ref={kind:'world',world:name,uid:entry.uid};targets.push({...ref,id:targetId(ref),title:entry.comment||`${name} #${entry.uid}`,selected:entry.constant===true&&!entry.disable,...worldState(entry,data)});}}
 return {targets,worlds};
}
export async function readTarget(ref,scope,{adapter,persisted=false}={}){verifyTarget(ref,scope);const h=await adapterFor(adapter);if(ref.kind==='world'){const b=await(persisted&&h.readWorldPersisted?h.readWorldPersisted(ref.world):h.readWorld(ref.world));return worldState(b?.entries?.[ref.uid],b);}if(ref.kind==='char')return charState(await h.readCharacter(ref.avatar),ref.field);return userState(await(persisted&&h.readPersonaPersisted?h.readPersonaPersisted(ref.avatar):h.readPersona(ref.avatar)));}
function reference(v){return v?Object.fromEntries(['id','kind','world','uid','avatar','field'].filter(k=>v[k]!==undefined).map(k=>[k,v[k]])):null;}
function parseRef(value,targets){if(typeof value==='string'){const found=targets.find(t=>t.id===value);if(found)return reference(found);const [kind,encoded,...rest]=value.split(':');if(['world','char','user'].includes(kind)&&encoded&&rest.length===1)return kind==='world'?{kind,world:decodeURIComponent(encoded),uid:Number(rest[0]),id:value}:{kind,avatar:decodeURIComponent(encoded),field:rest[0],id:value};throw Error('未找到指定目标，请使用已展示的目标 ID');}if(value?.id){const found=targets.find(t=>t.id===value.id);if(found)return reference(found);}return reference(value);}
// Share one time budget across targets and their edits, including deferred operations.
function abortPreparation(signal){if(signal?.aborted)throw new DOMException('已停止','AbortError');}
function workSlice(signal){
 let deadline=performance.now()+12;
 return {
  due:()=>performance.now()>=deadline,
  pause:async()=>{
   await new Promise(resolve=>setTimeout(resolve,0));
   abortPreparation(signal);
   deadline=performance.now()+12;
  },
 };
}
async function patchRanges(content, edits, reserved, collect, slice) {
 if (!Array.isArray(edits) || !edits.length || edits.length > 200) throw invalid('补丁必须包含 1–200 处修改','invalid_edits');
 const ranges = [...reserved], pending = [];
 for (const edit of edits) {
  if(slice.due())await slice.pause();
  let from,to;
  try {
   if(!edit||typeof edit!=='object'||Array.isArray(edit))throw invalid('每段补丁必须是对象','invalid_edit');
   from=textValue(edit.oldText);to=textValue(edit.newText??'');
   if(!from)throw invalid('补丁原文不得为空','empty_old_text');
  }catch(error){
   if(!collect||!(error instanceof PreparationValidationError))throw error;
   pending.push({id:edit?.id,oldText:clone(edit?.oldText??''),newText:clone(edit?.newText??''),reason:error.message,code:error.code});
   continue;
  }
  const at = content.indexOf(from), end = at + from.length;
  let reason = '',code='';
  if (at < 0) {reason = '原文未命中';code='patch_not_found';}
  else if (content.indexOf(from, at + 1) >= 0) {reason = '原文有多处匹配';code='patch_ambiguous';}
  else if (ranges.some(range => at < range.end && end > range.at)) {reason = '与已保留的补丁范围重叠';code='patch_overlap';}
  if (reason) {
   if (!collect) throw Error(reason.includes('重叠') ? reason : '补丁原文未唯一命中；请扩大包含上下文的原文范围');
   pending.push({ id: edit.id, oldText: from, newText: to, reason,code });
  } else ranges.push({ at, end, to });
 }
 return { ranges, pending };
}
function applyRanges(content, ranges) {
 const size=ranges.reduce((length,range)=>length+range.to.length-(range.end-range.at),content.length);
 if(size>2_000_000)throw invalid('单条内容过大，请分批处理','content_too_large');
 const parts = [];
 let cursor = 0;
 for (const {at, end, to} of ranges.slice().sort((a,b) => a.at - b.at)) {
  parts.push(content.slice(cursor, at), to);
  cursor = end;
 }
 parts.push(content.slice(cursor));
 return textValue(parts.join(''));
}

function operationPayload(operation){
 const value=clone(operation);
 for(const key of ['target','id','kind','world','uid','avatar','field'])delete value[key];
 return value;
}
function rememberReason(item,reason){
 if(typeof reason!=='string'||!reason.trim())return;
 item.reason=[...new Set([item.reason||'',reason].flatMap(value=>value.split(/\r?\n/)).map(value=>value.trim()).filter(Boolean))].join('\n');
}
export async function prepareOperations(operations,{scope,targets=[],adapter,allowedIds,deferred,seed,stagePrefix='P',signal,slice=workSlice(signal)}={}){
 abortPreparation(signal);
 if(!Array.isArray(operations)||!operations.length)throw Error('每批需包含至少一项操作');const staged=new Map();let template;
 if(seed)staged.set(seed.target.id,seed);
 for(const [index,op] of operations.entries()){
  if(slice.due())await slice.pause();
  if(!op||typeof op!=='object'||Array.isArray(op))throw Error('编辑操作无效，缺少可核对的目标');
  const action=op.action||op.op,ref=parseRef(op.target||{kind:op.kind,world:op.world,uid:op.uid,avatar:op.avatar,field:op.field},targets);verifyTarget(ref,scope);
  if(action==='create'&&ref.kind!=='world')throw Error('只能创建世界书条目；User/Char 请修改已有字段');if(action==='create'){if(ref.uid!=null)throw Error('创建条目不能指定现有 UID');ref.id=ref.id||`world:${encode(ref.world)}:new:${index}`;}else ref.id=ref.id||targetId(ref);
  if(action!=='create'&&allowedIds&&!allowedIds.has(ref.id))throw Error('编辑目标未选中：'+ref.id);
  const waiting=deferred?.get(ref.id);
  if(waiting){waiting.remaining.push({...op,target:ref});continue;}
  let item=staged.get(ref.id);if(!item){const known=targets.find(t=>t.id===ref.id),before=action==='create'?null:known?{content:known.content,metadata:clone(known.metadata||{}),...(known.raw?{raw:clone(known.raw)}:{}),...(known.original?{original:clone(known.original)}:{})}:await readTarget(ref,scope,{adapter});if(action!=='create'&&!before)throw Error('目标条目已不存在');item={id:op.id||`item-${index}`,target:ref,title:known?.title||op.title||op.metadata?.comment||ref.world||ref.field,action,before:clone(before),after:clone(before),accepted:true};staged.set(ref.id,item);}
  rememberReason(item,op.reason);
  if(item.after===null&&action!=='create')throw Error('不能继续修改本批已删除的目标');
  // Host template acquisition is outside the validation catch: a missing host
  // capability is not something a model can fix by changing its proposal.
  if(!item.after&&action!=='delete'){
   template??=(await adapterFor(adapter)).worldEntryTemplate??DEFAULTS;
   item.after=worldState(template);
   item.after.metadata.excludeRecursion=true;
   item.after.metadata.preventRecursion=true;
  }
  try{
   if(!['create','replace','patch','delete'].includes(action))throw invalid('不支持的编辑操作','invalid_action');
   if(action==='delete')item.after=ref.kind==='world'?null:{...item.after,content:''};
   else{
    const prior=item.after,properties=own(op,'metadata')?op.metadata:op.after?.metadata??{};
    const meta={...prior.metadata,...metadata(properties,ref.kind,undefined,item.before===null)};
    let content;
    if(action==='patch'){
     const {ranges,pending}=await patchRanges(prior.content,op.edits,[],!!deferred,slice);
     if(pending.length){
      // IDs belong to this checkpoint. Never trust a patch ID supplied in a proposal.
      pending.forEach((edit,i)=>{edit.id=stagePrefix+(index+1)+'.'+(i+1);});
      item.after={...prior,metadata:meta};
      item.baseHash??=stableValue(comparable(item.before));
      deferred.set(ref.id,{item,ranges,pending,remaining:[]});
      staged.delete(ref.id);
      continue;
     }
     content=applyRanges(prior.content,ranges);
    }else content=textValue(op.content??op.after?.content??prior.content);
    item.after={...prior,content,metadata:meta};
   }
   item.action=item.before===null?'create':item.after===null?'delete':'replace';item.baseHash??=stableValue(comparable(item.before));
  }catch(error){
   if(!deferred||!(error instanceof PreparationValidationError))throw error;
   item.baseHash??=stableValue(comparable(item.before));
   deferred.set(ref.id,{kind:'operation',item,ranges:[],pending:[{
    id:stagePrefix+(index+1)+'.op',code:error.code,reason:error.message,operation:operationPayload(op),
   }],remaining:[]});
   staged.delete(ref.id);
  }
 }
 abortPreparation(signal);
 return [...staged.values()].filter(i=>!(i.before===null&&i.after===null));
}
// Resume against the exact pre-patch text. Sibling replacements can change both
// offsets and uniqueness, so never look up a correction in a partially edited string.
export async function repairPatchGroups(groups, corrections, options) {
 abortPreparation(options.signal);
 if (!Array.isArray(corrections) || !corrections.length) throw Error('请按编号提交待修补丁');
 const known = new Set(groups.flatMap(group => group.pending.map(edit => edit.id)));
 const updates = new Map();
 for (const edit of corrections) {
  if (!known.has(edit?.id) || updates.has(edit.id)) throw Error('补丁编号未知或重复，请只提交当前待修段');
  updates.set(edit.id,edit);
 }
 const deferred = new Map(), items = [], slice = workSlice(options.signal);
 const failedIds=new Set();
 const rememberFailures=pending=>{for(const edit of pending)failedIds.add(edit.id);};
 const resumeRemaining=async(group,repaired)=>{
  if(group.remaining.length){
   items.push(...await prepareOperations(group.remaining,{...options,deferred,slice,seed:repaired,stagePrefix:group.pending[0].id+'/'}));
   const later=deferred.get(repaired.target.id);
   if(later)rememberFailures(later.pending);
  }else items.push(repaired);
 };
 for (const group of groups) {
  if(slice.due())await slice.pause();
  const {item,remaining} = group;
  verifyTarget(item.target,options.scope);
  if (!(item.before===null&&item.target.kind==='world')&&!options.allowedIds.has(item.target.id)) throw Error('编辑目标未选中：'+item.target.id);
  const attempted = group.pending.filter(edit => updates.has(edit.id));
  if (!attempted.length) { deferred.set(item.target.id,group); continue; }
  if(group.kind==='operation'){
   const original=attempted[0],submitted=updates.get(original.id).operation;
   // A correction may change the proposed operation, never its captured target
   // or the IDs used for durable recovery. Do not soften an attempted retarget.
   if(submitted&&typeof submitted==='object'&&['target','id','kind','world','uid','avatar','field'].some(key=>own(submitted,key)))
    throw Error('修正操作不得改变目标或身份；请沿用待修目标');
   let nextItems,nextGroups;
   try{
    if(!submitted||typeof submitted!=='object'||Array.isArray(submitted))throw invalid('请提供修正后的完整操作','invalid_operation');
    if(item.before===null&&(submitted.action||submitted.op)!=='create')throw invalid('新建条目的修正操作必须保留 create','invalid_action');
    nextGroups=new Map();
    nextItems=await prepareOperations([{...submitted,target:item.target}],{...options,deferred:nextGroups,slice,seed:clone(item),stagePrefix:original.id+'/'});
   }catch(error){
    if(!(error instanceof PreparationValidationError))throw error;
    const pending=[{...original,reason:error.message,code:error.code,lastAttempt:{operation:clone(submitted)}}];
    deferred.set(item.target.id,{...group,pending});rememberFailures(pending);continue;
   }
   const next=nextGroups.get(item.target.id);
   if(next){
    if(next.kind==='operation'){
     const failure=next.pending[0];
     next.pending=[{...original,reason:failure.reason,code:failure.code,lastAttempt:{operation:clone(submitted)}}];
    }
    next.remaining=[...next.remaining,...remaining];
    deferred.set(item.target.id,next);rememberFailures(next.pending);
   }else{
    if(nextItems.length!==1)throw Error('修正操作未产生唯一的目标草案');
    await resumeRemaining(group,nextItems[0]);
   }
   continue;
  }
  const invalidCorrections=[],valid=[];
  for(const original of attempted){
   const update=updates.get(original.id);
   if(typeof update.newText!=='string')invalidCorrections.push({...update,reason:'请提供补丁修改后的文本，删除段落时填写空字符串',code:'invalid_text'});
   else valid.push(update);
  }
  const prepared=valid.length?await patchRanges(item.after.content,valid,group.ranges,true,slice):{ranges:[...group.ranges],pending:[]};
  const errors=new Map([...prepared.pending,...invalidCorrections].map(edit=>[edit.id,edit]));
  const ranges=prepared.ranges,pending=[];
  for(const original of attempted){
   const miss=errors.get(original.id);
   if(miss)pending.push({...original,reason:miss.reason,code:miss.code,lastAttempt:{oldText:miss.oldText,newText:miss.newText}});
  }
  rememberFailures(pending);
  pending.push(...group.pending.filter(edit => !updates.has(edit.id)));
  if (pending.length) {
   deferred.set(item.target.id,{...group,ranges,pending});
   continue;
  }
  let content;
  try{content=applyRanges(item.after.content,ranges);}catch(error){
   if(!(error instanceof PreparationValidationError))throw error;
   const pending=attempted.map(original=>({...original,reason:error.message,code:error.code,lastAttempt:{oldText:updates.get(original.id).oldText,newText:updates.get(original.id).newText}}));
   deferred.set(item.target.id,{...group,pending});rememberFailures(pending);continue;
  }
  const repaired = {...item,action:item.before===null?'create':'replace',after:{...item.after,content}};
  await resumeRemaining(group,repaired);
 }
 abortPreparation(options.signal);
 return {items,deferred,failed:failedIds.size>0,failedIds:[...failedIds]};
}
function putPath(object,path,value){const keys=path.split('.'),last=keys.pop();for(const key of keys)object=object[key]??={};object[last]=clone(value);}
function getPath(object,path){for(const key of path.split('.')){if(!object||!own(object,key))return {present:false};object=object[key];}return {present:true,value:object};}
function removePath(object,path){const keys=path.split('.'),last=keys.pop();for(const key of keys){object=object?.[key];if(!object)return;}if(object)delete object[last];}
function updateWorld(book,item){
 const uid=item.target.uid;if(item.after===null){delete book.entries[uid];if(Array.isArray(book.originalData?.entries)){const byUid=originalIndex(book);byUid.delete(String(uid));book.originalData.entries=book.originalData.entries.filter(e=>String(e.uid)!==String(uid));originalIndexes.set(book,{entries:book.originalData.entries,byUid});}return;}
 const previous=book.entries[uid],base={...(previous||item.after.raw||{})};for(const key of WORLD_KEYS)delete base[key];
 const entry={...base,...clone(item.after.metadata),uid:Number(uid),content:item.after.content};book.entries[uid]=entry;
 if(Array.isArray(book.originalData?.entries)){const byUid=originalIndex(book),existing=byUid.get(String(uid));let original=existing;if(!original){original=clone(item.after.original)||{uid:Number(uid),id:Number(uid),extensions:{}};book.originalData.entries.push(original);byUid.set(String(uid),original);}original.content=entry.content;
  for(const [key,path] of Object.entries(ORIGINAL)){
   if(existing&&sameProperty(previous,item.after.metadata,key))continue;
   if(own(item.after.metadata,key))putPath(original,path,key==='disable'?!item.after.metadata[key]:item.after.metadata[key]);else{const prior=getPath(item.after.original,path);if(prior.present)putPath(original,path,prior.value);else removePath(original,path);}
  }
 }
}
let writeQueue=Promise.resolve();
export function applyReviewedItems(items,options={}){const task=()=>applyItems(items,options),operation=writeQueue.then(task,task);writeQueue=operation.catch(()=>{});return operation;}
// A user's rejection cancels an uncertain intent; it never authorizes replaying
// its proposed text. Reconcile disk and working cache under the same write queue.
export function reconcileSkippedItems(items,options={}){const task=()=>reconcileSkips(items,options),operation=writeQueue.then(task,task);writeQueue=operation.catch(()=>{});return operation;}
async function reconcileSkips(items,{scope,adapter,onResult=async()=>{}}){
 if(!items.length)return [];const host=await adapterFor(adapter),outcomes=[],groups=new Map();
 const report=async(item,status,extra={})=>{const result={id:item.id,itemId:item.id,target:clone(item.target),status,...extra};await onResult(result,item);outcomes.push(result);};
 for(const value of items){const item=clone(value);verifyTarget(item.target,scope);const key=item.target.kind==='world'?`world:${item.target.world}`:`${item.target.kind}:${item.target.avatar}`;if(!groups.has(key))groups.set(key,[]);groups.get(key).push(item);}
 for(const group of groups.values()){
  const first=group[0],kind=first.target.kind;
  const read=async(persisted)=>kind==='world'?clone(await(persisted?host.readWorldPersisted(first.target.world):host.readWorld(first.target.world))):kind==='char'?await host.readCharacter(first.target.avatar):await(persisted?host.readPersonaPersisted(first.target.avatar):host.readPersona(first.target.avatar));
  const state=(value,item)=>kind==='world'?worldState(value?.entries?.[item.target.uid],value):kind==='char'?charState(value,item.target.field):userState(value);
  const applied=(item,card)=>{if(kind==='char')host.syncCharacter?.(first.target.avatar,card,[item]);return report(item,'applied',{recovered:true,alreadyApplied:true,error:'本项已于先前保存，跳过不能撤销已生效内容；可使用快照创建回退草案'});};
  try{
   // No fallback to a working cache is permitted for cancellation evidence.
   const durable=await read(true),working=await read(false),pending=[];
   for(const item of group){
    const disk=state(durable,item),live=state(working,item);
    if(equalState(disk,item.after)&&!equalState(item.before,item.after)){await applied(item,durable);continue;}
    if(!equalState(disk,item.before)){await report(item,'unknown',{error:'目标持久化版本与本次前后版本均不一致，未取消保存意图；请核对快照'});continue;}
    if(equalState(live,item.before)){await report(item,'skipped',{reconciled:true});continue;}
    if(equalState(live,item.after)){pending.push(item);continue;}
    await report(item,'unknown',{error:'宿主工作文档还有其他修改，无法安全撤销本次未落盘内容；未写入任何新内容'});
   }
   if(!pending.length)continue;
   // The cache may still contain the proposed text in TT's dirty queue. Restore
   // only those targets, preserve every other entry, and await the queue flush.
   const latest=await read(false),reset=[];
   for(const item of pending){const current=state(latest,item);if(equalState(current,item.before))await report(item,'skipped',{reconciled:true});else if(equalState(current,item.after))reset.push(item);else await report(item,'unknown',{error:'取消保存前目标再次变化，保留待核对状态'});}
   if(!reset.length)continue;
   if(kind==='world'){for(const item of reset)updateWorld(latest,{target:item.target,after:item.before});await host.saveWorld(first.target.world,latest);}
   else if(kind==='user')await host.savePersona(first.target.avatar,reset[0].before);
   else throw Error('无法确认角色编辑器的未保存状态，请保存或回退宿主编辑器后重试');
   const confirmed=await read(true),confirmedWorking=await read(false);
   for(const item of reset){if(equalState(state(confirmed,item),item.before)&&equalState(state(confirmedWorking,item),item.before))await report(item,'skipped',{reconciled:true,revertedWorkingCopy:true});else await report(item,'unknown',{error:'取消后的工作文档或持久化回执未匹配，保留待核对状态'});}
   if(kind==='world')host.refreshWorld?.(first.target.world);
  }catch(error){for(const item of group)if(!outcomes.some(o=>o.itemId===item.id))await report(item,'unknown',{error:'跳过前未能确认宿主持久化状态：'+String(error?.message||error)});}
 }
 return outcomes;
}
async function applyItems(items,{scope,batchId,adapter,beforeWrite=async()=>{},onResult=async()=>{}}){
 if(!Array.isArray(items))throw Error('审核项数量无效');if(!items.length)return [];
 const host=await adapterFor(adapter),outcomes=[],groups=new Map();
 const report=async(item,status,extra={})=>{const result={id:item.id,itemId:item.id,target:clone(item.target),status,...extra};await onResult(result,item);outcomes.push(result);};
 const slice=workSlice();
 for(const source of items){
  if(slice.due())await slice.pause();
  const item=clone(source);
  if(item.accepted===false){await report(item,'skipped');continue;}
  verifyTarget(item.target,scope);
  if(item.after){
   textValue(item.after.content);
   try{metadata(item.after.metadata||{},item.target.kind,item.before?.metadata??(item.action==='create'?host.worldEntryTemplate:undefined));}
   catch(error){throw Error(`「${item.title||item.target.id}」${error.message}`);}
  }
  const key=item.target.kind==='world'?`world:${item.target.world}`:`${item.target.kind}:${item.target.avatar}`;
  if(!groups.has(key))groups.set(key,[]);
  groups.get(key).push(item);
 }
 for(const group of groups.values()){
  const first=group[0],kind=first.target.kind,lateConflicts=[];let source,ready=[],recoverySource,writeStarted=false;
  const confirmed=(value,item)=>{
   if(kind!=='world')return equalState(value,item.after);
   if(mismatchedUid(value,item))return false;
   // For a representation-only edit the before state cannot prove a write.
   return sameWorldValues(value,item.after)&&(!sameWorldValues(item.before,item.after)||equalState(value,item.after));
  };
  const read=async(persisted=false)=>{
   const {world,avatar}=first.target;
   if(kind==='char')return host.readCharacter(avatar);
   if(kind!=='world')return persisted&&host.readPersonaPersisted?host.readPersonaPersisted(avatar):host.readPersona(avatar);
   if(persisted)return host.readWorldPersisted?host.readWorldPersisted(world):host.readWorld(world);
   return clone(await host.readWorld(world));
  };
  const state=(value,item,detach=false)=>kind==='world'?worldState(value?.entries?.[item.target.uid],value,detach):kind==='char'?charState(value,item.target.field):userState(value);
  try{
   source=await read();if(!source)throw Error('目标世界书/设定不存在');if(kind==='world'&&!source.entries)throw Error('世界书结构无效');
   const allocated=new Set(kind==='world'?Object.keys(source.entries):[]);let nextUid=0;
   for(const item of group){
    if(slice.due())await slice.pause();
    if(kind==='world'&&item.before===null&&item.target.uid==null){while(allocated.has(String(nextUid)))nextUid++;const uid=nextUid++;allocated.add(String(uid));item.target={...item.target,uid,id:targetId({...item.target,uid})};source.entries[uid]={uid,__reserved:true};}
    const current=kind==='world'&&source.entries[item.target.uid]?.__reserved?null:state(source,item,true);
    if(kind==='world'&&mismatchedUid(current,item)){await report(item,'conflict',{error:'条目 UID 与目标不符，已保留审核稿。'});continue;}
    if(item.intent&&confirmed(current,item)){
     recoverySource??=await read(true);const durable=state(recoverySource,item);
     if(confirmed(durable,item)){if(kind==='char')host.syncCharacter?.(first.target.avatar,recoverySource,[item]);await report(item,'applied',{recovered:true});continue;}
     if(equalState(current,item.after)&&equalState(durable,item.before)){item.cacheRetry=true;ready.push(item);continue;}
    }
    if(!equalState(current,item.before)){
     // Never change the contents of an uncertain write, or reuse an occupied UID.
     if(kind!=='world'||item.intent||!current||!item.before){
      const error=kind!=='world'?'目标在生成或审核期间已有其他修改，请重新读取后审核':
       item.intent?'目标与已有保存记录不符，请先核对原写入结果。':
       !current?'目标条目已不存在，未写入。':'新条目的 UID 已被占用，未覆盖原条目。';
      await report(item,'conflict',{error});continue;
     }
     const plan=planWorldMerge(item,current);
     if(plan.conflicts.length){await report(item,'conflict',{error:conflictMessage(plan)});continue;}
     item.before=plan.before;item.after=plan.after;
    }
    if(equalState(item.before,item.after)){await report(item,'skipped',{reason:'unchanged'});continue;}
    if(kind==='world'){item.before=current;if(source.entries[item.target.uid]?.__reserved)delete source.entries[item.target.uid];updateWorld(source,item);item.after=worldState(source.entries[item.target.uid],source);}
    ready.push(item);
   }
   if(!ready.length)continue;if(kind==='char')host.checkCharacterEditor?.(first.target.avatar,ready);
   await beforeWrite(ready,{scope,batchId});
   // Journalling yields; re-read once and merge targets into the newest book.
   // Other entries may have changed. A changed reviewed target is left alone.
   source=await read();const writable=[];
   // No asynchronous journal updates between the last read and dispatching
   // the book save. Otherwise a rejected sibling could stale the entire book.
   for(const item of ready){
    const current=state(source,item),unchanged=equalState(current,item.before);
    let error;
    if(kind==='world'&&mismatchedUid(current,item))error='保存前目标 UID 已变化，已保留审核稿。';
    else if(!unchanged&&!equalState(current,item.after)){
     const plan=kind==='world'&&current&&item.before&&!item.intent&&planWorldMerge(item,current);
     error=plan?.conflicts.length?conflictMessage(plan):'保存前目标发生变化，已保留该项等待重新审核';
    }else if(kind==='world'&&unchanged&&item.before?.raw&&
      (!sameRecord(current.raw,item.before.raw)||!sameRecord(current.original,item.before.original))){
     error='保存前该条目的其他属性发生变化，请重新审核';
    }
    if(error)lateConflicts.push({item,error});
    else writable.push(item);
   }
   ready=writable;if(!ready.length)continue;writeStarted=true;
   if(kind==='world'){for(const item of ready)updateWorld(source,item);await host.saveWorld(first.target.world,source);}
   else if(kind==='char'){host.checkCharacterEditor?.(first.target.avatar,ready);await host.saveCharacter(first.target.avatar,Object.fromEntries(ready.map(i=>[i.target.field,i.after.content])),ready);}
   else await host.savePersona(first.target.avatar,ready[0].after);
   const persisted=await read(true);
   for(const item of ready){
    const ok=confirmed(state(persisted,item),item);
    await report(item,ok?'applied':'unknown',ok?{}:{error:'持久化内容未匹配；请重试恢复同一批次'});
   }
   if(kind==='world')host.refreshWorld?.(first.target.world);
  }catch(error){
   const pending=ready.length?ready:group.filter(item=>!outcomes.some(o=>o.id===item.id));let persisted;
   if(writeStarted||pending.some(i=>i.intent))try{persisted=await read(true);}catch{}
   for(const item of pending){if(outcomes.some(o=>o.id===item.id))continue;const current=persisted===undefined?undefined:state(persisted,item);if(current!==undefined&&confirmed(current,item)){if(kind==='char')host.syncCharacter?.(first.target.avatar,persisted,[item]);await report(item,'applied',{recovered:true});}else await report(item,!writeStarted||(current!==undefined&&equalState(current,item.before))?'failed':'unknown',{error:String(error?.message||error)});}
  }finally{
   for(const {item,error} of lateConflicts)await report(item,'conflict',{error,...(!item.intent&&kind==='world'?{unwritten:true}:{})});
  }
 }
 return outcomes;
}
