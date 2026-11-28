import { sumRunStats } from './telemetry.js';

const MAX_RUNS=20,MAX_ENTRIES=60,MAX_PENDING_JOBS=4;
const short=(value,limit=240)=>typeof value==='string'?value.slice(0,limit):'';
const positive=value=>Number.isFinite(value)&&value>=0?value:null;
const localFields=['materialReads','materialCacheHits','materialReturnedChars','materialOmittedChars','draftRevisions'];
function combinedStats(records,archived){
    const values=[...(archived?[archived]:[]),...records.map(run=>run.stats||{})];
    const sum=sumRunStats(values);
    for(const key of localFields)sum[key]=values.reduce((n,value)=>n+(positive(value[key])||0),0);
    return sum;
}
function rowKey(event){
    const invocation=!event.invocationId||event.invocationId==='inv_root'?'root':String(event.invocationId);
    if(event.callId)return 'tool:'+invocation+':'+String(event.callId);
    if(event.type==='reply_saved')return 'reply';
    if(event.type.startsWith('model_')||event.type==='usage_updated')return 'model:'+invocation+':'+String(event.round||1)+':'+String(event.attempt||1);
    return short(event.id,180)||event.type+':'+String(event.at||0);
}
function cleanTarget(value){
    if(!value||typeof value.id!=='string')return null;
    return {id:short(value.id,220),title:short(value.title||value.id,160),...(value.action?{action:short(value.action,30)}:{})};
}
function trimRuns(data){
    while(data.runs.length>MAX_RUNS){const removed=data.runs.shift();data.archived=combinedStats([removed],data.archived);}
}
function storedHistory(value,scopeKey){
    if(value?.version!==1||value.scopeKey!==scopeKey)return {runs:[],archived:null,available:false};
    const runs=(Array.isArray(value.runs)?value.runs:[]).slice(-MAX_RUNS).map(run=>({...run,entries:(run.entries||[]).slice(-MAX_ENTRIES)}));
    for(const run of runs)if(['running','preparing'].includes(run.status)){
        run.status='interrupted';run.endedAt=run.lastAt||run.startedAt;run.stats={...run.stats,usagePartial:true};
        for(const entry of run.entries)if(['running','retrying'].includes(entry.status)){
            entry.status='interrupted';entry.endedAt=run.endedAt;entry.durationMs=Math.max(0,run.endedAt-entry.startedAt);
        }
    }
    return {runs,archived:value.archived||null,available:!!(runs.length||value.archived)};
}
const historicalUnknown=()=>({usagePartial:true,modelRequests:null,unknownReason:'historical_usage_unavailable',usageSource:'unavailable'});

/** A bounded UI journal. It has no prompt, tool arguments, result bodies or
 * model text; progress writes never clone the full business job. */
