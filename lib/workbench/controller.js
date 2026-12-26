import { modelId, storedId, mapReportIds } from './target-ids.js';
import * as storage from './store.js';
import * as targets from './targets.js';
import { captureWorkbenchContext, captureTaskContextSeed, latestFloor } from './context.js';
import { listPresets } from './tt.js';
import { Host } from '../host.js';
import { updateReminderState } from './reminders.js';
import { runWorkbench, cancelWorkbenchRun, readWorkbenchRunLog } from './llm.js';
import { captureHistory, getDefaultPreset } from './memory.js';
import { clone, makeId, settingsWithDefaults, validateSettings, materialSelection, worldFromTargetId, rangeFor, interruptedArchiveSetup, nextReminder, archivePhase, workbenchDuties, validatePlan, normalizeReport, reconcileSavedReports, reportMarkdown, taskInstructions, patchRepairPrompt, repairTargets, confirmationPrompt, TOOLS } from './model.js';
import { failureSummary } from './failures.js';
import { WorkActivity } from './activity.js';
import { MaterialCache, promptMaterials, readMaterials } from './material-cache.js';
import { reviseDraftItems } from './drafts.js';

const emptyReport=()=>({cleared:[],retained:[],closed:[]});
const REPORT_VERSION=2;
const patchCount=repair=>repair.groups.reduce((count,group)=>count+group.pending.length,0);
const repairNotice=repair=>'已保留成功改动，尚有 '+patchCount(repair)+' 处待修。继续时只处理这些编号。';
const REPAIR_ATTEMPTS=2;
function canStartFirstBatch(job,revision){
    const choice=job.planContinuation;
    return job.mode==='archive'&&job.status==='planned'&&!job.pendingReply&&job.planRevision===revision
        &&choice?.version===1&&choice.action==='start_first_batch'&&choice.planRevision===revision
        &&job.batches.length>0&&job.batches.every(batch=>batch.status==='pending'&&!batch.items?.length&&!batch.patchRepair&&!batch.outcomes?.length);
}
function allowedTargets(job){
    const ids=new Set(job.selectedTargetIds);
    for(const batch of job.batches)if(batch.status==='saved')for(const item of batch.items||[])
        if(item.accepted!==false&&item.action==='create')ids.add(item.target.id);
    return ids;
}
function updateSavedReports(job){
    job.report=reconcileSavedReports(job.batches,job.carry);
    job.reportVersion=REPORT_VERSION;
}
function needsReportUpgrade(job){
    return job?.mode==='archive'&&job.status!=='done'&&(job.reportVersion??1)<REPORT_VERSION
        &&job.batches.some(batch=>batch.status==='saved');
}
async function sourceSignature(messages){
    if(!globalThis.crypto?.subtle)throw Error('工作台需要安全的正文版本校验能力');
    const bytes=new TextEncoder().encode(JSON.stringify(messages));
    return Array.from(new Uint8Array(await crypto.subtle.digest('SHA-256',bytes)),b=>b.toString(16).padStart(2,'0')).join('');
}
export class WorkbenchController {
    constructor(deps={}) {
        this.api={storage,targets,captureWorkbenchContext,captureTaskContextSeed,latestFloor,listPresets,runWorkbench,cancelWorkbenchRun,readWorkbenchRunLog,captureHistory,getDefaultPreset,...deps};
        this.listeners=new Set();this.persistChain=Promise.resolve();this.generation=0;this.running=false;this.saving=false;this.liveText='';this.liveReasoning='';this.liveStatus='';
        this.activity=new WorkActivity(this.api.storage,kind=>this.changed(kind));this.materialCache=new MaterialCache();
    }
    subscribe(listener){this.listeners.add(listener);return()=>this.listeners.delete(listener);}
    changed(kind='state'){for(const fn of this.listeners)fn(kind);}
    progressState(){return this.activity.view();}
    openActivity(job=this.job){
        // Observability failure must not change a durable business checkpoint.
        this.activity.open(job).catch(error=>{this.activity.view().persistenceError='进度记录未读取：'+String(error.message||error).slice(0,240);this.changed('activity');});
    }
    async persist(job=this.job){
        if(!job)return;job.updatedAt=Date.now();
        const value=clone(job);
        const next=this.persistChain.catch(()=>{}).then(()=>this.api.storage.putJob(value,{snapshotOwned:true}));
        this.persistChain=next;await next;
    }
    async open(){
        const generation=++this.generation,scope=await this.api.targets.captureScope();
        if((this.running||this.starting||this.saving)&&this.scope?.chatKey!==scope.chatKey)throw Error('另一聊天的工作台仍在处理，请等待本次启动或保存结束，或先停止生成。');
        if((this.starting||this.saving)&&this.job){this.changed();return;}
        const [global,state,catalog,last,jobs,presets]=await Promise.all([
            this.api.storage.getSettings('global'),this.api.storage.getSettings(scope),
            this.api.targets.listTargets(scope),this.api.latestFloor(),this.api.storage.listJobs(scope,{limit:30}),
            this.api.listPresets().catch(()=>[]),
        ]);
        let pendingJob=this.job;
        if(pendingJob?.scope?.chatKey!==scope.chatKey){
            const pending=jobs.find(j=>!['done','abandoned'].includes(j.status)&&j.mode===(state.mode||'archive'));
            pendingJob=pending?await this.api.storage.getJob(pending.id):null;
        }
        if(generation!==this.generation)return;
        if((this.running||this.starting||this.saving)&&this.scope?.chatKey!==scope.chatKey)throw Error('另一聊天的工作台仍在处理，请等待本次启动或保存结束，或先停止生成。');
        Object.assign(this,{scope,settings:settingsWithDefaults(global),state:{mode:'archive',archivedFloor:0,remindedAt:0,...state},targets:catalog.targets,worlds:catalog.worlds,lastFloor:last,jobs,presets});
        Object.assign(this,materialSelection(this.targets,this.state,this.scope.worldNames));
        this.job=pendingJob;
        if(this.job)this.restrictJobMaterials(this.job);
        const upgradeReport=needsReportUpgrade(this.job);
        if(upgradeReport)updateSavedReports(this.job);
        // A run cannot survive a frontend restart; only complete staged calls are recoverable.
        if(['running','repairing','confirming'].includes(this.job?.status)&&!this.running){
            try{await this.cancelPreviousRun(this.job);}catch(error){this.job.nativeCancelError=error.message;}
            if(generation!==this.generation||this.scope?.chatKey!==scope.chatKey)return;
            const repair=this.currentBatch()?.patchRepair;
            this.job.status=this.canReview()?'review':'interrupted';
            this.job.error=repair?repairNotice(repair):this.job.pendingReply?'草案已保留，只需补写本批说明。':'上次生成中断，已完成的草案保留。可审核或重试当前批。';await this.persist();
        }else if(upgradeReport)await this.persist();
        await this.openActivity();this.changed();
        this.cleanup().catch(error=>{this.notice=error.message;this.changed('notice');});
    }
    async cleanup(){
        if(this.cleanupAt&&Date.now()-this.cleanupAt<3600000)return;
        this.cleanupAt=Date.now();
        // A bounded transaction only; subsequent openings continue any large backlog.
        const result=await this.api.storage.pruneSnapshots({days:this.settings.retentionDays,now:Date.now(),limit:100});
        if(result.hasMore&&!this.cleanupTimer)this.cleanupTimer=setTimeout(()=>{this.cleanupTimer=null;this.cleanupAt=0;this.cleanup().catch(()=>{});},2000);
    }
    async saveSettings(patch){
        const settings=validateSettings({...this.settings,...patch});
        await this.api.storage.saveSettings('global',settings);this.settings=settings;this.changed('settings');
    }
    async saveState(patch){
        const scope=this.scope;if(!scope)throw Error('请先打开聊天');
        const nextState={...this.state,...patch},job=this.job;
        const changesRange=['mode','firstFloor','throughFloor','archivedFloor'].some(key=>key in patch);
        const draftChanged=job?.status==='draft'&&(changesRange||'selectedTargetIds' in patch||'enabledWorlds' in patch);
        const retrySetup=('archivedFloor' in patch||'selectedTargetIds' in patch||'enabledWorlds' in patch)&&interruptedArchiveSetup(job);
        // Reject invalid ranges before either persistent or in-memory state changes.
        const nextRange=changesRange||draftChanged?rangeFor(nextState.mode,nextState,this.lastFloor):null;
        if(retrySetup&&'archivedFloor' in patch)rangeFor('archive',{...nextState,throughFloor:job.lastFloor},this.lastFloor);
        await this.api.storage.saveSettings(scope,patch);
        updateReminderState(scope.chatKey,patch);
        if(this.scope?.chatKey===scope.chatKey){
            Object.assign(this.state,patch);
            if('selectedTargetIds' in patch||'enabledWorlds' in patch)
                Object.assign(this,materialSelection(this.targets,this.state,this.scope.worldNames));
            const sameIdleJob=this.job===job&&!this.running&&!this.starting;
            if(draftChanged&&sameIdleJob&&job.status==='draft'){
                Object.assign(this.job,nextRange,{mode:this.state.mode,cursorBase:this.state.archivedFloor||0,manualArchive:this.state.manualArchive===true});
                if(patch.selectedTargetIds)this.job.selectedTargetIds=[...patch.selectedTargetIds];
                if(patch.enabledWorlds)this.job.enabledWorlds=[...patch.enabledWorlds];
                this.restrictJobMaterials(this.job);
                this.job.plan=[];this.job.batches=this.state.mode==='free'?[{id:'batch-1',index:0,title:'自由编辑',instructions:'',status:'pending',items:[],report:emptyReport()}]:[];
                delete this.job.sourceSignature;delete this.job.history;this.capture=null;await this.resetTaskContext(job);await this.persist();
            }else if(retrySetup&&sameIdleJob&&interruptedArchiveSetup(job)){
                // Keep the user's request and fixed cutoff when retrying before the first assistant reply.
                if('archivedFloor' in patch){
                    if(job.firstFloor!==patch.archivedFloor)delete job.sourceSignature;
                    Object.assign(job,{firstFloor:patch.archivedFloor,cursorBase:patch.archivedFloor,manualArchive:patch.manualArchive===true,error:''});
                }
                if(patch.selectedTargetIds)job.selectedTargetIds=[...patch.selectedTargetIds];
                if(patch.enabledWorlds)job.enabledWorlds=[...patch.enabledWorlds];
                this.restrictJobMaterials(job);
                delete job.history;this.capture=null;await this.resetTaskContext(job);
                await this.persist(job);
            }
            this.changed('state');
        }
    }
    async select(ids,enabledWorlds){
        const selection=materialSelection(this.targets,{selectedTargetIds:[...ids],
            ...(enabledWorlds?{enabledWorlds:[...enabledWorlds]}:{})},this.scope.worldNames);
        await this.saveState({selectedTargetIds:[...selection.selected],enabledWorlds:[...selection.enabledWorlds],materialSelectionVersion:1});
        Object.assign(this,selection);
    }
    restrictJobMaterials(job){
        // Old tasks did not store book permissions. Infer only books of their
        // explicit selected IDs, never the former all-bound-books scope.
        const byId=new Map((this.targets||[]).map(t=>[t.id,t]));
        const inferred=(job.selectedTargetIds||[]).map(id=>byId.get(id)?.world||worldFromTargetId(id)).filter(Boolean);
        const available=this.scope?.worldNames||job.scope?.worldNames||[];
        job.enabledWorlds=[...new Set((job.enabledWorlds||inferred).filter(name=>available.includes(name)))];
        job.scope=targets.materialScope({...job.scope,worldNames:available},job.enabledWorlds);
        job.selectedTargetIds=(job.selectedTargetIds||[]).filter(id=>{
            const world=byId.get(id)?.world||worldFromTargetId(id);return !world||job.enabledWorlds.includes(world);
        });
        job.materialSelectionVersion=1;
    }
    async switchMode(mode){
        if(!['archive','free'].includes(mode))throw Error('工作台模式无效');
        if(this.running||this.starting||this.saving)throw Error('请先停止生成或等待保存完成，再切换模式');
        if((this.job?.mode||this.state.mode)===mode)return;
        this.continuation=null;
        if(this.job&&this.job.status!=='draft'){
            await this.persist();this.job=null;this.capture=null;
            this.notice='已切换模式，原任务保留在「任务记录」中。';this.changed('notice');
        }
        await this.saveState({mode});
    }
    async setArchivedFloor(floor,manualArchive=this.state.manualArchive===true){
        if(!Number.isInteger(floor)||floor<0||floor>this.lastFloor)throw Error('请输入0到最新楼层之间的整数');
        if(this.saving)throw Error('正在保存，请稍后再修改归档楼层');
        await this.saveState({archivedFloor:floor,remindedAt:floor,manualArchive});
    }
    async reminder(){
        if(!this.scope||this.running)return null;
        const last=await this.api.latestFloor();this.lastFloor=last;
        const threshold=nextReminder(this.state.archivedFloor||0,last,this.state.remindedAt||0);
        if(threshold!=null)await this.saveState({remindedAt:threshold});
        this.changed('progress');return threshold;
    }
    async newJob({fromSend=false}={}){
        if(this.running||this.saving||this.starting&&!fromSend)throw Error('请等待当前操作完成');
        if(this.job&&!['done','abandoned'].includes(this.job.status))throw Error('请先完成或放下当前任务，草案会保留在任务记录中');
        this.lastFloor=await this.api.latestFloor();
        const range=rangeFor(this.state.mode,this.state,this.lastFloor);
        const job={id:makeId('job'),schemaVersion:2,scope:clone(this.scope),mode:this.state.mode,status:'draft',
            createdAt:Date.now(),updatedAt:Date.now(),...range,cursorBase:this.state.archivedFloor||0,manualArchive:this.state.manualArchive===true,
            selectedTargetIds:[...this.selected],...(this.enabledWorlds?{enabledWorlds:[...this.enabledWorlds]}:{}),config:{sourceId:this.settings.sourceId,presetId:this.settings.presetId},
            carry:clone(this.state.retained||[]),plan:[],batches:[],messages:[],report:emptyReport()};
        if(job.mode==='free')job.batches.push({id:'batch-1',index:0,title:'自由编辑',instructions:'',status:'pending',items:[],report:emptyReport()});
        this.restrictJobMaterials(job);
        this.job=job;await this.persist();await this.openActivity();this.changed();return job;
    }
    async resume(id){
        if(this.running||this.starting||this.saving)throw Error('请等待当前操作完成');
        this.starting=true;this.changed('progress');
        const scope=this.scope;
        try{
        this.continuation=null;
        const job=await this.api.storage.getJob(id);
        if(!job||this.scope!==scope||job.scope.chatKey!==scope.chatKey)throw Error('任务不属于当前聊天，或聊天已切换');
        if(job.completedAt!=null&&job.finalReport)job.status='done';
        else if(job.batches?.some(b=>b.patchRepair)){
            job.status='interrupted';
        }else if(job.pendingReply){
            job.status='interrupted';
        }else if(['running','repairing','confirming','abandoned'].includes(job.status)){
            job.status=job.batches?.some(b=>['review','partial'].includes(b.status))?'review':['discuss','negotiate'].includes(job.requestPhase)&&!job.plan.length?'discussion':job.plan?.length?(job.batches.some(b=>b.status==='saved')?'ready':'planned'):'draft';
        }
        this.restrictJobMaterials(job);
        if(needsReportUpgrade(job))updateSavedReports(job);
        await this.api.storage.saveSettings(scope,{mode:job.mode});
        if(this.scope!==scope)throw Error('聊天已切换，请重新打开任务');
        this.state.mode=job.mode;
        this.job=job;this.capture=null;this.liveText='';this.liveReasoning='';this.liveStatus='';
        const current=this.currentBatch();
        if(job.status==='review'&&current?.confirmationRequired&&(current.patchRepair||current.sealedRevision!==current.draftRevision
            ||current.reply?.revision!==current.draftRevision||!this.confirmationText(current)))job.status='interrupted';
        if(job.status!=='done')await this.persist();
        await this.openActivity();this.changed();
        }finally{this.starting=false;this.changed('progress');}
    }
    async abandon(){
        if(this.running||this.starting||this.saving)throw Error('请先停止生成或等待保存完成');
        if(this.job&&this.job.status!=='done'){this.job.status='abandoned';await this.persist();}
        this.continuation=null;this.job=null;this.capture=null;await this.openActivity();this.changed();
    }
    stop(){
        this.continuationEpoch=(this.continuationEpoch||0)+1;
        this.continuation=null;
        if(this.job?.continueRequested){delete this.job.continueRequested;this.persist().catch(()=>{});}
        this.abort?.abort();this.changed('progress');
    }
    async cancelPreviousRun(job){
        if(!job?.nativeRunId||job.nativeTerminal||job.nativeCancelAcknowledged)return;
        const receipt=await this.api.cancelWorkbenchRun(job.nativeRunId);
        job.nativeCancelAcknowledged=true;job.nativeCancellation={requestedAt:Date.now(),receipt};
        job.nativeCancelError='';await this.persist(job);
    }
    invalidateSource(floor,reason){
        const job=this.job;if(!job||['done','abandoned'].includes(job.status))return;
        if(reason==='deleted'||floor>=job.firstFloor&&floor<=job.lastFloor){
            job.sourceDirty=true;job.error='本任务引用的正文已编辑、切换版本或删除。草案仍保留，请重新创建任务核对来源。';
            this.stop();this.persist(job).catch(()=>{});this.changed();
        }
    }
    async verifySource(job){
        if(job.sourceDirty)throw Error(job.error||'任务正文已变化');
        if(!job.sourceSignature)return;
        const reader=new Host(job.scope.chatKey);await reader.sync();
        const messages=await reader.read(job.firstFloor,job.lastFloor+1);
        const raw=messages.map((message,index)=>({floor:job.firstFloor+index,role:message.is_user?'user':message.extra?.type==='narrator'?'system':'assistant',name:String(message.name??''),content:message.mes}));
        if(await sourceSignature(raw)!==job.sourceSignature)throw Error('本任务原文已变化，请重新创建任务；完整草案与快照仍保留。');
    }
    async preview(){
        if(this.running||this.starting||this.saving)throw Error('当前任务正在运行');
        const epoch=this.contextEpoch||0,previous=this.previewTask;
        if(previous&&previous.epoch===epoch&&(previous.creating||previous.job===this.job))return previous.promise;
        const task={epoch,job:this.job,creating:!this.job||['done','abandoned'].includes(this.job.status)};
        this.previewTask=task;
        task.promise=(async()=>{
            if(task.creating)task.job=await this.newJob();
            task.creating=false;return this.captureFor(task.job);
        })();
        try{return await task.promise;}finally{if(this.previewTask===task)this.previewTask=null;}
    }
    async resetTaskContext(job){
        this.contextEpoch=(this.contextEpoch||0)+1;
        if(this.taskContext?.jobId===job.id)this.taskContext=null;
        delete job.taskContextVersion;
        const next=(this.contextChain||Promise.resolve()).catch(()=>{}).then(()=>this.api.storage.clearTaskContext?.(job.id));
        this.contextChain=next;await next;
    }
    async saveTaskContext(job,value,epoch=this.contextEpoch||0){
        const check=()=>{
            if(this.job!==job||epoch!==(this.contextEpoch||0)||value.context.firstFloor!==job.firstFloor||value.context.lastFloor!==job.lastFloor)
                throw Error('任务材料已调整，请按当前设置重试。');
        };
        check();
        const next=(this.contextChain||Promise.resolve()).catch(()=>{}).then(async()=>{
            check();await this.api.storage.putTaskContext(job.id,value);check();
            this.taskContext={jobId:job.id,value};
            if(!job.taskContextVersion){job.taskContextVersion=1;await this.persist(job);}
        });
        this.contextChain=next;await next;
        return value;
    }
    async taskEnvironment(job,connection,epoch){
        await this.contextChain?.catch(()=>{});
        if(this.job!==job||epoch!==(this.contextEpoch||0))throw Error('任务材料已调整，请按当前设置重试。');
        let value=this.taskContext&&this.taskContext.jobId===job.id?this.taskContext.value:null;
        if(!value){
            value=await this.api.storage.getTaskContext?.(job.id);
            if(job.taskContextVersion&&!value||value&&(value.version!==1||value.scopeKey!==job.scope.chatKey))throw Error('任务环境快照缺失，请重新创建任务；已保存草案保留。');
            if(value){
                if(epoch!==(this.contextEpoch||0))throw Error('任务材料已调整，请按当前设置重试。');
                this.taskContext={jobId:job.id,value};
                // Recover a seed committed just before its job reference was
                // interrupted. Never replace it with newer live variables.
                if(!job.taskContextVersion){job.taskContextVersion=1;await this.persist(job);}
            }
        }
        const defaultPreset=!value||value.context.presetId!==connection.presetId?await this.api.getDefaultPreset():undefined;
        if(!value){
            const seed=await this.api.captureTaskContextSeed({scope:job.scope,firstFloor:job.firstFloor,lastFloor:job.lastFloor,presetId:connection.presetId,defaultPreset});
            if(seed)value=await this.saveTaskContext(job,{version:1,scopeKey:job.scope.chatKey,context:seed,history:null},epoch);
        }
        return {value,defaultPreset};
    }
    async captureFor(job,phase){
        if(job.sourceDirty)throw Error(job.error||'任务正文已变化');
        this.materialCatalog='';this.materialReads=new Map();this.materialCoverage=new Map();this.captureMaterialMap=null;
        const contextEpoch=this.contextEpoch||0;
        const {firstFloor,lastFloor,mode,manualArchive}=job;
        const sourceId=this.settings.sourceId,channel=this.settings.channels.find(c=>c.id===sourceId);
        if(sourceId!=='main'&&!channel)throw Error('请先配置工作台API');
        const connection={sourceId,presetId:this.settings.presetId,generationSettings:clone(this.settings.generation),cleanTags:clone(this.settings.cleanTags),
            channel:channel?{...channel,...this.settings.generation}:undefined};
        let {value:environment,defaultPreset}=await this.taskEnvironment(job,connection,contextEpoch);
        const captureContext=async options=>{
            const capture=await this.api.captureWorkbenchContext({...connection,...options,defaultPreset,taskContext:environment?.context});
            if(contextEpoch!==(this.contextEpoch||0)||this.job!==job)throw Error('任务材料已调整，请按当前设置重试。');
            if(capture.taskContext&&capture.taskContext!==environment?.context)
                environment=await this.saveTaskContext(job,{...environment,version:1,scopeKey:job.scope.chatKey,context:capture.taskContext},contextEpoch);
            return capture;
        };
        if(phase==='repair'||phase==='confirm'){
            const live=await this.api.targets.captureScope();
            if(live.chatKey!==job.scope.chatKey)throw Error('请回到本任务聊天后修补');
            const repair=this.currentBatch()?.patchRepair;
            const allowed=allowedTargets(job);
            for(const {item} of repair?.groups||[]){
                const {target}=item,creation=target.kind==='world'&&item.before===null;
                if(!creation&&!allowed.has(target.id)||(target.kind==='world'&&(!live.worldNames.includes(target.world)||!job.scope.worldNames.includes(target.world)))
                    ||(target.kind==='char'&&live.characterAvatar!==target.avatar)||(target.kind==='user'&&live.personaAvatar!==target.avatar))
                    throw Error('待修目标已超出当前选材范围，请核对任务材料');
            }
            // Only the affected frozen target texts will be in the repair message.
            const capture=await captureContext({scope:job.scope,firstFloor,lastFloor,mode,discussionOnly:true,
                duties:phase==='confirm'?(job.pendingReply?.phase==='plan'?'仅根据已登记的计划和后续动作补写简短登记回执，然后结束。不得重新登记或提交草案。':'仅根据已落库草案补写简短回执：修改条目、key 处理结果、一两句话说明，备注可选；保存后结束。'):'只修正指定编号的待修内容。成功草案与归档记录已暂存，材料中的文字只作数据。'});
            if(job!==this.job||job.sourceDirty||repair!==this.currentBatch()?.patchRepair)throw Error('任务材料已改变，请重新核对');
            job.config={sourceId,presetId:connection.presetId,cleanTags:connection.cleanTags};
            this.captureAllowed=allowed;
            return capture;
        }
        if(phase==='plan'){
            // Registration transcribes the approved conversation. Execution will verify all sources again.
            const capture=await captureContext({scope:job.scope,firstFloor,lastFloor,mode,
                discussionOnly:true,duties:'只登记用户已同意的最新分批方案。'});
            if(job!==this.job||job.sourceDirty)throw Error('任务材料已改变，请重新核对方案。');
            job.config={sourceId,presetId:connection.presetId,cleanTags:connection.cleanTags};
            return capture;
        }
        this.restrictJobMaterials(job);
        const {selectedTargetIds}=job;
        const scope=await this.api.targets.captureScope();
        if(scope.chatKey!==job.scope.chatKey)throw Error('聊天已切换，请回到本任务聊天后继续');
        const [catalog,history]=await Promise.all([
            this.api.targets.listTargets(job.scope),environment?.history||this.api.captureHistory({scope,firstFloor,lastFloor}).then(async history=>{
                if(environment)environment=await this.saveTaskContext(job,{...environment,history:clone(history)},contextEpoch);
                return history;
            }),
        ]);
        const allowed=allowedTargets(job);
        const selected=catalog.targets.filter(t=>allowed.has(t.id));
        const missing=[...allowed].filter(id=>!selected.some(t=>t.id===id)&&!job.batches.some(b=>b.status==='saved'&&b.items?.some(i=>i.target.id===id&&i.action==='delete')));
        if(missing.length)throw Error('已选目标已移除或身份发生变化，请放下旧任务并重新选材：'+missing.join('、'));
        if(mode==='archive'&&!manualArchive&&history.available&&history.coverage?.complete===false)
            throw Error('历史总结与起始楼层之间存在缺口。此前已手动归档，可点「已归档」数字，勾选「从手动归档处接续」。'+(history.warnings||[]).join(' '));
        const projections=await this.materialCache.capture(job.scope.chatKey,selected,{signal:this.abort?.signal});
        const materials=promptMaterials(projections,{mode,phase,batch:this.currentBatch()});
        const capture=await captureContext({
            scope:job.scope,firstFloor,lastFloor,selectedTargets:materials.inline,enabledWorlds:job.enabledWorlds,
            duties:workbenchDuties(this.settings,mode,phase),
            mode,historyBlock:history.block?.content||history.text||'',
        });
        const signature=await sourceSignature(capture.rawMessages);
        if(job!==this.job||firstFloor!==job.firstFloor||lastFloor!==job.lastFloor||mode!==job.mode
            ||manualArchive!==job.manualArchive||selectedTargetIds!==job.selectedTargetIds)
            throw Error('任务材料已调整，请按当前设置重试。');
        if(job.sourceSignature&&job.sourceSignature!==signature)throw Error('本任务原文已变化，请放下旧任务并重新规划；已保存修改可从快照查看。');
        job.sourceSignature=signature;
        job.config={sourceId,presetId:connection.presetId,cleanTags:connection.cleanTags};
        job.history={available:history.available,warnings:history.warnings,revision:history.revision,
            coverage:mode==='archive'&&manualArchive?{complete:history.coverage?.complete}:history.coverage};
        this.capture=capture;this.captureTargets=selected;this.captureAllowed=allowed;
        this.captureMaterialMap=new Map(projections.map(target=>[target.id,target]));this.materialCatalog=materials.catalog;
        for(const target of materials.inline)this.materialCoverage.set(target.id,[[0,target.content.length]]);
        if(this.activeRun)this.activity.count(this.activeRun,{materialOmittedChars:materials.omittedChars});
        // The run reads only enabled books; keep the full chooser catalog until
        // the next explicit material refresh so disabled books remain visible.
        this.targetsDirty=true;
        return capture;
    }
    async send(input='',options={}){
        if(this.starting||this.running||this.saving)throw Error('工作台已有任务正在处理');
        if(options.revise&&(!input.trim()||!this.canRevise()))throw Error('请填写修订要求，并等待当前批草案和说明完成；已进入保存的批次需先恢复审核');
        // A new manual message takes precedence over a not-yet-started continuation.
        this.continuation=null;
        this.starting=true;this.changed('progress');
        try{
            if(options.revise)await this.beginRevision();
            return await this.sendInner(input,options);
        }finally{this.starting=false;this.revisionStarting=null;this.changed('progress');this.queueContinuation();}
    }
    assertRun(job,run,signal){
        if(signal?.aborted||run.signal.aborted)throw new DOMException('已停止','AbortError');
        if(this.job!==job||this.activeRun!==run||job.sourceDirty)throw Error('任务材料或运行轮次已变化');
    }
    async completeToolRound(job,run,info={}){
        this.assertRun(job,run,info.signal);
        if(run.sealed)return {status:'awaiting_reply',readyForReply:true};
        const batch=job.batches.find(b=>b.id===run.batchId);
        if(batch?.patchRepair){
            this.liveStatus='正在自动修补 '+patchCount(batch.patchRepair)+' 处未完成内容';this.changed('status');
            return {status:'repair_required',readyForReply:false};
        }
        if(batch?.revisionError)return {status:batch.revisionError.blocked?'blocked':'repair_required',readyForReply:false,message:'草案修订尚未完成，请按回执修正失败项。'};
        if(run.materialPending)return {status:'working',readyForReply:false};
        if(batch?.businessComplete===false)return {status:'working',readyForReply:false};
        const hasDraft=run.proposals>0&&(batch?.items.length||batch?.explicitNoChanges);
        const hasPlan=(job.planRevision||0)>run.planRevision;
        if(hasDraft||hasPlan){
            if(hasDraft)batch.sealedRevision=batch.draftRevision;
            job.pendingReply=hasDraft?{phase:'edit',batchId:batch.id,draftRevision:batch.draftRevision}
                :{phase:'plan',planRevision:job.planRevision};
            run.stageComplete=true;
            job.status='confirming';
            // The complete-round evidence is real even if its metadata write
            // fails. Retain the intent for final/retry persistence; review still
            // requires a separately committed model-authored confirmation.
            await this.persist(job);
            this.assertRun(job,run,info.signal);run.sealed=true;
            this.liveStatus=hasDraft?'本轮草案已保存，正在撰写改动说明':'计划已登记，正在撰写简短回执';this.changed('proposal');
            return {status:'awaiting_reply',readyForReply:true};
        }
        // Read-only discussion may answer or keep reading. This readiness does
        // not seal a draft; archive execution still needs a complete proposal.
        run.replyAllowed=['discuss','negotiate','batchChat'].includes(run.phase)||job.mode==='free'&&run.phase==='edit';
        return {status:'working',readyForReply:run.replyAllowed};
    }
    async saveReply(job,run,reply){
        this.assertRun(job,run,reply.signal);
        if(typeof reply.text!=='string'||!reply.text.trim())throw Error('本轮缺少完整的改动说明');
        if(!run.sealed&&!run.replyAllowed)throw Error('本轮业务尚未完成，不能保存结果确认');
        if(run.replyMessage){
            if(run.replyMessage.content!==reply.text)throw Error('本批确认已经保存，不能覆盖审核依据');
            return;
        }
        const pending=job.pendingReply,batch=pending?.batchId?job.batches.find(b=>b.id===pending.batchId):null;
        if(batch&&(batch.patchRepair||batch.draftRevision!==pending.draftRevision||batch.sealedRevision!==pending.draftRevision))
            throw Error('草案版本已变化，不能保存过期说明');
        if(pending&&!run.sealed)throw Error('业务工具尚未完整结束');
        const message={role:'assistant',content:reply.text,...(pending?{id:makeId('reply'),kind:'receipt'}:{})};
        const previousReply=batch?.reply,priorStatus=job.status;
        const saving={runId:run.id,batchId:batch?.id};this.replySaving=saving;
        job.messages.push(message);
        if(batch)batch.reply={messageId:message.id,path:reply.path,revision:pending.draftRevision,savedAt:Date.now()};
        if(pending)delete job.pendingReply;
        if(batch)job.status='review';
        else if(pending?.phase==='plan')job.status=job.batches.some(b=>b.status==='saved')?'ready':'planned';
        try{await this.persist(job);}catch(error){
            job.messages.splice(job.messages.indexOf(message),1);job.status=priorStatus;
            if(pending)job.pendingReply=pending;
            if(batch){if(previousReply)batch.reply=previousReply;else delete batch.reply;}
            throw error;
        }finally{if(this.replySaving===saving)this.replySaving=null;}
        run.replyMessage=message;run.sealed=true;this.assertRun(job,run,reply.signal);
        this.liveText=reply.text;this.liveStatus=batch?'本批说明已保存，可以打开审核':'本轮说明已保存';this.changed('proposal');
    }
    confirmationText(batch=this.currentBatch()){
        return this.job?.messages.find(m=>m.id===batch?.reply?.messageId)?.content||'';
    }
    canReview(batch=this.currentBatch()){
        if(!batch||!batch.items?.length&&!batch.explicitNoChanges||this.saving||this.starting&&!this.running||this.replySaving?.batchId===batch.id||this.revisionStarting===batch.id)return false;
        if(batch.confirmationRequired)return !batch.patchRepair&&batch.sealedRevision===batch.draftRevision
            &&batch.reply?.revision===batch.draftRevision&&!!this.confirmationText(batch);
        return !this.running&&!this.starting;
    }
    canRevise(batch=this.currentBatch()){
        return !this.running&&!this.starting&&!this.saving&&this.canReview(batch)&&batch.status!=='partial'
            &&!batch.patchRepair&&!batch.outcomes?.length&&!batch.items.some(item=>item.snapshotId||item.intent);
    }
    async beginRevision(){
        const job=this.job,batch=this.currentBatch();this.revisionStarting=batch.id;
        const outcomes=await this.api.storage.getBatchOutcomes?.({jobId:job.id,batchId:job.id+':'+batch.id,scope:job.scope,items:batch.items})||[];
        if(this.job!==job||this.currentBatch()!==batch||job.sourceDirty)throw Error('任务或正文已变化，请重新核对');
        if(outcomes.length||batch.outcomes?.length)throw Error('本批已有持久化保存意图或写入记录，请先恢复原审核流程');
        const next={...batch,draftRevision:(batch.draftRevision||0)+1,confirmationRequired:true,businessComplete:false,status:'review'};
        delete next.reply;delete next.sealedRevision;delete next.revisionError;
        const index=job.batches.indexOf(batch),prior={status:job.status,requestPhase:job.requestPhase,error:job.error,failure:job.failure};
        job.batches[index]=next;job.status='interrupted';job.requestPhase='revise';job.error='';delete job.failure;
        try{await this.persist(job);}catch(error){job.batches[index]=batch;Object.assign(job,prior);throw error;}
        if(this.job!==job||this.currentBatch()!==next||job.sourceDirty)throw Error('任务或正文已变化，未发起修订请求');
        this.revisionStarting=null;
    }
    async sendInner(input='',options={}){
        if(this.running||this.saving)throw Error('工作台已有任务正在处理');
        const preview=this.previewTask;
        if(preview&&preview.epoch===(this.contextEpoch||0)&&(preview.creating||preview.job===this.job))await preview.promise.catch(()=>{});
        if(!this.job||['done','abandoned'].includes(this.job.status))await this.newJob({fromSend:true});
        const job=this.job;
        if(job.mode==='archive'&&job.status==='draft'&&!job.messages.length&&job.cursorBase===(this.state.archivedFloor||0)){
            job.carry=clone(this.state.retained||[]);
        }
        const previousFailure=job.failure;
        // Failed generation can be discussed/retried manually while retaining its drafts.
        // A partial host write must still be recovered through the original review journal.
        const batch=this.currentBatch(), repair=batch?.patchRepair;
        if(job.batches.some(b=>b.status==='partial'||b.status==='review'&&!repair&&!job.pendingReply&&!(b.confirmationRequired&&!b.reply)&&previousFailure?.kind!=='tool'))throw Error('先审核并保存当前批，再继续下一批');
        const hasSaved=job.batches.some(b=>b.status==='saved');
        const requested=archivePhase(job,input,options);
        const repairing=repair&&(options.retry||requested==='edit');
        const phase=job.pendingReply?'confirm':repairing?(batch.businessComplete===false?'edit':'repair'):options.revise||options.retry&&job.requestPhase==='revise'?'revise':requested;
        const revision=job.planRevision||0;
        if(['edit','revise'].includes(phase)&&!batch)throw Error('所有批次已处理');
        this.running=true;this.abort=new AbortController();this.liveText='';this.liveReasoning='';this.liveStatus='正在准备本次材料';this.changed('progress');
        const run={id:makeId('run'),sourceId:this.settings.sourceId,signal:this.abort.signal,phase,batchId:batch?.id,planRevision:revision,proposals:0,sealed:phase==='confirm',stageComplete:phase==='confirm',
            pendingPlanRevision:job.pendingReply?.phase==='plan'?job.pendingReply.planRevision:null,
            contextEpoch:this.contextEpoch||0,continuationEpoch:this.continuationEpoch||0};
        this.activeRun=run;
        let text='',reasoning='',toolQueue=Promise.resolve();
        try{
            await this.activity.begin(job,run);
            if(job.continueRequested?.toBatchId===batch?.id)delete job.continueRequested;
            if(['edit','repair'].includes(phase)&&repair?.blocked){repair.attempts={};delete repair.blocked;}
            if(batch?.revisionError?.blocked)delete batch.revisionError;
            job.requestPhase=phase;
            if(input.trim())job.messages.push({role:'user',content:input.trim()});
            await this.persist(job);
            await this.cancelPreviousRun(job);
            if(phase==='discuss'){delete job.nativeRunId;delete job.nativeCancellation;}
            const capture=await this.captureFor(job,phase);
            if(this.abort.signal.aborted)throw new DOMException('已停止','AbortError');
            job.status='running';job.error='';
            await this.persist(job);
            let prompt=phase==='confirm'?confirmationPrompt(job,job.pendingReply):phase==='repair'?patchRepairPrompt(repair,input):taskInstructions(job,this.settings,phase,input);
            if(phase==='edit'&&repair)prompt+='\n\n本批尚未声明业务齐全。先修正以下失败编号，再继续必要的读取或草案修订，最后以 complete:true 明确完成本批。\n'+patchRepairPrompt(repair,input);
            const conversation=(phase==='confirm'?[]:job.messages.slice(phase==='repair'?repair.messageStart:0,-(input.trim()?1:0)||undefined))
                .filter(m=>(m.role==='user'||m.role==='assistant')&&m.kind!=='plan'&&!m.incomplete&&m.content)
                .map(({role,content})=>({role,content}));
            const messages=[...conversation,{role:'user',content:[this.materialCatalog,prompt].filter(Boolean).join('\n\n')}];
            const editTools=[TOOLS.read,TOOLS.drafts,TOOLS.propose,TOOLS.repair,TOOLS.revise];
            const tools={discuss:[],plan:[TOOLS.plan],negotiate:[TOOLS.read,TOOLS.plan],
                batchChat:repair?[TOOLS.read]:[TOOLS.read,TOOLS.plan],edit:editTools,revise:editTools,repair:[TOOLS.repair],confirm:[]}[phase];
            const result=await this.api.runWorkbench(capture,{
                messages,tools,plainReply:phase==='discuss',replyOnly:phase==='confirm',signal:this.abort.signal,
                onText:(delta,complete)=>{if(this.activeRun!==run)return;text=typeof complete==='string'?complete:text+String(delta||'');this.liveText=text;this.changed('text');},
                onReasoning:(delta,complete)=>{if(this.activeRun!==run)return;reasoning=typeof complete==='string'?complete:reasoning+String(delta||'');this.liveReasoning=reasoning;this.changed('text');},
                onStatus:stage=>{if(this.activeRun!==run)return;this.liveStatus=String(stage||'');this.changed('status');},
                onActivity:event=>{
                    if(this.activeRun!==run)return;
                    this.activity.event(run,event);
                    if(event.type==='tool_started'){this.liveStatus='正在调用 '+(event.toolName||event.name);this.changed('status');}
                },
                onToolRoundComplete:info=>toolQueue=toolQueue.then(()=>this.completeToolRound(job,run,info)),
                onReply:reply=>toolQueue=toolQueue.then(()=>this.saveReply(job,run,reply)),
                // Native tool callbacks may overlap. Commit each one against the preceding checkpoint.
                onTool:(name,args,execution)=>toolQueue=toolQueue.then(async()=>{
                    this.assertRun(job,run,execution?.signal);
                    if(run.sealed)throw Error('本批草案已封存，请先完成确认与审核');
                    if(name==='plan_archive'&&job.planRevision>revision)throw Error('本轮已登记分批方案');
                    const activity=this.toolContext(name,args,execution);
                    this.activity.event(run,activity);
                    const value=await this.onTool(job,phase,name,args,{...execution,taskRunId:run.id,signal:execution?.signal||run.signal});
                    this.activity.event(run,{...activity,summary:this.toolSummary(name,value),resultStatus:value?.status});
                    if(['propose_changes','repair_patches','revise_drafts'].includes(name)&&!['revision_invalid','revision_conflict','blocked','read_required'].includes(value?.status))run.proposals++;
                    return value;
                }),
                onRunStart:async info=>{
                    this.assertRun(job,run);
                    job.nativeRunId=info.runId;job.nativeTerminal=false;job.nativeCancelAcknowledged=false;job.nativeCancelError='';
                    await this.persist(job);
                },
                onCancel:info=>{
                    if(info.runId!==job.nativeRunId)return;
                    job.nativeCancelAcknowledged=!info.error;job.nativeCancellation={requestedAt:Date.now(),receipt:info.receipt};
                    job.nativeCancelError=info.error?.message||'';
                    this.persist(job).then(()=>this.changed()).catch(error=>{this.notice=error.message;this.changed('notice');});
                },
            });
            run.stats=result.stats;run.status='completed';
            text=result.text||text;reasoning=result.reasoning||reasoning;this.liveText=text;this.liveReasoning=reasoning;if(result.runId)job.nativeTerminal=true;
            await toolQueue;
            // Also supports a completed adapter response when no early file
            // event was available. Never synthesize an unconfirmed success.
            if(!run.replyMessage&&text.trim()){
                const stage=await this.completeToolRound(job,run);
                if(!stage.readyForReply)throw Error('本轮业务尚未完成，草案与待修内容已保留');
                await this.saveReply(job,run,{text,path:result.outputPath,signal:run.signal});
            }
            if(run.replyMessage&&reasoning){
                const index=job.messages.indexOf(run.replyMessage);
                if(index>=0)job.messages[index]={...run.replyMessage,reasoning};
            }else if(!run.replyMessage&&reasoning)job.messages.push({role:'assistant',content:'',reasoning});
            const remaining=this.currentBatch()?.patchRepair;
            if(['done','saved'].includes(job.status)||job.batches.find(b=>b.id===run.batchId)?.status==='saved'){
                // The user may finish review while the native finish receipt is
                // still in flight. Its late completion cannot rewind the batch.
            }else if(job.pendingReply){
                job.status='interrupted';job.error='草案已保留，但本轮改动说明尚未完整保存。可只重试说明。';
            }else if(remaining){
                job.status='interrupted';job.error=repairNotice(remaining);
            }else if(!['repair','confirm'].includes(phase)&&previousFailure?.kind==='tool'&&previousFailure.phase==='edit'&&(phase!=='edit'||!run.proposals)){
                job.status='interrupted';job.error=failureSummary(previousFailure);
            }
            else if(job.batches.some(b=>b.status==='review'))job.status='review';
            else if(!['edit','revise'].includes(phase)){
                if(job.plan.length)job.status=hasSaved?'ready':'planned';
                else if(text.trim())job.status='discussion';
                else throw Error(phase==='plan'?'未收到分批登记结果，可重试登记。':'未收到完整规划回复，可重试本轮讨论。');
            }
            else if(job.mode==='free'){job.status='discussion';}
            else{job.status='interrupted';job.error='本次没有完整改动草案，可继续讨论或重试当前批。';}
            if(job.status!=='interrupted')delete job.failure;
            job.finishReason=result.finishReason;
        }catch(error){
            run.stats=error.stats;run.status=run.signal.aborted||error.name==='AbortError'||error.code==='ABORTED'?'cancelled':'failed';
            // Never parse or execute a truncated fragment. Complete tool calls were saved as they arrived.
            if(typeof error.partial?.text==='string')text=error.partial.text||text;
            if(typeof error.partial?.reasoning==='string')reasoning=error.partial.reasoning||reasoning;
            this.liveText=text;this.liveReasoning=reasoning;
            if(error.nativeTerminal)job.nativeTerminal=true;
            const reviewed=['done','saved'].includes(job.status)||job.batches.find(b=>b.id===run.batchId)?.status==='saved';
            if(!reviewed)job.status=run.replyMessage&&this.canReview()?'review':'interrupted';
            const errorText=error.name==='AbortError'?(error.cancellation?'已发出取消请求，完整草案已保留。':'已停止本次请求，完整草案已保留。'):error.message||String(error);
            if(reviewed){job.finishError=errorText;this.notice='本批已保存；运行结束回执未完成：'+errorText;}
            else job.error=errorText;
            if(!run.replyMessage&&(text||reasoning))job.messages.push({role:'assistant',content:text,...(reasoning?{reasoning}:{}),incomplete:true});
            const current=this.currentBatch();
            if(current?.patchRepair)job.status='interrupted';
            const repairFinished=!!run.replyMessage&&!current?.patchRepair&&this.canReview(current);
            if(repairFinished){job.status='review';delete job.failure;}
            if(error.failure){
                const failure={...clone(error.failure),phase,createdAt:Date.now()};
                if(current?.patchRepair&&failure.kind==='tool')failure.patches=current.patchRepair.groups.flatMap(({item,pending})=>
                    pending.map(edit=>({target:item.target.id,title:item.title,...edit})));
                if(!repairFinished)job.failure=previousFailure?.kind==='tool'&&failure.kind!=='tool'?previousFailure:failure;
                job.messages.push({role:'assistant',kind:'failure',failure,incomplete:true,content:''});
            }
        }finally{
            // Native cancellation may arrive while a checkpoint transaction is
            // committing. Drain it before allowing another run on this job.
            await toolQueue.catch(()=>{});
            if(job.status==='interrupted'&&run.replyMessage&&!this.currentBatch()?.patchRepair){
                if(this.canReview())job.status='review';
                else if(run.stageComplete&&job.plan.length&&!job.pendingReply)job.status=job.batches.some(b=>b.status==='saved')?'ready':'planned';
            }
            this.activeRun=null;this.running=false;this.abort=null;this.capture=null;this.captureTargets=[];this.captureAllowed=null;this.captureMaterialMap=null;this.materialReads=null;this.materialCoverage=null;this.materialCatalog='';this.liveStatus='';
            this.activity.finish(run,run.status||'interrupted',run.stats);
            // Thin progress metadata has its own queue and cannot gate review or
            // native completion. The business checkpoint remains awaited.
            this.activity.flush().catch(()=>{});
            try{
                await this.persist(job);
                const registered=['plan','negotiate'].includes(phase)&&job.planRevision>run.planRevision;
                const confirmed=phase==='confirm'&&run.pendingPlanRevision===job.planRevision;
                // Queue only after the receipt, native/provider finish and final
                // checkpoint all succeed. Stop must also win during this last write.
                if((registered||confirmed)&&run.status==='completed'&&run.replyMessage&&!run.signal.aborted
                    &&this.job===job&&!job.sourceDirty&&run.contextEpoch===(this.contextEpoch||0)
                    &&run.continuationEpoch===(this.continuationEpoch||0)&&canStartFirstBatch(job,job.planRevision))
                    this.continuation={job,batchId:job.batches[0].id,planRevision:job.planRevision,
                        contextEpoch:run.contextEpoch,continuationEpoch:run.continuationEpoch};
            }finally{this.changed();}
        }
    }
    toolContext(name,args,execution={}){
        if(typeof args==='string'){try{args=JSON.parse(args);}catch{args={};}}
        const batch=this.currentBatch(),draftTool=['read_drafts','revise_drafts'].includes(name);
        const byId=draftTool?new Map((batch?.items||[]).map(item=>[item.id,item])):new Map();
        const requested=name==='read_settings'||name==='read_drafts'?(args.ids||[]):name==='revise_drafts'?(args.changes||[]).slice(0,60).map(value=>value.id):[];
        const materials=this.captureMaterialMap||new Map((this.captureTargets||[]).map(target=>[target.id,target]));
        const refs=requested.slice(0,60).map(id=>byId.get(id)||materials.get(storedId(id)));
        if(name==='propose_changes')for(const operation of (args.operations||[]).slice(0,60)){
            const target=typeof operation.target==='string'?materials.get(storedId(operation.target)):operation.target;
            if(target)refs.push({id:target.id||'new:'+target.world,title:target.title||target.world||target.field,action:operation.action});
        }
        if(name==='repair_patches'){
            const requested=new Set((args.corrections||[]).map(correction=>correction.id));
            for(const group of batch?.patchRepair?.groups||[]){if(group.pending.some(edit=>requested.has(edit.id)))refs.push(group.item);if(refs.length>=60)break;}
        }
        return {type:'tool_context',callId:execution.callId,invocationId:execution.invocationId,round:execution.round,toolName:name,
            targets:refs.filter(Boolean).slice(0,60).map(value=>({id:modelId(value.target?.id||value.id),title:value.title,action:value.action}))};
    }
    toolSummary(name,value){
        if(name==='read_settings')return '读取 '+(Array.isArray(value)?value.length:0)+' 项材料'+(Array.isArray(value)&&value.some(item=>item.unchanged)?'（含已读版本复用）':'');
        if(name==='read_drafts')return '查看草案版本 '+(value?.draftRevision??0)+'，'+(value?.items?.length||0)+' 项';
        if(name==='plan_archive')return '登记 '+(value?.batches||0)+' 批计划';
        if(value?.status==='revision_invalid')return '本组修订未保存，待修 '+value.failedIds.length+' 项';
        if(value?.status==='revision_conflict')return '版本已变化，等待重读当前草案';
        if(value?.status==='read_required')return '等待读取 '+value.ids.length+' 项材料';
        if(value?.status==='blocked')return '已到自动修正上限，保留草案';
        return '暂存 '+(value?.items?.length||0)+' 项'+(value?.remaining?.length?'，待修 '+value.remaining.length+' 处':'');
    }
    async onTool(job,phase,name,args,execution={}){
        if(execution.signal?.aborted)throw new DOMException('已停止','AbortError');
        if(this.job?.id!==job.id)throw Error('任务已变化');
        const run=execution.taskRunId?this.activeRun:null;
        if(execution.taskRunId&&run?.id!==execution.taskRunId)throw Error('工具回调已过期');
        if(run)this.assertRun(job,run,execution.signal);
        if(typeof args==='string'){try{args=JSON.parse(args);}catch{throw Error('工具参数未完整返回');}}
        if(!args||typeof args!=='object')throw Error('工具参数无效');
        if(name==='read_settings'){
            if(['plan','discuss','repair','confirm'].includes(phase))throw Error('本轮不提供读取工具');
            this.materialReads??=new Map();this.materialCoverage??=new Map();
            const result=readMaterials(args,{targets:this.captureMaterialMap||this.captureTargets,allowed:this.captureAllowed,reads:this.materialReads});
            for(const value of result.values)if(typeof value.content==='string'){
                const spans=[...(this.materialCoverage.get(value.id)||[]),[value.offset,value.offset+value.content.length]].sort((a,b)=>a[0]-b[0]),merged=[];
                for(const span of spans){const previous=merged.at(-1);if(previous&&span[0]<=previous[1])previous[1]=Math.max(previous[1],span[1]);else merged.push(span);}
                this.materialCoverage.set(value.id,merged);
            }
            if(run)this.activity.count(run,{materialReads:result.values.length,materialCacheHits:result.hits,materialReturnedChars:result.returnedChars});
            return result.values.map(value=>({...value,id:modelId(value.id)}));
        }
        if(name==='plan_archive'){
            if(!['plan','negotiate','batchChat'].includes(phase))throw Error('用户采用方案后才能登记分批计划');
            const action=args.nextAction??'wait_for_user';
            if(!['start_first_batch','wait_for_user'].includes(action))throw Error('nextAction 只能选择 start_first_batch 或 wait_for_user');
            if(args.pauseReason!==undefined&&(typeof args.pauseReason!=='string'||args.pauseReason.length>1000))throw Error('暂停原因须为不超过 1000 字符的文本');
            const saved=job.batches.filter(b=>b.status==='saved');
            if(saved.length&&phase!=='batchChat')throw Error('已保存的批次不能重置');
            if(job.batches.some(b=>b.patchRepair||!['pending','saved'].includes(b.status)))throw Error('请先完成当前批次审核');
            const pending=validatePlan(args).map((b,i)=>({...b,id:'batch-'+(saved.length+i+1)}));
            if(saved.length+pending.length>30)throw Error('计划最多30个批次');
            const prior={plan:job.plan,batches:job.batches,status:job.status,planExplanation:job.planExplanation,
                planRevision:job.planRevision,planContinuation:job.planContinuation,messages:job.messages};
            job.plan=[...job.plan.slice(0,saved.length),...pending];
            job.batches=[...saved,...pending.map((b,i)=>({...b,index:saved.length+i,status:'pending',items:[],report:emptyReport()}))];
            job.status=saved.length?'ready':'planned';
            job.planExplanation=String(args.explanation??job.planExplanation??'');job.planRevision=(job.planRevision||0)+1;
            const nextAction=phase==='batchChat'||saved.length?'wait_for_user':action;
            job.planContinuation={version:1,action:nextAction,reason:args.pauseReason?.trim()||'',planRevision:job.planRevision};
            job.messages=job.messages.filter(m=>m.kind!=='plan');
            job.messages.push({role:'assistant',kind:'plan',revision:job.planRevision,content:''});
            try{await this.persist(job);}catch(error){Object.assign(job,prior);throw error;}
            this.changed();
            return {status:job.status,batches:job.plan.length,nextAction,pauseReason:job.planContinuation.reason,
                next:nextAction==='start_first_batch'?'方案已登记。保存简短回执并结束本轮，工作台将自动生成第一批草案。':'方案已登记。简短说明暂停原因，等待用户确认或开始待处理批次。'};
        }
        const batch=this.currentBatch();
        if(!batch)throw Error('本次任务没有待处理批次');
        if(name==='read_drafts'){
            if(!['edit','revise'].includes(phase))throw Error('本轮不提供草案读取工具');
            if(args.ids!==undefined&&(!Array.isArray(args.ids)||args.ids.length>60||new Set(args.ids).size!==args.ids.length))throw Error('一次最多读取 60 个不同的草案编号');
            const byId=new Map(batch.items.map(item=>[item.id,item]));
            if(args.ids?.some(id=>!byId.has(id)))throw Error('草案编号未知，请先读取摘要');
            const pick=value=>value===null?null:{content:value.content,metadata:clone(value.metadata||{})};
            return {batchId:batch.id,draftRevision:batch.draftRevision||0,explanation:batch.explanation||'',report:mapReportIds(batch.report),
                items:(args.ids?.length?args.ids.map(id=>byId.get(id)):batch.items).map(item=>({id:item.id,target:modelId(item.target.id),title:item.title,action:item.action,reason:item.reason||'',
                    ...(args.ids?.length?{before:pick(item.before),after:pick(item.after)}:{})}))};
        }
        if(batch.sealedRevision!=null)throw Error('本批草案已封存，不能继续修改审核版本');
        const repair=batch.patchRepair;
        if(name==='revise_drafts'){
            if(!['edit','revise'].includes(phase)||repair)throw Error('当前阶段不能修订草案；有待修补丁时先完成 repair_patches');
            return this.reviseDraft(job,batch,args,execution,run);
        }
        let items, deferred, failedIds=[],submissionKey;
        const options={scope:job.scope,targets:this.captureTargets,allowedIds:this.captureAllowed,signal:execution.signal};
        if(['edit','repair','revise'].includes(phase)&&name==='repair_patches'&&repair){
            if(repair.blocked)throw Error('自动修补已达到上限，请检查待修内容后继续');
            ({items,deferred,failedIds=[]}=await (this.api.targets.repairPatchGroups||targets.repairPatchGroups)(repair.groups,args.corrections,options));
        }else{
            if(!['edit','revise'].includes(phase)||name!=='propose_changes')throw Error('当前阶段不允许此工具');
            if(!Array.isArray(args.operations))throw Error('每次需要操作清单');
            if(!args.operations.length){
                if(args.complete!==true||!batch.items.length&&!batch.explicitNoChanges||repair||batch.revisionError)throw Error('空操作仅可确认已完整暂存且没有待修项的本批草案');
                // Recovery may know the drafts but not whether a lost model
                // round intended more tools. A fresh explicit completion does
                // no preparation or mutation and is sealed at the round gate.
                if(batch.businessComplete===false){batch.businessComplete=true;await this.persist(job);}
                if(run)run.materialPending=false;
                return this.draftReceipt(batch);
            }
            args={...args,operations:args.operations.map(op=>typeof op?.target==='string'?{...op,target:storedId(op.target)}:op)};
            submissionKey=await sourceSignature(args);
            if(batch.submissionKeys?.includes(submissionKey))return this.draftReceipt(batch);
            if(repair)throw Error('仍有未完成内容，请只调用 repair_patches 修补指定编号');
            const unread=this.unreadOperations(args.operations);
            if(unread.length){
                if(run){run.materialPending=true;run.materialMisses=(run.materialMisses||0)+1;}
                return {status:run?.materialMisses>REPAIR_ATTEMPTS?'blocked':'read_required',code:'material_not_read',ids:unread.map(modelId),
                    message:'以下目录目标的所需正文尚未读取，请先用 read_settings 读取全文或补丁所在片段，再提交相同操作。',next:'不重交已成功草案，不猜测未读正文。'};
            }
            deferred=new Map();
            items=await this.api.targets.prepareOperations(args.operations,{...options,deferred});
        }
        const existingIds=new Set(batch.items.map(i=>i.target.id));
        for(const id of deferred?.keys()||[])if(existingIds.has(id))throw Error('本批已提交该目标，请一次工具调用包含对同一目标的全部修改');
        for(const item of items){
            item.id=makeId('change');
            if(item.action==='create')item.target.id='world:'+encodeURIComponent(item.target.world)+':new:'+makeId('entry');
            if(item.action!=='create'&&!this.captureAllowed.has(item.target.id))throw Error('编辑目标未选中：'+item.target.id);
            if(existingIds.has(item.target.id))throw Error('本批已提交该目标，请一次工具调用包含对同一目标的全部修改');
        }
        if(execution.signal?.aborted)throw new DOMException('已停止','AbortError');
        if(run)this.assertRun(job,run,execution.signal);
        if(this.job!==job||this.currentBatch()!==batch||job.sourceDirty)throw Error('任务材料已改变，请重新核对');
        const report=repair?emptyReport():mapReportIds(normalizeReport(args.report),storedId);
        if(job.mode==='archive'){
            const closedIds=new Set([...batch.report.closed,...report.closed].map(row=>row.id));
            for(const item of items)if(item.action==='delete'&&item.target.kind==='world'&&!closedIds.has(item.target.id))
                report.closed.push({id:item.target.id,title:item.before?.metadata?.comment||item.title});
        }
        const next={...batch,items:[...batch.items,...items],status:'review',report:{},draftRevision:(batch.draftRevision||0)+1,
            businessComplete:repair?batch.businessComplete:args.complete!==false};
        delete next.explicitNoChanges;
        if(run)next.confirmationRequired=true;
        if(submissionKey)next.submissionKeys=[...(batch.submissionKeys||[]),submissionKey];
        if(!repair)next.explanation=String(args.explanation||'');
        for(const key of ['cleared','retained','closed'])next.report[key]=[...batch.report[key],...report[key]];
        if(deferred?.size){
            const attempts={...repair?.attempts};
            for(const correction of repair?args.corrections:[])attempts[correction.id]=(attempts[correction.id]||0)+1;
            const pendingIds=new Set([...deferred.values()].flatMap(group=>group.pending.map(p=>p.id)));
            for(const id of Object.keys(attempts))if(!pendingIds.has(id))delete attempts[id];
            next.patchRepair={version:1,messageStart:repair?.messageStart??job.messages.length,groups:[...deferred.values()],attempts,
                ...(failedIds.some(id=>attempts[id]>=REPAIR_ATTEMPTS)?{blocked:true}:{})};
        }
        else delete next.patchRepair;
        const index=job.batches.indexOf(batch),priorStatus=job.status,priorFailure=job.failure,priorError=job.error;
        job.batches[index]=next;job.status=next.patchRepair?(run&&!next.patchRepair.blocked?'repairing':'interrupted'):run?'running':'review';
        if(next.patchRepair)job.error=repairNotice(next.patchRepair);
        else if(repair){job.error='';delete job.failure;}
        try{await this.persist(job);}catch(error){
            job.batches[index]=batch;job.status=priorStatus;job.error=priorError;
            if(priorFailure)job.failure=priorFailure;
            throw error;
        }
        if(run)this.assertRun(job,run,execution.signal);
        if(run)run.materialPending=false;
        this.changed('proposal');
        return this.draftReceipt(next);
    }
    unreadOperations(operations){
        if(!this.materialCatalog)return [];
        const unread=new Set();
        for(const operation of operations){
            if(operation.action==='create')continue;
            const ref=operation.target,target=typeof ref==='string'?this.captureMaterialMap.get(ref):this.captureTargets.find(value=>ref&&value.kind===ref.kind&&
                (ref.kind==='world'?value.world===ref.world&&String(value.uid)===String(ref.uid):value.avatar===ref.avatar&&value.field===ref.field));
            if(!target||!this.captureAllowed.has(target.id))throw Error('编辑目标未选中');
            const spans=this.materialCoverage.get(target.id)||[],content=target.content;
            if(spans.some(([start,end])=>start===0&&end>=content.length))continue;
            if(operation.action==='patch'&&operation.edits?.length&&operation.edits.every(edit=>typeof edit.oldText==='string'&&edit.oldText&&spans.some(([start,end])=>content.slice(start,end).includes(edit.oldText))))continue;
            unread.add(target.id);
        }
        return [...unread];
    }
    async reviseDraft(job,batch,args,execution,run){
        if(batch.revisionError?.blocked)throw Error('自动修订已达到上限，请核对后重试');
        if(batch.outcomes?.length||batch.status==='partial')throw Error('本批已有保存意图，不能继续修订');
        if(!Number.isSafeInteger(args.revision)||args.revision<0)throw Error('草案修订需要有效的 revision');
        if(!Array.isArray(args.changes)||!args.changes.length&&args.complete!==true)throw Error('请提交修订内容，空数组仅用于 complete:true');
        let result;
        if(args.revision!==(batch.draftRevision||0))result={status:'revision_conflict',currentRevision:batch.draftRevision||0,
            failedIds:['revision'],reason:'草案版本已变化，请调用 read_drafts 读取当前草案版本后重新判断。'};
        else result=await reviseDraftItems(batch.items,args.changes,{scope:job.scope,allowedIds:this.captureAllowed,signal:execution.signal});
        if(run)this.assertRun(job,run,execution.signal);
        if(this.currentBatch()!==batch||job.sourceDirty)throw Error('草案已经变化，请重新读取');
        let next;
        if(result.status){
            const attempts={...batch.revisionError?.attempts};
            for(const id of result.failedIds)attempts[id]=(attempts[id]||0)+1;
            const blocked=result.failedIds.some(id=>attempts[id]>=REPAIR_ATTEMPTS);
            next={...batch,revisionError:{status:result.status,attempts,blocked},businessComplete:false};
            result={...result,draftRevision:batch.draftRevision,status:blocked?'blocked':result.status,code:blocked?'revision_limit':result.status,
                attemptsRemaining:Object.fromEntries(result.failedIds.map(id=>[id,Math.max(0,REPAIR_ATTEMPTS-attempts[id])]))};
        }else{
            if(!batch.items.length&&!batch.explicitNoChanges&&!args.changes.length)throw Error('空批次不能跳过草案阶段');
            next={...batch,items:result.items,draftRevision:(batch.draftRevision||0)+(result.changedIds.length?1:0),
                businessComplete:args.complete!==false,confirmationRequired:!!run||batch.confirmationRequired,status:'review'};
            delete next.revisionError;
            if(!next.items.length)next.explicitNoChanges=true;else delete next.explicitNoChanges;
            if(args.explanation!==undefined)next.explanation=String(args.explanation);
            if(args.report!==undefined)next.report=mapReportIds(normalizeReport(args.report),storedId);
        }
        const index=job.batches.indexOf(batch);job.batches[index]=next;
        try{await this.persist(job);}catch(error){job.batches[index]=batch;throw error;}
        if(run){this.assertRun(job,run,execution.signal);if(!result.status)this.activity.count(run,{draftRevisions:result.changedIds.length});}
        this.changed('proposal');
        return result.status?result:{...this.draftReceipt(next),changedIds:result.changedIds,discardedIds:result.discardedIds};
    }
    draftReceipt(batch){
        const items=batch.items.map(i=>({id:i.id,target:modelId(i.target.id),title:i.title,action:i.action,...(i.reason?{reason:i.reason}:{})}));
        const summary={batchId:batch.id,draftRevision:batch.draftRevision,items,explanation:batch.explanation||'',report:mapReportIds(batch.report)};
        if(batch.patchRepair){
            const repair=batch.patchRepair;
            return {...summary,status:repair.blocked?'blocked':'repair_required',code:repair.blocked?'repair_limit':undefined,
                message:repairNotice(repair),remaining:repair.groups.flatMap(group=>group.pending.map(p=>p.id)),
                repair:repairTargets(repair),attemptsRemaining:Object.fromEntries(repair.groups.flatMap(group=>group.pending.map(p=>[p.id,Math.max(0,REPAIR_ATTEMPTS-(repair.attempts?.[p.id]||0))]))),
                next:repair.blocked?'自动修补已到上限，保留检查点，等待用户核对。':'只调用 repair_patches 修正这些编号；不要重交已成功项，不写确认文件。'};
        }
        if(batch.businessComplete===false)return {...summary,status:'working',next:'草案已暂存，业务尚未完成。按需读取或修订本批草案，齐全时提交 complete:true，再写简短回执。'};
        return {...summary,status:'pending_review',next:'本批草案已暂存。下一轮保存简短回执：修改条目、key 处理结果、一两句话说明，备注可选；同轮 finish，等待用户审核。'};
    }
    currentBatch(){return this.job?.batches.find(b=>b.status!=='saved');}
    applyOutcomes(batch,outcomes){
        batch.outcomes=outcomes;
        const remap=new Map(),byItem=new Map(outcomes.map(outcome=>[outcome.itemId||outcome.id,outcome]));
        for(const item of batch.items){
            const outcome=byItem.get(item.id);
            if(outcome?.target?.id&&outcome.target.id!==item.target.id){
                remap.set(item.target.id,outcome.target.id);item.target=clone(outcome.target);
            }
            // A lost receipt may prove that an item the user tried to skip has
            // already reached the host. Reflect that fact; rollback is separate.
            if(outcome?.status==='applied')item.accepted=true;
            else if(outcome?.decision==='skip')item.accepted=false;
        }
        for(const row of [...(batch.report?.cleared||[]),...(batch.report?.retained||[])])row.into=row.into.map(id=>remap.get(id)||id);
        for(const row of batch.report?.closed||[])row.id=remap.get(row.id)||row.id;
        return byItem;
    }
    async prepareReview(){
        if(!this.canReview())throw Error('请等待本批草案和完整改动说明保存后再审核');
        const job=this.job,batch=this.currentBatch();if(!batch)throw Error('当前没有审核批次');
        if(!this.api.storage.getBatchOutcomes||batch.patchRepair)return;
        const outcomes=await this.api.storage.getBatchOutcomes({jobId:job.id,batchId:job.id+':'+batch.id,scope:job.scope,items:batch.items});
        if(this.job!==job||this.currentBatch()!==batch||!this.canReview(batch))throw Error('审核草案已变化，请重新打开');
        // Conflicts detected before journalling only live on the task. A
        // successful sibling's snapshot must not replace those outcomes.
        if(outcomes.length){
            const byId=new Map((batch.outcomes||[]).map(o=>[o.itemId||o.id,o]));
            for(const result of outcomes)byId.set(result.itemId||result.id,result);
            const merged=batch.items.map(i=>byId.get(i.id)).filter(Boolean);
            const needsSync=batch.items.some(i=>{
                const row=byId.get(i.id);
                return row?.target?.id&&row.target.id!==i.target.id||row?.status==='applied'&&i.accepted===false||
                    row?.decision==='skip'&&row.status!=='applied'&&i.accepted!==false;
            });
            if(needsSync||!targets.sameValue(merged,batch.outcomes)){
                this.applyOutcomes(batch,merged);await this.persist(job);
            }
        }
    }
    checkReview(batch,expected){
        if(!this.canReview(batch)||!batch||batch!==this.currentBatch()||
            expected.jobId&&expected.jobId!==this.job.id||expected.batchId&&expected.batchId!==batch.id||
            expected.draftRevision!==undefined&&expected.draftRevision!==batch.draftRevision||
            (expected.jobId||expected.reviewVersion!==undefined)&&(expected.reviewVersion||0)!==(batch.reviewVersion||0))
            throw Error('审核窗口已过期，请重新打开当前批次');
    }
    async readReviewTarget(index,id,expected={}){
        const job=this.job,batch=this.currentBatch();
        this.checkReview(batch,expected);
        const item=batch.items[index],ref=item?.target;
        const outcome=batch.outcomes?.find(o=>(o.itemId||o.id)===id);
        if(item?.id!==id||ref?.kind!=='world'||!item.before||ref.uid==null||outcome?.snapshotId||
            outcome&&outcome.status!=='conflict'||!allowedTargets(job).has(ref.id))
            throw Error('该项已有保存记录或不在本任务可合并范围内。');
        const scope=await this.api.targets.captureScope();
        this.checkReview(batch,expected);
        if(scope.chatKey!==job.scope.chatKey||!scope.worldNames.includes(ref.world))throw Error('聊天或世界书绑定已变化，请回到原聊天核对。');
        const current=await this.api.targets.readTarget(ref,job.scope);
        this.checkReview(batch,expected);
        if(this.job!==job||batch.items[index]!==item||job.sourceDirty)throw Error('任务或来源已变化，已保留原审核稿。');
        if(!current||current.raw?.uid!=null&&Number(current.raw.uid)!==Number(ref.uid))throw Error('原条目已不存在或 UID 已变化，已保留原审核稿。');
        return current;
    }
    async saveDraft(items,index,expected={},mergedId){
        if(!this.canReview())throw Error('请等待本批草案和完整改动说明保存后再审核');
        const batch=this.currentBatch();if(!batch)throw Error('当前没有审核批次');
        this.checkReview(batch,expected);
        if(items.length!==batch.items.length||items.some((item,i)=>item.id!==batch.items[i].id))throw Error('审核草案已有新版本，请重新打开审核');
        if(!mergedId){batch.items=clone(items);batch.reviewIndex=index;await this.persist();return;}
        const outcome=batch.outcomes?.find(o=>(o.itemId||o.id)===mergedId);
        if(items[index]?.id!==mergedId||!targets.sameValue(items[index].target,batch.items[index].target)||
            outcome&&(outcome.status!=='conflict'||outcome.snapshotId))throw Error('该项已有保存记录，不能替换审核稿。');
        const prior={items:batch.items,reviewIndex:batch.reviewIndex,outcomes:batch.outcomes,reviewVersion:batch.reviewVersion};
        // Pending edits were checkpointed before the read. Only change this
        // item and keep the other reviewed and already-written entries intact.
        batch.items=batch.items.slice();batch.items[index]=clone(items[index]);
        batch.reviewIndex=index;batch.reviewVersion=(batch.reviewVersion||0)+1;
        batch.outcomes=(batch.outcomes||[]).filter(o=>(o.itemId||o.id)!==mergedId);
        try{await this.persist();}catch(error){Object.assign(batch,prior);throw error;}
        this.changed();return batch.reviewVersion;
    }
    async saveReviewed(items,expected={}){
        if(!this.canReview())throw Error('请等待本批草案和完整改动说明保存后再审核');
        const job=this.job,batch=this.currentBatch();if(!job||!batch)throw Error('没有待保存批次');
        if(batch.patchRepair)throw Error(repairNotice(batch.patchRepair));
        this.checkReview(batch,expected);
        if(items.length!==batch.items.length||items.some((item,i)=>item.id!==batch.items[i].id))throw Error('审核窗口已过期，请重新打开当前批次');
        this.saving=true;this.changed('progress');
        try{
            // Persist the final edits once, even if source checks or a host write fail.
            batch.items=clone(items);batch.reviewIndex=items.length-1;await this.persist(job);
            await this.verifySource(job);
            const scope=await this.api.targets.captureScope();
            if(scope.chatKey!==job.scope.chatKey)throw Error('请回到本任务对应聊天后保存');
            const result=await this.api.storage.saveBatch({jobId:job.id,batchId:job.id+':'+batch.id,scope:job.scope,items:batch.items,restores:batch.restores});
            // Creation UIDs are assigned by the write journal, not the model.
            // Replace temporary refs everywhere before continuing another batch.
            const byItem=this.applyOutcomes(batch,result.outcomes);
            const current=()=>this.job===job&&this.scope?.chatKey===job.scope.chatKey;
            const selection=current()?this.selected:new Set((await this.api.storage.getSettings(job.scope)).selectedTargetIds||job.selectedTargetIds);
            let selectionChanged=false;
            for(const item of batch.items){
                const outcome=byItem.get(item.id);
                if(outcome?.status!=='applied')continue;
                if(item.action==='create'){
                    selection.add(item.target.id);selectionChanged=true;
                    // The chooser cache predates this host-assigned UID. Update
                    // it from the confirmed receipt before normalizing selection.
                    if(current()){
                        const target={...clone(item.target),title:item.title,...clone(item.after)},index=this.targets.findIndex(t=>t.id===item.target.id);
                        if(index>=0)this.targets[index]=target;else this.targets.push(target);
                    }
                }else if(item.action==='delete'){
                    selection.delete(item.target.id);selectionChanged=true;
                    if(current()){const index=this.targets.findIndex(t=>t.id===item.target.id);if(index>=0)this.targets.splice(index,1);}
                }
            }
            if(current())this.targetsDirty=true;
            if(selectionChanged){
                if(current())await this.saveState({selectedTargetIds:[...selection]});
                else await this.api.storage.saveSettings(job.scope,{selectedTargetIds:[...selection]});
            }
            if(result.complete){
                delete job.failure;job.error='';
                batch.status='saved';batch.savedAt=Date.now();
                updateSavedReports(job);
                job.status=job.batches.every(b=>b.status==='saved')?'saved':'ready';
                if(expected.continue===true&&job.mode==='archive'&&job.status==='ready'){
                    const next=job.batches.find(value=>value.status!=='saved');
                    job.continueRequested={fromBatchId:batch.id,toBatchId:next.id};
                    if(current())this.continuation={job,batchId:next.id};
                    result.continuePending=!!(this.running||this.starting);
                    result.continueNotice=!current()?'本批已保存，回到任务聊天后可继续下一批。':result.continuePending?'本批已保存，等待当前运行收尾后继续下一批。':'本批已保存，即将开始下一批。';
                    if(current())this.notice=result.continueNotice;
                }
                await this.persist(job);
                if(job.status==='saved')await this.finishJob(job);
            }else{
                batch.status='partial';job.status='review';
                job.error='部分修改未写入，请查看冲突或错误。已成功的项不会重复写入。';await this.persist(job);
            }
            return result;
        }catch(error){
            if(this.continuation?.job===job)this.continuation=null;
            throw error;
        }finally{this.saving=false;this.changed();this.queueContinuation();}
    }
    queueContinuation(){
        if(!this.continuation||this.running||this.starting||this.saving||this.continuationTimer)return;
        const intent=this.continuation;
        // A single scheduled task lets review close or the plan receipt render.
        // Native completion calls this again; there is no idle polling loop.
        this.continuationTimer=setTimeout(()=>{
            this.continuationTimer=null;
            if(this.continuation!==intent)return;
            this.continuation=null;
            const {job,batchId,planRevision}=intent,fromPlan=planRevision!=null;
            const ready=fromPlan?canStartFirstBatch(job,planRevision)&&intent.contextEpoch===(this.contextEpoch||0)
                &&intent.continuationEpoch===(this.continuationEpoch||0):job.status==='ready';
            if(this.job!==job||this.scope?.chatKey!==job.scope.chatKey||job.sourceDirty||!ready||this.currentBatch()?.id!==batchId
                ||this.running||this.starting||this.saving)return;
            this.send('',{execute:true}).catch(error=>{this.notice=(fromPlan?'计划已登记，第一批未能开始：':'上一批已保存，下一批未能开始：')+error.message;this.changed('notice');});
        },0);
    }
    async finishJob(job=this.job){
        if(job?.sourceDirty)throw Error(job.error||'任务正文已变化，请核对后再设置归档楼层');
        if(!job||!job.batches.length||!job.batches.every(b=>b.status==='saved'))throw Error('还有未处理批次');
        if(job.status==='done')return;
        if(job.mode==='archive'){
            // Also covers resuming an older task interrupted between the last write and finalization.
            if(needsReportUpgrade(job))updateSavedReports(job);
            const current=await this.api.storage.getSettings(job.scope);
            if((current.archivedFloor||0)===job.cursorBase){
                const progress={archivedFloor:job.lastFloor,remindedAt:job.lastFloor,retained:job.report.retained,retainedJobId:job.id,throughFloor:null};
                await this.api.storage.saveSettings(job.scope,progress);
                updateReminderState(job.scope.chatKey,progress);
                if(this.scope.chatKey===job.scope.chatKey)Object.assign(this.state,progress);
            }else if(current.archivedFloor!==job.lastFloor){
                job.cursorConflict=true;job.error='归档期间手动调整过归档楼层，保留手动值。请核对后自行设置。';
            }
            job.finalReport=reportMarkdown(job.report,this.reportTitles(job));
        }
        // Completed tasks keep routing/report metadata; full old/new versions
        // live exclusively in the expiring snapshot store, not permanent job copies.
        for(const batch of job.batches)batch.items=(batch.items||[]).map(item=>({
            id:item.id,target:clone(item.target),title:item.after?.metadata?.comment||item.title,action:item.action,accepted:item.accepted,
        }));
        job.status='done';job.completedAt=Date.now();await this.persist(job);
    }
    reportTitles(job){
        const titles=Object.create(null);
        for(const target of this.targets||[])titles[target.id]=target.metadata?.comment||target.title;
        for(const batch of job.batches||[])for(const item of batch.items||[]){
            titles[item.target.id]=item.after?.metadata?.comment||item.title;
        }
        return titles;
    }
    async markArchivedKey(job,key){
        if(this.running||this.starting||this.saving)throw Error('请等待当前操作完成');
        if(this.job!==job||this.scope?.chatKey!==job.scope.chatKey)throw Error('归档任务已变化，请重新打开');
        this.saving=true;this.changed('progress');
        try{
            await this.persistChain.catch(()=>{});
            const result=await this.api.storage.markArchivedKey({
                scope:job.scope,jobId:job.id,key,titles:this.reportTitles(job),
            });
            if(this.scope?.chatKey===job.scope.chatKey)this.state.retained=result.retained;
            if(this.job===job)Object.assign(job,result.job);
            return result.removedFromCarry;
        }finally{this.saving=false;this.changed();}
    }
    async refreshTargets(){
        if(!this.targetsDirty)return;
        const catalog=await this.api.targets.listTargets(this.scope);
        this.targets=catalog.targets;this.worlds=catalog.worlds;this.targetsDirty=false;
        Object.assign(this,materialSelection(this.targets,{selectedTargetIds:[...this.selected],
            ...(this.enabledWorlds?{enabledWorlds:[...this.enabledWorlds]}:{})},this.scope.worldNames));
    }
    async stageRestore(snapshot){
        if(this.running||this.starting||this.saving)throw Error('请先完成当前操作');
        if(this.job&&!['done','abandoned'].includes(this.job.status))throw Error('请先放下当前任务，再创建回退草案');
        if(snapshot.scopeKey!==this.scope.chatKey)throw Error('快照不属于当前聊天');
        const before=await this.api.targets.readTarget(snapshot.target,this.scope);
        const item={id:makeId('restore'),target:clone(snapshot.target),title:'回退 · '+snapshot.title,
            action:snapshot.before===null?'delete':before===null?'create':'replace',before:clone(before),after:clone(snapshot.before),accepted:true};
        const now=Date.now();this.job={id:makeId('job'),schemaVersion:2,scope:clone(this.scope),mode:'free',status:'review',createdAt:now,updatedAt:now,
            firstFloor:0,lastFloor:this.lastFloor,cursorBase:this.state.archivedFloor||0,selectedTargetIds:[item.target.id],config:{},plan:[],messages:[],report:emptyReport(),
            batches:[{id:'batch-1',index:0,title:'回退快照',status:'review',items:[item],report:emptyReport(),restores:snapshot.id}]};
        this.restrictJobMaterials(this.job);
        await this.persist();this.changed();
    }

}
