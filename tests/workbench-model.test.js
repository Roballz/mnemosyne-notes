import test from 'node:test';
import assert from 'node:assert/strict';
import { DEFAULT_SETTINGS, settingsWithDefaults, validateSettings, rangeFor, nextReminder, selectedIds, materialSelection, archivePhase, jobWorldNames, reconcileSavedReports, aggregateReport, reportMarkdown, validatePlan, taskInstructions, formalSections, repairTargets, patchRepairPrompt, confirmationPrompt, TOOLS } from '../lib/workbench/model.js';
import { diffText } from '../lib/workbench/diff-worker.js';

function reconcileReport(report,items,outcomes){
    return reconcileSavedReports([{status:'saved',report,items,outcomes}]);
}
test('independent API settings do not inherit memory or story generation settings',()=>{
    const settings=settingsWithDefaults();
    assert.equal(settings.sourceId,'main');assert.deepEqual(settings.channels,[]);
    settings.generation.temperature=.4;assert.equal(DEFAULT_SETTINGS.generation.temperature,1);
    assert.throws(()=>validateSettings({...settings,generation:{...settings.generation,maxTokens:2000,contextSize:1000}}));
    assert.throws(()=>validateSettings({...settings,channels:[{id:'x',name:'x',url:'javascript:alert(1)',model:'x'}]}));
});
test('cleaning rules upgrade empty, normalize literally and survive settings serialization',()=>{
    const legacy={schemaVersion:3,generation:{timeoutSec:900},tasks:{free:'保留我的提示'}};
    const upgraded=settingsWithDefaults(legacy);
    assert.equal(upgraded.schemaVersion,7);assert.deepEqual(upgraded.cleanTags,[]);
    upgraded.cleanTags.push('<sxrp>');assert.deepEqual(DEFAULT_SETTINGS.cleanTags,[]);
    const saved=validateSettings({...upgraded,cleanTags:['sxrp','<SXRP>','<archive type="关系">']});
    assert.deepEqual(saved.cleanTags,['<sxrp>','<archive type="关系">']);
    assert.deepEqual(settingsWithDefaults(JSON.parse(JSON.stringify(saved))),saved);
    assert.equal(saved.generation.timeoutSec,900);assert.equal(saved.tasks.free,'保留我的提示');
    assert.equal(legacy.schemaVersion,3);assert.equal(legacy.cleanTags,undefined);
    assert.throws(()=>validateSettings({...saved,cleanTags:['<archive.*>']}));
});
test('workbench timeout defaults and legacy 180 seconds upgrade once, retaining custom settings',()=>{
    assert.equal(settingsWithDefaults().generation.timeoutSec,600);
    const legacy={schemaVersion:1,generation:{timeoutSec:180}};
    const upgraded=settingsWithDefaults(legacy);
    assert.equal(upgraded.generation.timeoutSec,600);assert.equal(legacy.generation.timeoutSec,180);
    assert.equal(settingsWithDefaults({generation:{timeoutSec:900}}).generation.timeoutSec,900);
    upgraded.generation.timeoutSec=180;
    assert.equal(settingsWithDefaults(validateSettings(upgraded)).generation.timeoutSec,180);
});
test('blue/User/Char default selection is explicit and preserves manual exclusions',()=>{
    const targets=[{id:'u',kind:'user',selected:true},{id:'c',kind:'char',selected:true},{id:'b',kind:'world',selected:true},{id:'g',kind:'world',selected:false}];
    assert.deepEqual([...selectedIds(targets)],['u','c','b']);
    assert.deepEqual([...selectedIds(targets,['g','missing'])],['g']);
});
test('archive cutoff is inclusive and separate from chat hiding',()=>{
    assert.deepEqual(rangeFor('archive',{archivedFloor:100},250),{firstFloor:100,lastFloor:250});
    assert.deepEqual(rangeFor('free',{firstFloor:80,throughFloor:120},250),{firstFloor:80,lastFloor:120});
    assert.throws(()=>rangeFor('free',{firstFloor:300},250));
});
test('reminders fire once per 50-floor threshold, with one catchup',()=>{
    assert.equal(nextReminder(100,149,100),null);assert.equal(nextReminder(100,150,100),150);
    assert.equal(nextReminder(100,151,150),null);assert.equal(nextReminder(100,249,200),null);
    assert.equal(nextReminder(100,250,200),250);assert.equal(nextReminder(100,799,100),750);
});
test('a skipped destination retains the key instead of claiming archival',()=>{
    const items=[{id:'a',target:{id:'world:w:1'},action:'replace'},{id:'b',target:{id:'world:w:2'},action:'delete'}];
    const report=reconcileReport({cleared:[{key:'demo-a',into:['world:w:1']},{key:'demo-b',into:['world:w:2']}],closed:[{id:'world:w:2',title:'closed'}]},items,[{itemId:'a',status:'applied'},{itemId:'b',status:'skipped'}]);
    assert.deepEqual(report.cleared.map(r=>r.key),['demo-a']);assert.deepEqual(report.retained.map(r=>r.key),['demo-b']);assert.deepEqual(report.closed,[]);
});
test('closing sections in a shared world entry records only removed formal sections and preserves each closed id',()=>{
    const item={id:'a',target:{id:'world:w:1'},action:'replace',before:{content:'## S-001 合成甲\n旧甲\n## S-002 合成乙\n旧乙\n## P-001 合成人物\n保留'},after:{content:'## P-001 合成人物\n保留'}};
    const closed=[{id:'world:w:1',entryId:'S-001',title:'S-001 合成甲'},{id:'world:w:1',entryId:'S-002',title:'S-002 合成乙'},{id:'world:w:1',entryId:'P-001',title:'P-001 合成人物'}];
    const savedReport=reconcileReport({closed},[item],[{itemId:'a',status:'applied'}]);
    assert.deepEqual(savedReport.closed,closed.slice(0,2));
    assert.deepEqual(aggregateReport([{status:'saved',savedReport}]).closed,closed.slice(0,2));
    assert.deepEqual(reconcileReport({closed},[item],[{itemId:'a',status:'skipped'}]).closed,[]);
});
test('new formal ids resolve to unique created world targets',()=>{
    const items=[{id:'a',target:{id:'world:w:3'},action:'create',after:{content:'S-003 合成记录',metadata:{comment:'S-003 合成记录'}}}];
    const report=reconcileReport({cleared:[{key:'demo',into:['S-003']}]},items,[{itemId:'a',status:'applied'}]);
    assert.deepEqual(report.cleared[0].into,['world:w:3']);
});
test('retained rolling keys survive across tasks and no raw rolling deletion is generated',()=>{
    const report=aggregateReport([{status:'saved',savedReport:{cleared:[{key:'a',into:['world:w:1']}],retained:[{key:'b',reason:'进行中',into:['world:w:2']}],closed:[]}}],[{key:'a',into:[]},{key:'carried',reason:'待处理',into:[]}]);
    assert.deepEqual(report.retained.map(r=>r.key),['carried','b']);
    assert.match(reportMarkdown(report),/本次清除/);assert.match(reportMarkdown(report),/已整理部分/);
});
test('planning requires bounded, meaningful batches and exposes allowed books',()=>{
    assert.throws(()=>validatePlan({batches:[]}));assert.throws(()=>validatePlan({batches:[{title:'empty'}]}));
    const plan=validatePlan({batches:[{title:'合成批次',instructions:'整理一项'}]});assert.equal(plan[0].id,'batch-1');
    assert.match(taskInstructions({scope:{worldNames:['合成世界']},enabledWorlds:['合成世界'],batches:[],firstFloor:0,lastFloor:9},settingsWithDefaults(),'plan'),/合成世界/);
});
test('book permissions begin with User/Char and migrate explicit entry choices without enabling other books',()=>{
    const targets=[{id:'user:u:description',kind:'user',selected:true},{id:'world:synthetic:1',kind:'world',world:'甲书',selected:true},{id:'world:global:2',kind:'world',world:'全局书',selected:true}];
    const fresh=materialSelection(targets,{},['甲书','全局书']);
    assert.deepEqual([...fresh.selected],['user:u:description']);assert.deepEqual([...fresh.enabledWorlds],[]);
    const old=materialSelection(targets,{selectedTargetIds:['world:synthetic:1']},['甲书','全局书']);
    assert.deepEqual([...old.enabledWorlds],['甲书'],'actual target identity takes precedence over an encoded fixture ID');
    const disabled=materialSelection(targets,{selectedTargetIds:['world:synthetic:1'],enabledWorlds:[]},['甲书','全局书']);
    assert.deepEqual([...disabled.selected],[]);assert.deepEqual([...disabled.enabledWorlds],[]);
    const blank=materialSelection(targets,{selectedTargetIds:[],enabledWorlds:['甲书']},['甲书','全局书']);
    assert.deepEqual([...blank.selected],[]);assert.deepEqual([...blank.enabledWorlds],['甲书']);
});
test('legacy tasks expose only books inferred from explicit world entry IDs',()=>{
    const job={scope:{worldNames:['甲:书','未选全局']},selectedTargetIds:['world:'+encodeURIComponent('甲:书')+':3'],batches:[],firstFloor:0,lastFloor:9};
    assert.deepEqual(jobWorldNames(job),['甲:书']);
    const prompt=taskInstructions(job,settingsWithDefaults(),'plan');
    assert.match(prompt,/甲:书/);assert.doesNotMatch(prompt,/未选全局/);
    assert.deepEqual(jobWorldNames({...job,enabledWorlds:[]}),[]);
});
test('diff reconstructs both versions for disjoint edits, emoji and repeated lines',()=>{
    for(const [before,after] of [['甲\n乙\n丙\n','甲\n丁\n丙\n'],['🙂旧段\n相同\n尾旧','🙃新段\n相同\n尾新'],['','新增'],['旧',''],['重复\n'.repeat(5000)+'旧','重复\n'.repeat(5000)+'新']]){
        const parts=diffText(before,after);
        assert.equal(parts.filter(p=>p.type!=='add').map(p=>p.text).join(''),before);
        assert.equal(parts.filter(p=>p.type!=='remove').map(p=>p.text).join(''),after);
        for(const p of parts)assert.equal(p.text.isWellFormed(),true);
    }
});

