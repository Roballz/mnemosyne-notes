import test from 'node:test';
import assert from 'node:assert/strict';
import { formalSections, reconcileSavedReports, validatePlan } from '../lib/workbench/model.js';
import { promptMaterials } from '../lib/workbench/material-cache.js';

function created(id,content,comment='事件档案合集'){
    return {id:'draft-'+id,target:{id:'world:w:'+id,kind:'world',world:'w',uid:id},
        title:comment,action:'create',before:null,after:{content,metadata:{comment}}};
}
function reportFor(items,report){
    return reconcileSavedReports([{status:'saved',items,report,
        outcomes:items.map(item=>({itemId:item.id,status:'applied'}))}]);
}

test('new E definitions in body or title resolve bare report references to the saved world targets',()=>{
    const body=created(1,'## E-001 事件甲\n已确认的事件事实。');
    const title=created(2,'已确认的另一件事件事实。','E-002 事件乙');
    const result=reportFor([body,title],{cleared:[
        {key:'事件甲记录',into:['E-001']},{key:'事件乙记录',into:['E-002']},
    ]});
    assert.deepEqual(result.cleared,[
        {key:'事件甲记录',into:['world:w:1']},{key:'事件乙记录',into:['world:w:2']},
    ]);
    assert.deepEqual(result.retained,[]);
    assert.deepEqual(formalSections(body.after).map(section=>section.id),['E-001']);
    assert.deepEqual(formalSections(title.after).map(section=>section.id),['E-002']);
});

test('closing one E section in a shared target records only that removed section',()=>{
    const kept='## S-001 持续事实\n保持原文。\n## E-002 未结束事件\n仍须保留。';
    const item={id:'shared',target:{id:'world:w:3',kind:'world'},action:'replace',
        before:{content:'## E-001 已结束事件\n旧事件。\n'+kept,metadata:{comment:'综合档案'}},
        after:{content:kept,metadata:{comment:'综合档案'}}};
    const closed=[
        {id:item.target.id,title:'E-001 已结束事件'},
        {id:item.target.id,title:'E-002 未结束事件',entryId:'E-002'},
        {id:item.target.id,title:'S-001 持续事实',entryId:'S-001'},
    ];
    const result=reportFor([item],{closed});
    assert.deepEqual(result.closed,[closed[0]],'title inference also recognizes the removed E identifier');
    assert.deepEqual(formalSections(item.after).map(section=>section.id),['S-001','E-002']);
    assert.equal(item.after.content,kept,'report reconciliation never rewrites the remaining source');
    const skipped=reconcileSavedReports([{status:'saved',items:[structuredClone(item)],report:{closed},outcomes:[{itemId:item.id,status:'skipped'}]}]);
    assert.deepEqual(skipped.closed,[],'unapplied removal cannot be reported as closed');
});

test('duplicate E identifiers remain ambiguous and ordinary references never become definitions',()=>{
    const duplicates=[created(4,'## E-003 事件甲\n甲。','甲容器'),created(5,'## E-003 事件乙\n乙。','乙容器')];
    const ambiguous=reportFor(duplicates,{cleared:[{key:'重号去向',into:['E-003']}]});
    assert.deepEqual(ambiguous.cleared,[]);
    assert.equal(ambiguous.retained.length,1);assert.deepEqual(ambiguous.retained[0].into,[]);
    const exact=reportFor(duplicates.map(item=>structuredClone(item)),{cleared:[{key:'明确去向',into:['world:w:4']}]});
    assert.deepEqual(exact.cleared,[{key:'明确去向',into:['world:w:4']}]);
    const referenced=created(6,'这里引用 E-007，并未定义该事件。\n## E-008 当前事件\n关联 E-009，仅作正文引用。');
    assert.deepEqual(formalSections(referenced.after).map(section=>section.id),['E-008']);
    const unknown=reportFor([referenced],{cleared:[{key:'只有引用',into:['E-007']}]});
    assert.deepEqual(unknown.cleared,[]);assert.deepEqual(unknown.retained[0].into,[]);
    const bounds={content:'## Q-001 非支持前缀\n## e-001 小写前缀\n## E-01 两位数\n## E-0001 四位数\n## E-010 合法事件\n## S-001 既有事实\n## P-001 既有人物\n## R-001 既有关系',metadata:{comment:'合集'}};
    assert.deepEqual(formalSections(bounds).map(section=>section.id),['E-010','S-001','P-001','R-001']);
});

test('an E plan target in a large selected container is inlined like an S/P/R target',()=>{
    const content='## E-011 本批事件\n'+'事'.repeat(40001);
    const target={id:'world:w:7',kind:'world',world:'w',uid:7,title:'事件合集',content,metadata:{comment:'事件合集'},version:'v1'};
    const unrelated={...target,id:'world:w:8',uid:8,title:'无关合集',content:'## E-012 后续事件\n待处理。',metadata:{comment:'无关合集'},version:'v2'};
    const [batch]=validatePlan({batches:[{title:'本批事件',targets:['E-011']}]});
    const projected=promptMaterials([target,unrelated],{mode:'archive',phase:'edit',batch});
    assert.deepEqual(projected.inline.map(value=>value.id),[target.id]);
    assert.equal(projected.omittedChars,unrelated.content.length);
    assert.match(projected.catalog,/"id":"world:w:7"[^\n]*"inline":true/);
    assert.match(projected.catalog,/"id":"world:w:8"[^\n]*"inline":false/);
    for(const id of ['Q-011','E-11','E-0011']){
        const invalid={...target,content:'## '+id+' 非正式编号\n'+'事'.repeat(40001)};
        assert.deepEqual(promptMaterials([invalid],{mode:'archive',phase:'edit',batch:{targets:[id]}}).inline,[]);
    }
});
