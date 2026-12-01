import test from 'node:test';
import assert from 'node:assert/strict';
import { archiveCacheBreakpoints, GPROXY_CACHE_1H } from '../lib/workbench/prompt-cache.js';
import { toProviderMessages } from '../lib/workbench/tt.js';

const CACHE_5M='GPROXY_MAGIC_STRING_TRIGGER_CACHING_CREATE_49VA1S5V19GR4G89W2V695G9W9GV52W95V198WV5W2FC9DF';
const CACHE_AUTO='GPROXY_MAGIC_STRING_TRIGGER_CACHING_CREATE_7D9ASD7A98SD7A9S8D79ASC98A7FNKJBVV80SCMSHDSIUCH';
const header='<workbench_duties>合成固定职责</workbench_duties>';
const fixedTail='<workbench_floor index="12">合成固定正文</workbench_floor>';
const task={role:'user',content:'请整理当前批的合成条目'};
const options={mode:'archive',header,fixedTail,taskMessages:[task]};
const text=value=>({type:'text',text:value});
const count=snapshot=>toProviderMessages(snapshot).reduce((total,message)=>total+message.content.split(GPROXY_CACHE_1H).length-1,0);
const base=()=>({metadata:{version:1},messages:[
    {role:'system',content:header},{role:'system',content:'合成前情'},
    {role:'assistant',content:fixedTail},task,
]});
function freeze(value){
    if(value&&typeof value==='object'){Object.values(value).forEach(freeze);Object.freeze(value);}return value;
}

test('archive appends at most two whole-message markers without mutating the source or copying unaffected messages',()=>{
    const original=freeze(base()),before=JSON.stringify(original),result=archiveCacheBreakpoints(original,options);
    assert.notEqual(result,original);assert.notEqual(result.messages,original.messages);
    assert.equal(result.metadata,original.metadata);assert.equal(result.messages[1],original.messages[1]);assert.equal(result.messages[3],task);
    assert.notEqual(result.messages[0],original.messages[0]);assert.notEqual(result.messages[2],original.messages[2]);
    assert.equal(result.messages[0].content,header+'\n'+GPROXY_CACHE_1H);
    assert.equal(result.messages[2].content,fixedTail+'\n'+GPROXY_CACHE_1H);assert.equal(count(result),2);
    assert.equal(JSON.stringify(original),before);assert.equal(archiveCacheBreakpoints(result,options),result);
});

test('free mode, missing anchors and empty snapshots preserve the original objects',()=>{
    const snapshot=freeze(base());
    assert.equal(archiveCacheBreakpoints(snapshot,{...options,mode:'free'}),snapshot);
    assert.equal(archiveCacheBreakpoints(snapshot,{mode:'archive'}),snapshot);
    assert.equal(archiveCacheBreakpoints(snapshot,{...options,header:'不存在的固定头',fixedTail:'不存在的尾部'}),snapshot);
    for(const empty of [null,{}, {messages:[]}])assert.equal(archiveCacheBreakpoints(empty,options),empty);
});

test('a task merged before or after either fixed anchor prevents marking that mixed message',()=>{
    for(const [anchor,role] of [[header,'system'],[fixedTail,'assistant']])for(const before of [true,false]){
        const content=before?task.content+'\n'+anchor:anchor+'\n'+task.content;
        const snapshot=freeze({messages:[{role,content}]});
        assert.equal(archiveCacheBreakpoints(snapshot,options),snapshot);
    }
    const nonSystem=freeze({messages:[{role:'user',content:header}]});
    assert.equal(archiveCacheBreakpoints(nonSystem,{...options,fixedTail:''}),nonSystem);
});

test('existing manual one-hour and five-minute markers remain untouched and are not duplicated',()=>{
    for(const marker of [GPROXY_CACHE_1H,CACHE_5M]){
        const snapshot=base();snapshot.messages[0].content=header+'\n'+marker;freeze(snapshot);
        const result=archiveCacheBreakpoints(snapshot,options);
        assert.equal(result.messages[0],snapshot.messages[0]);assert.equal(result.messages[0].content,header+'\n'+marker);
        assert.equal(result.messages[2].content,fixedTail+(marker===GPROXY_CACHE_1H?'\n'+GPROXY_CACHE_1H:''));
        assert.equal(count(result),marker===GPROXY_CACHE_1H?2:0);
        if(marker===CACHE_5M)assert.equal(result,snapshot,'a manual short TTL forbids adding a longer TTL later');
    }
});

test('manual and explicit cache breakpoints share a budget of four, preferring fixed source for the last slot',()=>{
    const existing=[{role:'system',content:'手动固定头\n'+GPROXY_CACHE_1H},
        {role:'system',content:'显式消息断点',cache_control:{type:'ephemeral',ttl:'1h'}},
        {role:'system',parts:[{...text('显式内容块断点'),cache_control:{type:'ephemeral',ttl:'1h'}}]}];
    const snapshot=freeze({messages:[...existing,...base().messages]}),result=archiveCacheBreakpoints(snapshot,options);
    assert.equal(count(result)-count(snapshot),1);assert.equal(result.messages[3],snapshot.messages[3]);
    assert.equal(result.messages[5].content,fixedTail+'\n'+GPROXY_CACHE_1H);
    for(let i=0;i<existing.length;i++)assert.equal(result.messages[i],existing[i]);
    const full=freeze({messages:[...snapshot.messages,{role:'system',parts:[{...text('第四个断点'),prompt_cache_breakpoint:true}]}]});
    assert.equal(archiveCacheBreakpoints(full,options),full);
});