test('one rolling key accumulates saved destinations across carry, batches and status changes',()=>{
    const carry=[{key:'ongoing',reason:'上次保留',into:['world:w:0']},{key:'untouched',reason:'另一线',into:['world:w:9']}];
    const batches=[
        {status:'saved',savedReport:{retained:[{key:'ongoing',reason:'第一批完成',into:['world:w:1','world:w:0']}]}},
        {status:'saved',savedReport:{cleared:[{key:'ongoing',into:['world:w:2','world:w:1']}]}},
        {status:'review',savedReport:{retained:[{key:'ongoing',reason:'未确认',into:['world:w:unsaved']}]}},
    ];
    const original=structuredClone({carry,batches}),cleared=aggregateReport(batches,carry);
    assert.deepEqual(cleared.cleared,[{key:'ongoing',into:['world:w:0','world:w:1','world:w:2']}]);
    assert.deepEqual(cleared.retained,[carry[1]]);
    const retained=aggregateReport([...batches,{status:'saved',savedReport:{retained:[{key:'ongoing',reason:'后续部分跳过',into:[]}]}}],carry);
    assert.deepEqual(retained.cleared,[]);
    assert.deepEqual(retained.retained.find(r=>r.key==='ongoing'),{key:'ongoing',reason:'后续部分跳过',into:['world:w:0','world:w:1','world:w:2']});
    assert.deepEqual({carry,batches},original,'report aggregation must not rewrite stored carry or batch reports');
});