export class WorkActivity {
    constructor(storage,changed){
        this.storage=storage;this.changed=changed;this.chain=Promise.resolve();this.pending=new Map();this.generation=0;
        this.viewState={run:null,entries:[],stats:{},totals:{},recentRuns:[]};
    }
    open(job){
        if(job&&this.slot?.id===job.id&&this.slot.scopeKey===job.scope.chatKey)return this.opening;
        // A previous task's sidecar is best-effort; neither its reads nor writes
        // can hold up switching tasks or starting business work.
        this.flush().catch(()=>{});
        const generation=++this.generation,previous=this.slot;
        if(!job){this.slot=null;this.data=null;this.jobId=null;this.release(previous);this.refresh();return this.opening=Promise.resolve();}
        let slot=this.pending.get(job.id)||(this.writing?.id===job.id?this.writing:null);
        if(slot?.scopeKey!==job.scope.chatKey)slot=null;
        if(!slot)slot={id:job.id,scopeKey:job.scope.chatKey,hydrating:true,dirty:false,
            hadPriorRuns:job.messages?.some(message=>message.role==='assistant'&&message.content&&!message.incomplete)===true,
            data:{version:1,scopeKey:job.scope.chatKey,runs:[],archived:null}};
        this.slot=slot;this.data=slot.data;this.jobId=slot.id;this.release(previous);this.refresh();
        slot.ready??=this.hydrate(slot);
        this.opening=slot.ready.then(()=>{
            if(generation!==this.generation||this.slot!==slot)return;
            this.refresh();this.changed?.('activity');
        });
        return this.opening;
    }
    retained(slot){return this.slot===slot||this.pending.get(slot.id)===slot||this.writing===slot;}
    release(slot){
        // A storage-owned unresolved read may keep this small slot alive, but
        // switching away must not retain an evicted task's full journal too.
        if(slot&&!this.retained(slot)){slot.data.runs=[];slot.data.archived=null;slot.dirty=false;}
    }
    async hydrate(slot){
        try{
            const value=await this.storage.getWorkActivity?.(slot.id);
            if(!this.retained(slot))return;
            const history=storedHistory(value,slot.scopeKey);
            const local=slot.data,ids=new Set(local.runs.map(run=>run.id));
            // Keep live objects so run.activity and queued writes still point to
            // the latest local checkpoint after a late history read.
            local.runs=[...history.runs.filter(run=>!ids.has(run.id)),...local.runs];
            const archived=history.archived||(!history.available&&slot.hadPriorRuns?historicalUnknown():null);
            local.archived=local.archived?combinedStats([{stats:local.archived}],archived):archived;
            trimRuns(local);
            if(!history.available&&slot.hadPriorRuns){slot.dirty=true;this.enqueue(slot);}
        }catch(error){
            slot.readError='进度记录未读取：'+short(error?.message||String(error));
            if(slot.hadPriorRuns&&!slot.data.archived)slot.data.archived=historicalUnknown();
        }
        finally{
            slot.hydrating=false;
            if(slot.flushRequested&&this.retained(slot))this.flush().catch(()=>{});
            else if(slot.dirty&&this.slot===slot)this.schedule();
        }
    }
    begin(job,run){
        this.open(job).catch(()=>{});
        const record={id:run.id,phase:run.phase,batchId:run.batchId,sourceId:run.sourceId,status:'preparing',startedAt:Date.now(),entries:[],stats:{},local:{}};
        this.data.runs.push(record);run.activity=record;
        trimRuns(this.data);
        this.refresh();this.schedule();return record;
    }
    event(run,event={}){
        const record=run.activity;
        if(!record||!this.data?.runs.includes(record))return;
        const type=short(event.type,64);if(!type)return;
        const at=positive(event.at)??Date.now();record.lastAt=Math.max(record.lastAt||0,at);
        if(Number.isSafeInteger(event.round))record.round=event.round;
        if(Number.isSafeInteger(event.attempt))record.attempt=event.attempt;
        if(event.stats)record.stats={...event.stats,...record.local};
        if(type==='model_started'){
            record.status='running';
            for(const prior of record.entries)if(prior.kind==='model'&&prior.status==='retrying'&&prior.round===event.round&&prior.attempt<event.attempt){
                prior.status='failed';prior.endedAt??=at;prior.durationMs??=Math.max(0,prior.endedAt-prior.startedAt);
            }
        }
        if(type.startsWith('run_')){
            if(['run_completed','run_failed','run_cancelled'].includes(type))record.status={run_completed:'completed',run_failed:'failed',run_cancelled:'cancelled'}[type];
        }else if(type!=='usage_updated'){
            let id=rowKey(event);
            if(event.type.startsWith('model_')&&!Number.isSafeInteger(event.attempt)){
                const candidate=record.entries.find(value=>event.requestId&&value.requestId===event.requestId)
                    ||record.entries.findLast(value=>value.kind==='model'&&value.round===(event.round||1));
                if(candidate)id=candidate.id;
            }
            let entry=record.entries.find(value=>value.id===id);
            if(!entry){
                entry={id,kind:event.callId?'tool':type==='reply_saved'?'artifact':type.startsWith('model_')?'model':'status',startedAt:at,status:'running'};
                record.entries.push(entry);
                if(record.entries.length>MAX_ENTRIES)record.entries.splice(0,record.entries.length-MAX_ENTRIES);
            }
            if(event.toolName)entry.toolName=short(event.toolName,80);
            if(event.requestId)entry.requestId=short(event.requestId,240);
            if(Number.isSafeInteger(event.round))entry.round=event.round;
            if(Number.isSafeInteger(event.attempt))entry.attempt=event.attempt;
            if(event.summary)entry.summary=short(event.summary);
            if(event.errorCode)entry.error=short(event.errorCode,160);
            if(event.error)entry.error=short(event.error);
            if(Array.isArray(event.targets))entry.targets=event.targets.slice(0,60).map(cleanTarget).filter(Boolean);
            if(type.endsWith('_failed'))entry.status='failed';
            else if(type==='model_retry_scheduled')entry.status='retrying';
            else if(type.endsWith('_completed')||type==='reply_saved'){
                const status=event.resultStatus??entry.resultStatus;
                if(entry.status!=='failed')entry.status=['repair_required','revision_invalid','revision_conflict','read_required'].includes(status)?'repair_required':status==='blocked'?'blocked':'completed';
            }
            if(event.resultStatus)entry.resultStatus=short(event.resultStatus,60);
            if(['completed','failed','blocked','repair_required'].includes(entry.status)){
                entry.endedAt=at;entry.durationMs=positive(event.elapsedMs)??Math.max(0,at-entry.startedAt);
            }
        }
        this.refresh();this.schedule();this.changed?.('activity');
    }
    count(run,values){
        const record=run?.activity;if(!record||!this.data?.runs.includes(record))return;
        for(const [key,value] of Object.entries(values))if(localFields.includes(key)&&positive(value)!=null)record.local[key]=(record.local[key]||0)+value;
        record.stats={...record.stats,...record.local};this.refresh();this.schedule();this.changed?.('activity');
    }
    finish(run,status,stats){
        const record=run.activity;if(!record||!this.data?.runs.includes(record))return;
        record.status=status;record.endedAt=Date.now();
        record.stats={...(stats||record.stats),...record.local};
        record.stats.elapsedMs??=Math.max(0,record.endedAt-record.startedAt);
        for(const entry of record.entries)if(['running','retrying'].includes(entry.status)){
            entry.status=entry.status==='retrying'&&entry.endedAt!=null?'failed':status==='completed'?'completed':status;entry.endedAt??=record.endedAt;
            entry.durationMs=Math.max(0,entry.endedAt-entry.startedAt);
        }
        this.refresh();this.schedule();this.changed?.('activity');
    }
    refresh(){
        const runs=this.data?.runs||[],run=runs.at(-1)||null;
        Object.assign(this.viewState,{run,entries:run?.entries||[],stats:run?.stats||{},totals:combinedStats(runs,this.data?.archived),recentRuns:runs.slice().reverse(),revision:(this.viewState.revision||0)+1});
        const warning=[this.slot?.readError,this.slot?.writeError,this.queueWarning].filter(Boolean).join(' ');
        if(warning)this.viewState.persistenceError=warning;else delete this.viewState.persistenceError;
    }
    view(){return this.viewState;}
    enqueue(slot){
        if(!this.storage.putWorkActivity)return;
        this.pending.delete(slot.id);this.pending.set(slot.id,slot);
        if(this.pending.size>MAX_PENDING_JOBS){
            const oldest=this.pending.values().next().value;
            this.pending.delete(oldest.id);this.release(oldest);
            this.queueWarning='待保存的进度任务过多，较早任务的部分进度可能未保存。草案与审核不受影响。';
            this.refresh();this.changed?.('activity');
        }
    }
    schedule(){
        const slot=this.slot;if(!slot)return;
        slot.dirty=true;this.enqueue(slot);
        if(this.inFlight){slot.flushRequested=true;return;}
        if(!this.timer)this.timer=setTimeout(()=>{this.timer=null;this.flush().catch(()=>{});},750);
    }
    flush(){
        clearTimeout(this.timer);this.timer=null;
        for(const slot of this.pending.values())if(slot.hydrating)slot.flushRequested=true;
        if(this.inFlight)return this.inFlight;
        if(!this.storage.putWorkActivity||![...this.pending.values()].some(slot=>!slot.hydrating))return Promise.resolve();
        // One actual write, plus up to four latest task references. Snapshot only
        // when a write starts; pending events cannot queue obsolete clones.
        const operation=(async()=>{
            const failed=new Set();let firstError;
            for(;;){
                const slot=[...this.pending.values()].find(value=>!value.hydrating&&!failed.has(value.id));
                if(!slot)break;
                this.pending.delete(slot.id);this.writing=slot;slot.dirty=false;slot.flushRequested=false;
                try{
                    await this.storage.putWorkActivity(slot.id,structuredClone(slot.data));
                    if(slot.writeError){delete slot.writeError;if(this.slot===slot){this.refresh();this.changed?.('activity');}}
                }catch(error){
                    slot.writeError='进度记录未保存：'+short(error?.message||String(error));slot.dirty=true;
                    this.enqueue(slot);failed.add(slot.id);firstError??=error;
                    if(this.slot===slot){this.refresh();this.changed?.('activity');}
                }
            }
            if(firstError)throw firstError;
        })();
        this.inFlight=operation.finally(()=>{this.inFlight=null;this.writing=null;});
        this.chain=this.inFlight;return this.inFlight;
    }
}