test('earlier short or default TTL markers prevent subsequent one-hour markers on older gproxy versions',()=>{
    const earlier=[
        {role:'system',content:'手动五分钟\n'+CACHE_5M},{role:'system',content:'手动默认\n'+CACHE_AUTO},
        {role:'system',content:'默认TTL',cache_control:{type:'ephemeral'}},
        {role:'system',content:'显式五分钟',cache_control:{type:'ephemeral',ttl:'5m'}},
        {role:'system',content:'宿主三十分钟',prompt_cache_breakpoint:{mode:'explicit',ttl:'30m'}},
        {role:'system',content:'宿主默认TTL',prompt_cache_breakpoint:{mode:'explicit'}},
        {role:'system',content:'默认断点',prompt_cache_breakpoint:true},
        {role:'system',parts:[{...text('内容块默认TTL'),cache_control:{type:'ephemeral'}}]},
        {role:'system',parts:[{...text('内容块默认断点'),prompt_cache_breakpoint:{mode:'explicit',ttl:'30m'}}]},
    ];
    for(const marker of earlier){
        const snapshot=freeze({messages:[marker,...base().messages]});
        assert.equal(archiveCacheBreakpoints(snapshot,options),snapshot);
    }
});

test('host twelve-hour explicit breakpoints map to Claude one-hour and permit following one-hour markers',()=>{
    const marker={role:'system',content:'宿主长TTL',prompt_cache_breakpoint:{mode:'explicit',ttl:'12h'}};
    const snapshot=freeze({messages:[marker,...base().messages]}),result=archiveCacheBreakpoints(snapshot,options);
    assert.equal(count(result),2);assert.equal(result.messages[0],marker);
});

test('a later short TTL still permits earlier one-hour markers',()=>{
    const later={role:'assistant',content:'后续短缓存\n'+CACHE_5M};
    const snapshot=freeze({messages:[...base().messages,later]}),result=archiveCacheBreakpoints(snapshot,options);
    assert.equal(count(result),2);assert.equal(result.messages.at(-1),later);
    assert.equal(result.messages[0].content,header+'\n'+GPROXY_CACHE_1H);
    assert.equal(result.messages[2].content,fixedTail+'\n'+GPROXY_CACHE_1H);
});

test('mixed system ordering stays safe for gproxy original order and native system lifting',()=>{
    const short={role:'user',content:'短缓存\n'+CACHE_5M},head={role:'system',content:header},body={role:'assistant',content:fixedTail};
    const originalOrder=freeze({messages:[short,head,body]});
    assert.equal(archiveCacheBreakpoints(originalOrder,options),originalOrder);
    for(const role of ['system','developer']){
        const messages=[head,body,{...short,role}];
        const snapshot=freeze({messages}),result=archiveCacheBreakpoints(snapshot,options);
        assert.equal(count(result),1);assert.equal(result.messages.find(message=>message.role==='assistant'),body);
        assert.equal(result.messages.find(message=>message.content.startsWith(header)).content,header+'\n'+GPROXY_CACHE_1H);
    }
    const blocked=freeze({messages:[body,{...short,role:'system'},head]});
    assert.equal(archiveCacheBreakpoints(blocked,options),blocked);
});

test('native parts and provider-style multipart content keep the marker at the final text block and flatten consistently',()=>{
    for(const key of ['parts','content']){
        const snapshot=freeze({messages:[{role:'system',[key]:[text(header)]},
            {role:'assistant',name:'合成角色',[key]:[text('合成上文'),text(fixedTail)]},task]});
        const result=archiveCacheBreakpoints(snapshot,options),originalParts=snapshot.messages[1][key],parts=result.messages[1][key];
        assert.notEqual(parts,originalParts);assert.equal(parts[0],originalParts[0]);assert.notEqual(parts[1],originalParts[1]);
        assert.equal(originalParts[1].text,fixedTail);assert.equal(parts[1].text,fixedTail+'\n'+GPROXY_CACHE_1H);
        const provider=toProviderMessages(result);assert.equal(provider[1].name,'合成角色');
        assert.equal(provider[1].content,'合成上文\n'+fixedTail+'\n'+GPROXY_CACHE_1H);assert.equal(count(result),2);
        assert.equal(archiveCacheBreakpoints(result,options),result);
    }
});

test('trailing non-text blocks prevent moving a cache marker across an image',()=>{
    for(const key of ['parts','content']){
        const snapshot=freeze({messages:[
            {role:'system',[key]:[text(header),{type:'image_url',image_url:{url:'data:image/png;base64,synthetic'}}]},
            {role:'assistant',[key]:[text(fixedTail),{type:'image',source:{type:'base64',data:'synthetic'}}]},
        ]});
        assert.equal(archiveCacheBreakpoints(snapshot,options),snapshot);
    }
});

test('identical header and source anchors produce one marker and trailing whitespace remains intact',()=>{
    const content=header+'\n  ',snapshot=freeze({messages:[{role:'system',content}]});
    const result=archiveCacheBreakpoints(snapshot,{...options,fixedTail:header});
    assert.equal(count(result),1);assert.equal(result.messages[0].content,content+'\n'+GPROXY_CACHE_1H);
});