test('formal sections used by reports count definitions rather than references without content validation',()=>{
    const content='## P-101 合成人物甲\n'+('甲'.repeat(450))+'\n关联 R-202，仅作引用。\n\n## P-102 合成人物乙\n'+('乙'.repeat(450));
    const item={id:'container',target:{id:'world:w:container',kind:'world'},action:'create',before:null,after:{content,metadata:{comment:'人物档案合集'}}};
    assert.ok(content.length>800);
    assert.deepEqual(formalSections(item.after).map(s=>s.id),['P-101','P-102']);
    const duplicate=structuredClone(item);duplicate.after.content+='\n\n## P-101 重复人物\n另一条记录';
    assert.deepEqual(formalSections(duplicate.after).map(s=>s.id),['P-101','P-102','P-101']);
    const tooLong=structuredClone(item);tooLong.after.content='## P-101 合成人物\n'+'甲'.repeat(801);
    assert.equal(formalSections(tooLong.after)[0].content,tooLong.after.content);
});

test('formal report parsing preserves long wording and ordinary container titles; obsolete validation settings are inert',()=>{
    const oldSection='## S-111 合成旧记录\n旧稿已经了结。';
    const before={content:oldSection+'\n\n## S-112 合成新记录\n旧事实',metadata:{comment:'隐藏事实合集'}};
    const after={content:oldSection+'\n\n## S-112 合成新记录\n新增事实',metadata:{comment:'隐藏事实合集'}};
    assert.deepEqual(formalSections(after).map(s=>s.id),['S-111','S-112']);
    assert.equal(formalSections(before)[0].content,oldSection);
    assert.equal(TOOLS.propose.parameters.properties.operations.maxItems,undefined);
    assert.equal(settingsWithDefaults({validateArchiveStyle:true}).validateArchiveStyle,undefined);
});

