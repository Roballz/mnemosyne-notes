export const DEFAULTS={key:[],keysecondary:[],comment:'',constant:false,vectorized:false,selective:true,selectiveLogic:0,addMemo:false,order:100,position:0,disable:false,ignoreBudget:false,excludeRecursion:false,preventRecursion:false,matchPersonaDescription:false,matchCharacterDescription:false,matchCharacterPersonality:false,matchCharacterDepthPrompt:false,matchScenario:false,matchCreatorNotes:false,delayUntilRecursion:0,probability:100,useProbability:true,depth:4,outletName:'',group:'',groupOverride:false,groupWeight:100,scanDepth:null,caseSensitive:null,matchWholeWords:null,useGroupScoring:null,automationId:'',role:0,sticky:null,cooldown:null,delay:null,triggers:[]};

// Compare the captured version, the reviewed draft and the current TT entry.
// Defaults are for comparison only. Never expand the template into a saved entry.
const labels={
    content:'正文',comment:'条目名称',key:'主关键词',keysecondary:'次关键词',constant:'灯号',
    position:'插入位置与角色',order:'顺序',depth:'深度',disable:'禁用状态',probability:'概率',
    triggers:'触发类型',excludeRecursion:'不可递归',preventRecursion:'防止进一步递归',
    delayUntilRecursion:'延迟递归',group:'分组',scanDepth:'扫描深度',outletName:'Outlet 名称',
};
// These pairs are edited as a unit. Mixing independently selected lamp flags
// can enable both lamps, or detach the role from its insertion position.
const groups=Object.keys(DEFAULTS).filter(k=>k!=='vectorized'&&k!=='role')
    .map(k=>k==='constant'?[k,'vectorized']:k==='position'?[k,'role']:[k]);
const equal=(a,b)=>Object.is(a,b)||(Array.isArray(a)&&Array.isArray(b)&&a.length===b.length&&a.every((v,i)=>v===b[i]));
function value(meta,key){
    const v=Object.hasOwn(meta,key)?meta[key]:DEFAULTS[key];
    if(key==='role'&&meta.position!==4&&v===null)return 0;
    if(key==='delayUntilRecursion'&&v===false)return 0;
    return v;
}
const equivalent=(a,b,keys)=>keys.every(k=>equal(value(a,k),value(b,k)));
const identical=(a,b,keys)=>keys.every(k=>Object.hasOwn(a,k)===Object.hasOwn(b,k)&&equal(a[k],b[k]));
export function sameWorldValues(left,right){
    if(!left||!right)return left===right;
    return left.content===right.content&&groups.every(keys=>equivalent(left.metadata||{},right.metadata||{},keys));
}
function take(dest,from,keys){
    for(const k of keys){
        if(Object.hasOwn(from,k))dest[k]=from[k];
        else delete dest[k];
    }
}
export function planWorldMerge(item,current){
    if(item.target.kind!=='world'||!item.before||!current)throw Error('原条目已不存在或目标不支持合并，审核稿已保留。');
    const base=item.before.metadata||{},live=current.metadata||{},review=item.after?.metadata||{};
    const conflicts=[],preserved=[],metadata={...live};
    if(current.content!==item.before.content)conflicts.push({key:'content',label:'正文'});
    for(const keys of groups){
        const key=keys[0],label=labels[key]||key;
        const hostChanged=!equivalent(base,live,keys);
        if(!item.after){
            if(hostChanged)conflicts.push({key,label,keys});
            continue;
        }
        if(identical(base,review,keys)){
            if(hostChanged)preserved.push(label);
            continue;
        }
        if(hostChanged){
            if(equivalent(review,live,keys))continue;
            conflicts.push({key,label,keys});
        }
        take(metadata,review,keys);
    }
    // A new before/after pair is only a preview until the user accepts it.
    const after=item.after?{...item.after,metadata}:null;
    return {before:current,after,conflicts,preserved};
}

export function conflictMessage(plan){
    return '世界书条目已变化（'+plan.conflicts.map(c=>c.label).join('、')+'）。请点「重新读取并合并」核对。';
}

export function resolveWorldMerge(plan,choices){
    const {before,after,conflicts}=plan;
    const next=after?{...after,metadata:{...after.metadata}}:null;
    for(const {key,keys,label} of conflicts){
        const choice=choices.get(key);
        if(choice==='draft')continue;
        if(!next||choice!=='host')throw Error('请先确认「'+label+'」如何处理');
        if(key==='content')next.content=before.content;
        else take(next.metadata,before.metadata,keys);
    }
    return {before,after:next};
}
