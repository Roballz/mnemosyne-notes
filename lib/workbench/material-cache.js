import { modelId, storedId } from './target-ids.js';
import { stableValue } from './targets.js';

const INLINE_LIMIT=40000,READ_LIMIT=100000,REPLY_LIMIT=200000;
const referenceKeys=['id','kind','world','uid','avatar','field','title'];
const stop=signal=>{if(signal?.aborted)throw new DOMException('已停止','AbortError');};
async function digest(value){
    if(!globalThis.crypto?.subtle)throw Error('工作台需要安全的材料版本校验能力');
    const bytes=new TextEncoder().encode(value);
    return Array.from(new Uint8Array(await crypto.subtle.digest('SHA-256',bytes)),b=>b.toString(16).padStart(2,'0')).join('');
}

/** Cache only prompt projections of freshly checked host values. Raw host
 * documents and write baselines remain with the controller, never in a stale
 * catalogue cache. A version is content + editable metadata + identity. */
export class MaterialCache {
    constructor(){this.rows=new Map();this.scopeKey='';}
    async capture(scopeKey,targets,{signal}={}){
        if(this.scopeKey!==scopeKey){this.rows.clear();this.scopeKey=scopeKey;}
        const active=new Set(),result=[];let deadline=performance.now()+12;
        for(const target of targets){
            stop(signal);
            if(performance.now()>=deadline){await new Promise(resolve=>setTimeout(resolve,0));stop(signal);deadline=performance.now()+12;}
            active.add(target.id);
            const content=String(target.content??''),metadataKey=stableValue(target.metadata||{});
            const identity=Object.fromEntries(referenceKeys.filter(key=>target[key]!==undefined).map(key=>[key,target[key]]));
            const identityKey=stableValue(identity),prior=this.rows.get(target.id);
            let value=prior?.content===content&&prior.metadataKey===metadataKey&&prior.identityKey===identityKey?prior:null;
            if(!value){
                const version=await digest(identityKey+'\n'+metadataKey+'\n'+content);
                value={identityKey,metadataKey,content,projection:{...identity,content,metadata:structuredClone(target.metadata||{}),version}};
                stop(signal);this.rows.set(target.id,value);
            }
            result.push(value.projection);
        }
        for(const id of this.rows.keys())if(!active.has(id))this.rows.delete(id);
        return result;
    }
}

export function promptMaterials(targets,{mode,phase,batch}={}){
    const totalChars=targets.reduce((sum,target)=>sum+target.content.length,0);
    // Planning has no read tool by design and must see all selected evidence.
    // Small tasks keep their established one-proposal/two-request fast path.
    if(!phase||phase==='discuss'||totalChars<=INLINE_LIMIT)return {inline:targets,catalog:'',omittedChars:0};
    const wanted=new Set((batch?.targets||[]).map(value=>String(value).trim()));
    const formal=[...wanted].filter(value=>/^[SPRE]-\d{3}$/.test(value));
    const inline=targets.filter(target=>target.kind!=='world'||mode==='archive'&&(
        [target.id,modelId(target.id),target.title,target.metadata?.comment].some(value=>wanted.has(value))
        ||formal.some(value=>target.content.includes(value))));
    const included=new Set(inline.map(target=>target.id));
    const rows=targets.slice().sort((a,b)=>a.id.localeCompare(b.id)).map(target=>({
        id:modelId(target.id),title:target.title,kind:target.kind,...(target.world?{world:target.world}:{}),version:target.version,
        chars:target.content.length,inline:included.has(target.id),
    }));
    const catalog='<workbench_material_catalog>\n'+JSON.stringify(rows)+'\n</workbench_material_catalog>\n'
        +'这是本次已授权材料目录。inline:false 的正文未发送；需要时调用 read_settings 读取所需字段或 offset/length 片段。'
        +'目录仅说明可读目标，不代表已经读过内容。不得根据未读取的正文猜测或提交整条替换；不改变目标权限。';
    return {inline,catalog,omittedChars:targets.filter(target=>!included.has(target.id)).reduce((sum,target)=>sum+target.content.length,0)};
}

export function readMaterials(args,{targets,allowed,reads=new Map()}={}){
    if(!Array.isArray(args.ids)||!args.ids.length||args.ids.length>60||new Set(args.ids).size!==args.ids.length)throw Error('一次读取 1–60 个不同的已选目标');
    const ids=args.ids.map(storedId);
    if(new Set(ids).size!==ids.length)throw Error('同一目标不能重复读取');
    const fields=args.fields??['content','metadata'];
    if(!Array.isArray(fields)||!fields.length||new Set(fields).size!==fields.length||fields.some(field=>!['content','metadata'].includes(field)))throw Error('读取字段仅支持 content 与 metadata');
    const offset=args.offset??0,length=args.length??READ_LIMIT;
    if(!Number.isSafeInteger(offset)||offset<0||!Number.isSafeInteger(length)||length<1||length>READ_LIMIT)throw Error('读取片段范围无效');
    const byId=targets instanceof Map?targets:new Map(targets.map(target=>[target.id,target]));
    // A rejected group never becomes an invisible cache hit on its next read.
    for(const id of ids)if(!byId.has(id)||!allowed?.has(id))throw Error('目标未选中：'+modelId(id));
    let hits=0,returnedChars=0;
    const pendingReads=[],includeContent=fields.includes('content'),includeMetadata=fields.includes('metadata'),fieldKey=fields.slice().sort();
    const values=ids.map((id,index)=>{
        const target=byId.get(id);if(!target||!allowed?.has(id))throw Error('目标未选中：'+modelId(id));
        const text=String(target.content??''),requestedEnd=Math.min(text.length,offset+length),version=target.version;
        const key=JSON.stringify([id,version,fieldKey,offset,length]),known=reads.get(key);
        const value={id,title:target.title,version,totalChars:text.length};
        // Versions alone are not proof that the model saw a body. A directory
        // includes versions too; only a read in this run can be reused.
        const priorVersion=args.versions?.[args.ids[index]]??args.versions?.[id]??args.versions?.[modelId(id)];
        if(known&&(priorVersion==null||priorVersion===version)){
            // A previous shared reply budget may have shortened this requested
            // range. A cache hit must retain that actual endpoint, not claim the
            // rest of the requested range was returned. Legacy true entries
            // predate the shared budget and covered the whole requested range.
            const end=Number.isSafeInteger(known.end)?Math.min(known.end,requestedEnd):requestedEnd;
            if(includeContent)Object.assign(value,{offset,truncated:end<text.length,nextOffset:end<text.length?end:null});
            hits++;return {...value,unchanged:true,reference:'沿用本次运行此前相同版本、字段及片段的读取结果。'};
        }
        if(includeMetadata)value.metadata=structuredClone(target.metadata||{});
        let end=requestedEnd;
        if(includeContent){
            const remaining=REPLY_LIMIT-returnedChars;
            if(remaining===0&&requestedEnd>offset)return {...value,offset,deferred:true,truncated:true,nextOffset:offset,
                reason:'本次回执正文总预算已用完，请后续从 nextOffset 读取此项。'};
            end=Math.min(requestedEnd,offset+remaining);
            Object.assign(value,{offset,content:text.slice(offset,end),truncated:end<text.length,nextOffset:end<text.length?end:null});
            returnedChars+=value.content.length;
        }
        pendingReads.push([key,{end}]);return value;
    });
    // Neither deferred bodies nor a response that failed while constructing a
    // later target can become an invisible "already delivered" cache entry.
    for(const [key,range] of pendingReads)reads.set(key,range);
    return {values,hits,returnedChars};
}