test('adoption phrases require preceding discussion and preserve edited prompts across upgrades',()=>{
    const job={mode:'archive',messages:[],plan:[]};
    assert.equal(archivePhase(job,'好'),'discuss');
    job.messages.push({role:'assistant',content:'两批方案'});
    for(const input of ['好','可以，开始吧','就这样，开始更新','开始整理','开始归档'])assert.equal(archivePhase(job,input),'plan');
    assert.equal(archivePhase(job,'好，但重分第二批'),'discuss');
    assert.equal(archivePhase(job,'沿用我们刚商量的顺序，着手处理即可'),'negotiate');
    job.plan=[{title:'本批'}];assert.equal(archivePhase(job,'下一批少写背景'),'batchChat');
    const edited={duties:{archive:'我的归档职责'},tasks:{plan:'我的规划提示'}};
    const migrated=settingsWithDefaults({schemaVersion:2,...edited});
    assert.equal(migrated.duties.archive,edited.duties.archive);assert.equal(migrated.tasks.plan,edited.tasks.plan);
    const plain=validatePlan({batches:[{title:'合成',targets:['P-001']}]});
    assert.equal(plain[0].instructions,'');assert.deepEqual(plain[0].targets,['P-001']);
});

test('only unique saved destinations count, with local skips, references, deletions and reused numbers kept distinct',()=>{
    const item=(id,content,action='replace')=>({id,target:{id,kind:'world'},action,after:action==='delete'?null:{content}});
    const batch=(items,report,skipped=[])=>({status:'saved',items,report,outcomes:items.map(i=>({id:i.id,status:skipped.includes(i.id)?'skipped':'applied'}))});
    const row=(key,...into)=>({key,into});
    const a=item('world:w:1','## S-001 合成甲\n正文只引用 S-002');
    const b=item('world:w:2','S-001 另一同号条目'),d=item('world:w:4','R-004 之后删除');
    const first=batch([a,d],{cleared:[row('先前唯一','S-001'),row('仅正文提及','S-002'),row('原目标已移除','world:w:4'),row('仍缺另一去向','S-008')]});
    const second=batch([b,item(d.id,'','delete')],{cleared:[row('同号歧义','S-001'),row('部分匹配',a.target.id,'R-099'),row('空去向'),row('仍缺另一去向',b.target.id)]});
    const third=batch([a],{cleared:[row('本批跳过',a.target.id)]},[a.id]);
    const pending=batch([item('world:w:3','S-002 尚未完成')],{});pending.status='partial';
    const r=reconcileSavedReports([first,second,third,pending]);
    assert.deepEqual(r.cleared,[row('先前唯一',a.target.id)]);
    assert.deepEqual(r.retained.map(r=>[r.key,r.into]),[
        ['仅正文提及',[]],['原目标已移除',[]],['仍缺另一去向',[b.target.id]],['同号歧义',[]],['部分匹配',[a.target.id]],['空去向',[]],['本批跳过',[]],
    ]);
    assert.equal(pending.savedReport,undefined);
});

