import test from 'node:test';
import assert from 'node:assert/strict';
import 'fake-indexeddb/auto';
import * as db from '../lib/db.js';
import { Engine } from '../lib/engine.js';
import { blankBook, blankFolder, digest, identity, matchSource } from '../lib/model.js';

const message = i => ({mes:'合成正文 '+i,send_date:'时间 '+i,name:'甲'});
const note = (id,floor,msg) => ({id,floor,note:'备注 '+id,identity:identity(msg),hash:digest(msg.mes),people:['甲'],folders:['盒子'],tags:['线索']});
function branch(messages) {
    const reads=[], key=crypto.randomUUID();
    const host={key,active:()=>true,sync:async()=>messages.length,size:()=>messages.length,
        read:async(start,end)=>{reads.push([start,end]);return messages.slice(start,end);}};
    return {key,host,reads};
}

test('旧备份跨聊天，移楼只连唯一原文，改写、重复、缺失保留可检索的备注',async()=>{
    const parent=crypto.randomUUID(), messages=Array.from({length:132},(_,i)=>message(i));
    await db.mutateBook(parent,b=>Object.assign(b,{folders:[{...blankFolder('盒子'),names:['信箱']}],
        people:['甲'],personNodes:[{...blankFolder('甲'),pattern:'甲'}],tabNames:['多页']}),true);
    const saved=[5,17,34,65,98,120].map(i=>note(String(i),i,messages[i]));
    for(const n of saved)await db.saveNote(parent,n,()=>{});
    const copy=await db.backup(parent,'dark');
    copy.version=1;delete copy.theme;
    messages[17]={...messages[17],mes:'不同的 swipe'};
    messages[40]=messages[34];messages[34]=message(200);
    messages[8]=messages[65];messages[9]=messages[65];messages[65]=message(201);
    messages.length=110;
    const {key,host,reads}=branch(messages);
    await db.saveNote(key,{...saved[4],note:'分支内已修改'},()=>{});
    const result=await db.restore(key,copy,{host});
    assert.deepEqual([result.imported,result.kept,result.missing,result.reindex,result.theme],[5,1,3,true,undefined]);
    assert.deepEqual([result.book.tabNames,result.book.folders[0].names,result.book.personNodes[0].pattern],[['多页'],['信箱'],'甲']);
    assert.equal(new Set(reads.flatMap(([a,b])=>Array.from({length:b-a},(_,i)=>a+i))).size,110);
    assert.equal(reads.reduce((sum,[a,b])=>sum+b-a,0),110);
    assert.ok(reads.every(([a,b])=>b-a<=32));
    const byId=new Map((await db.list(key,'note',{tag:'线索'})).rows.map(n=>[n.id,n]));
    assert.equal(byId.size,6);
    assert.equal(byId.get('34').floor,40);
    assert.equal(byId.get('5').sourceMatch,'exact');
    assert.equal(byId.get('98').note,'分支内已修改');
    for(const i of [17,65,120]) {
        const n=byId.get(String(i));
        assert.equal(n.sourceMatch,'missing');assert.equal(n.note,'备注 '+i);
        assert.equal(matchSource(n,messages[i]),false);
    }
    assert.equal((await db.backup(parent)).notes.find(n=>n.id==='34').floor,34);
    const detached=byId.get('17');
    await db.saveNote(key,{...detached,note:'子分支备注',tags:['新标签']},()=>{});
    messages[17]=message(17);
    const again=await db.restore(key,copy,{host});
    assert.deepEqual([again.imported,again.kept,again.reindex],[1,5,false]);
    const [linked]=(await db.list(key,'note',{tag:'新标签'})).rows;
    assert.equal(linked.sourceMatch,'exact');assert.equal(linked.note,'子分支备注');
    messages[17]={...messages[17],mes:'同身份的另一个版本'};
    assert.equal(matchSource(linked,messages[17]),false);
    await db.restore(key,copy,{host});
    const [unlinked]=(await db.list(key,'note',{tag:'新标签'})).rows;
    assert.equal(unlinked.sourceMatch,'missing');assert.equal(unlinked.note,'子分支备注');
});

test('共享楼层只读取涉及的页，单独恢复主题不启动索引，切聊天或文件错误均不写入',async()=>{
    const messages=Array.from({length:4096},(_,i)=>message(i)), {key,host,reads}=branch(messages);
    const copy={format:'mnemosyne-notes',version:2,theme:'neon',chat:'parent',book:blankBook(),
        notes:[note('a',64,messages[64]),note('b',65,messages[65])]};
    const engine=new Engine(host,{changed(){}},{stop(){}});
    await engine.init();
    engine.parser.stop=()=>assert.fail('规则未变时不应重启识别线程');
    const progress=await db.getProgress(key);
    const same=await engine.restoreBackup(copy);
    assert.equal(same.reindex,false);assert.equal(same.theme,'neon');
    assert.deepEqual(await db.getProgress(key),progress);
    assert.deepEqual(reads,[[64,96]]);
    await engine.restoreBackup({...copy,notes:[]});
    assert.deepEqual(reads,[[64,96]]);
    const bad={...copy,book:{...copy.book,ignoreAttrs:['[]']}};
    await assert.rejects(engine.restoreBackup(bad),/过滤标记/);
    const snapshot=await db.backup(key,'light');
    host.read=async(a,b)=>{host.active=()=>false;return messages.slice(a,b);};
    await assert.rejects(engine.restoreBackup({...copy,notes:[note('new',1,messages[1])]}),/已取消/);
    assert.deepEqual(await db.backup(key,'light'),snapshot);
    await db.restore(key,{...snapshot,notes:[{...snapshot.notes[0],note:'同档恢复'}]});
    assert.equal((await db.notesAt(key,snapshot.notes[0].floor))[0].note,'同档恢复');
});