test('repair tool schemas accept both correction contracts without granting target changes',()=>{
    const schema=TOOLS.repair.parameters;
    assert.equal(schema.additionalProperties,false);
    const [patch,operation]=schema.properties.corrections.items.anyOf;
    assert.deepEqual(patch.required,['id','oldText','newText']);assert.equal(patch.additionalProperties,false);
    assert.deepEqual(operation.required,['id','operation']);assert.equal(operation.additionalProperties,false);
    const fields=operation.properties.operation;
    assert.equal(fields.additionalProperties,false);assert.deepEqual(fields.required,['action']);
    assert.deepEqual(Object.keys(fields.properties),['action','content','metadata','edits']);
    assert.equal(fields.properties.metadata.additionalProperties,false);
    assert.equal(fields.properties.edits.items.additionalProperties,false);
    for(const key of ['target','id','kind','world','uid','avatar','field'])assert.equal(fields.properties[key],undefined);
});

test('repair receipts and prompts expose only unresolved frozen targets and never replay success',()=>{
    const repair={groups:[
        {item:{target:{id:'world:w:1'},title:'待修甲',after:{content:'😀甲段与乙段'}},ranges:[{at:2,end:4,to:'已保留改文'}],
            pending:[{id:'P1.1',oldText:'错误原句',newText:'拟改稿',code:'patch_not_found'}],remaining:[{content:'后续依赖不发出'}]},
        {kind:'operation',item:{target:{id:'world:w:2'},title:'待修乙',after:{content:'冻结乙底稿'}},ranges:[],
            pending:[{id:'P2.op',operation:{action:'replace',metadata:{depth:'bad'}},reason:'深度错误'}],remaining:[]},
        {item:{target:{id:'world:w:3'},title:'已完成目标',after:{content:'不得重复的成功正文'}},ranges:[],pending:[],remaining:[]},
    ]};
    const original=structuredClone(repair),targets=repairTargets(repair);
    assert.deepEqual(targets.map(t=>[t.kind,t.target]),[['patch','world:w:1'],['operation','world:w:2']]);
    assert.deepEqual(targets[0].reserved,[[2,4]]);assert.equal(targets[0].source,'😀甲段与乙段');
    assert.equal(targets[0].remaining,undefined);assert.equal(targets[0].ranges,undefined);
    targets[0].patches[0].newText='被调用方改写';assert.deepEqual(repair,original);
    const prompt=patchRepairPrompt(repair,'保留语气');
    const serialized=JSON.parse(prompt.split('\n\n').find(line=>line.startsWith('[{')));
    assert.deepEqual(serialized,repairTargets(repair));
    assert.doesNotMatch(prompt,/不得重复的成功正文|已保留改文|后续依赖不发出/);
    assert.match(prompt,/自动继续调用 repair_patches/);assert.match(prompt,/成功项.*不得重放/);
    assert.match(prompt,/读取失败.*必须停止/);assert.match(prompt,/workspace\.write_file.*workspace\.finish/);
    assert.match(prompt,/workspace_write_file.*workspace_finish/);assert.match(prompt,/同一轮调用 finish/);
});

test('confirmation retry is confined to its persisted batch and carries factual change details without bodies',()=>{
    const body='不得重发的剧情全文'.repeat(100);
    const job={requestPhase:'edit',firstFloor:10,lastFloor:90,failure:{message:'上一轮确认请求失败'},batches:[
        {id:'old',status:'saved',title:'上批标题',items:[{target:{id:'world:w:old'},after:{content:'上批正文'}}]},
        {id:'current',title:'当前批',explanation:'合并重复线索，保留现有认知差',report:{retained:[{key:'ongoing',reason:'仍在进行',into:['world:w:1']}]},items:[
            {id:'a',target:{id:'world:w:1'},title:'线索',action:'replace',reason:'纠正时间\n合并重复',before:{content:body,metadata:{position:0}},after:{content:body+'变化',metadata:{position:4}}},
            {id:'b',target:{id:'world:w:new'},title:'新增',action:'create',before:null,after:{content:'新条目全文',metadata:{comment:'新增'}}},
            {id:'c',target:{id:'world:w:3'},title:'关闭',action:'delete',before:{content:'删除条目全文'},after:null},
        ]},
    ]};
    const prompt=confirmationPrompt(job,{phase:'edit',batchId:'current',draftRevision:4,planRevision:2});
    const data=JSON.parse(prompt.split('\n\n').find(line=>line.startsWith('{')));
    assert.deepEqual(data.range,{firstFloor:10,lastFloor:90});assert.equal(data.counts,undefined);
    assert.equal(data.status,'draft_pending_review');assert.equal(data.hostWritten,false);
    assert.equal(data.draftRevision,4);assert.equal(data.planRevision,2);assert.equal(data.changes[0].reason,'纠正时间\n合并重复');
    assert.deepEqual(data.changes[0],{id:'a',target:'world:w:1',title:'线索',action:'replace',reason:'纠正时间\n合并重复'});
    assert.equal(data.proposedReport.retained[0].key,'ongoing');assert.equal(data.previousError,'上一轮确认请求失败');
    assert.doesNotMatch(prompt,/不得重发的剧情全文|上批正文|上批标题|新条目全文|删除条目全文/);
    assert.match(prompt,/不再读取剧情/);assert.match(prompt,/待用户审核/);assert.match(prompt,/下一轮保存简短回执/);assert.doesNotMatch(prompt,/逐项说明|各类数量|完整改动说明/);
    assert.throws(()=>confirmationPrompt(job,{batchId:'missing'}),/批次已不存在/);
    job.batches[1].patchRepair={groups:[{pending:[{id:'P1.1'}]}]};
    assert.throws(()=>confirmationPrompt(job,{batchId:'current'}),/仍有待修项目/);
});

test('plan confirmation cannot borrow pending draft content and edit duties retain automatic repair boundaries',()=>{
    const job={mode:'archive',scope:{worldNames:[]},firstFloor:10,lastFloor:90,plan:[{title:'合成批次',targets:['S-001'],instructions:'整理一项'}],
        planExplanation:'合成登记依据',batches:[{id:'future',title:'尚未执行',items:[{target:{id:'never'},after:{content:'不应被当成已登记草案'}}]}]};
    const data=JSON.parse(confirmationPrompt(job,{phase:'plan',planRevision:3}).split('\n\n').find(line=>line.startsWith('{')));
    assert.equal(data.batchId,undefined);assert.equal(data.changes,undefined);assert.equal(data.status,'plan_registered');
    assert.deepEqual(data.plan,job.plan);assert.equal(data.hostWritten,false);
    const settings=settingsWithDefaults({duties:{common:'用户自定职责',archive:'用户归档职责'},tasks:{archiveBatch:'用户执行规则'}});
    const prompt=taskInstructions(job,settings,'edit');
    assert.match(prompt,/用户执行规则/);assert.match(prompt,/普通编辑轮也可使用提供的修补工具/);
    assert.match(prompt,/身份或权限错误.*读取失败.*必须停止/);
    assert.equal(settings.duties.common,'用户自定职责');assert.equal(settings.duties.archive,'用户归档职责');
});

test('unsealed draft recovery exposes thin saved facts and an explicit completion-only proposal',()=>{
    const schema=TOOLS.propose.parameters;
    assert.equal(schema.properties.complete.type,'boolean');assert.ok(!schema.required.includes('complete'));
    assert.equal(schema.properties.operations.minItems,0);
    assert.match(schema.properties.operations.description,/空数组.*complete:true.*已有草案.*没有待修项/);
    const batch={id:'current',title:'合成本批',status:'review',explanation:'保留有效事实，等待补齐剩余目标',
        report:{retained:[{key:'ongoing',reason:'本批尚未完成',into:['world:w:1']}]},items:[
            {target:{id:'world:w:1'},title:'已暂存甲',action:'replace',reason:'纠正原有时间',
                before:{content:'不能重发的旧全文'},after:{content:'不能重发的新全文'}},
            {target:{id:'world:w:new'},title:'已暂存乙',action:'create',before:null,after:{content:'不能重发的新增全文'}},
        ]};
    const job={mode:'archive',scope:{worldNames:[]},firstFloor:10,lastFloor:90,plan:[],batches:[batch]},original=structuredClone(job);
    const marker='本批已持久化的草案摘要：\n';
    for(const mode of ['archive','free']){
        const prompt=taskInstructions({...job,mode},settingsWithDefaults(),'edit'),
            data=JSON.parse(prompt.split('\n\n').find(part=>part.startsWith(marker)).slice(marker.length));
        assert.deepEqual(data,{items:[
            {target:'world:w:1',title:'已暂存甲',action:'replace',reason:'纠正原有时间'},
            {target:'world:w:new',title:'已暂存乙',action:'create',reason:''},
        ],explanation:batch.explanation,report:{cleared:[],retained:batch.report.retained,closed:[]}});
        assert.doesNotMatch(prompt,/不能重发的/);assert.match(prompt,/不得向 propose_changes 重交其中的成功目标/);
        assert.match(prompt,/propose_changes\(\{operations:\[\],complete:true\}\)/);
        assert.match(prompt,/没有任何待修项/);assert.match(prompt,/下一轮写简短回执文件并同轮调用 finish/);
        assert.match(prompt,/固定正文范围：10–90楼/);
    }
    assert.deepEqual(job,original,'recovery prompting must not alter persisted drafts or report');
    for(const phase of ['discuss','plan','batchChat'])assert.doesNotMatch(taskInstructions(job,settingsWithDefaults(),phase),/本批已持久化的草案摘要|operations:\[\],complete:true/);
    for(const change of [{sealedRevision:0},{sealedRevision:3},{items:[]}]){
        const prompt=taskInstructions({...job,batches:[{...batch,...change}]},settingsWithDefaults(),'edit');
        assert.doesNotMatch(prompt,/本批已持久化的草案摘要|operations:\[\],complete:true/);
    }
});

test('draft revision and selective reading schemas keep target identity out of editable arguments',()=>{
    assert.equal(TOOLS.drafts.name,'read_drafts');assert.equal(TOOLS.drafts.parameters.additionalProperties,false);
    assert.deepEqual(Object.keys(TOOLS.drafts.parameters.properties),['ids']);assert.match(TOOLS.drafts.description,/省略 ids 只返回摘要/);
    const schema=TOOLS.revise.parameters,change=schema.properties.changes.items;
    assert.equal(TOOLS.revise.name,'revise_drafts');assert.equal(schema.additionalProperties,false);
    assert.deepEqual(schema.required,['revision','changes']);assert.equal(schema.properties.revision.minimum,0);
    assert.equal(schema.properties.changes.minItems,0);assert.equal(change.additionalProperties,false);
    assert.deepEqual(change.properties.action.enum,['patch','replace','metadata','discard']);
    for(const key of ['target','kind','world','uid','avatar','field','before','after'])assert.equal(change.properties[key],undefined);
    assert.equal(TOOLS.read.parameters.properties.length.maximum,100000);assert.equal(TOOLS.read.parameters.properties.offset.minimum,0);
    assert.deepEqual(TOOLS.read.parameters.properties.fields.items.enum,['content','metadata']);
    assert.equal(TOOLS.read.parameters.properties.versions.additionalProperties.type,'string');
    assert.match(TOOLS.read.description,/unchanged/);assert.match(TOOLS.read.description,/nextOffset/);
    assert.match(TOOLS.propose.parameters.properties.complete.description,/false.*继续工具轮/);
});

test('user-requested draft revision uses current versions and requires a new confirmation without replaying bodies',()=>{
    const batch={id:'b',title:'待审批次',status:'review',sealedRevision:3,draftRevision:3,reply:{revision:3},items:[
        {id:'draft-1',target:{id:'world:w:1'},title:'已暂存条目',action:'replace',reason:'原有目的',before:{content:'宿主原始全文'},after:{content:'当前草案全文'}},
    ]};
    const job={mode:'archive',scope:{worldNames:[]},firstFloor:0,lastFloor:50,batches:[batch],plan:[]},before=structuredClone(job);
    const prompt=taskInstructions(job,settingsWithDefaults(),'revise','修改第一项的语气');
    assert.match(prompt,/旧确认说明保留为历史.*新草案版本需另写简短回执/);
    assert.match(prompt,/read_drafts/);assert.match(prompt,/当前 after/);assert.match(prompt,/draftRevision/);
    assert.match(prompt,/complete:false/);assert.match(prompt,/revision_conflict.*重读/);
    assert.match(prompt,/revision_invalid.*全部未保存.*重新提交整组/);
    assert.match(prompt,/discard 是撤销草案，不是删除宿主/);assert.match(prompt,/不要把草案修订错误交给 repair_patches/);
    assert.match(prompt,/用户本轮要求：\n修改第一项的语气/);
    assert.doesNotMatch(prompt,/宿主原始全文|当前草案全文|propose_changes\(\{operations:\[\],complete:true\}\)/);
    assert.deepEqual(job,before);
});
