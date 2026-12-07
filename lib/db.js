import { locateNotes, readBackup, sameIndexRules } from './backup.js';
import { splitPeople } from './catalog.js';
import { blankBook, unique } from './model.js';
const pending = req => new Promise((resolve,reject) => {
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
});
const finish = tx => new Promise((resolve,reject) => {
    tx.oncomplete = resolve;
    tx.onabort = tx.onerror = () => reject(tx.error || Error('记事簿写入已取消'));
});
const range = (...parts) => IDBKeyRange.bound(parts, [...parts, []]);
let connection;
export function database() {
    if (!connection) connection = new Promise((resolve,reject) => {
        const req = indexedDB.open('mnemosyne-notes-v1', 2);
        req.onupgradeneeded = () => {
            const db = req.result;
            if (!db.objectStoreNames.contains('meta')) db.createObjectStore('meta');
            if (!db.objectStoreNames.contains('items')) {
                const s = db.createObjectStore('items', {keyPath:'key'});
                s.createIndex('order', 'order', {unique:true});
                s.createIndex('facets', 'facets', {multiEntry:true});
                s.createIndex('filteredOrder', 'filteredOrder', {multiEntry:true});
            }
            if (!db.objectStoreNames.contains('workbenchJobs')) {
                const s = db.createObjectStore('workbenchJobs', {keyPath:'id'});
                s.createIndex('scopeTime', ['scopeKey','updatedAt','id']);
            }
            if (!db.objectStoreNames.contains('workbenchSnapshots')) {
                const s = db.createObjectStore('workbenchSnapshots', {keyPath:'id'});
                s.createIndex('scopeTime', ['scopeKey','createdAt','id']);
                s.createIndex('expiry', 'retentionTime');
                s.createIndex('batch', ['scopeKey','batchId']);
            }
        };
        req.onsuccess = () => {
            const db = req.result;
            db.onversionchange = () => { db.close(); connection = null; };
            resolve(db);
        };
        req.onerror = () => { connection = null; reject(req.error); };
    });
    return connection;
}
export async function meta(key, fallback) {
    const db = await database();
    return (await pending(db.transaction('meta').objectStore('meta').get(key))) ?? fallback;
}
export async function getBook(chat) {
    const book=await meta(['book',chat],blankBook());
    const legacyPeople = book.folders.some(f=>!f.persons && splitPeople(f.person).length>1);
    if (!legacyPeople && book.peopleRuleVersion === 2) return book;
    const refresh = legacyPeople || book.folders.some(f=>f.parent || f.pattern) || book.personNodes?.some(f=>f.pattern);
    return mutateBook(chat,b=>{
        b.peopleRuleVersion = 2;
        for(const f of b.folders) {
            if(f.persons || splitPeople(f.person).length<2)continue;
            f.persons=splitPeople(f.person);
            b.people=unique([...b.people.filter(p=>p!==f.person),...f.persons]);
        }
    },refresh ? 'existing' : false);
}
export const getProgress = chat => meta(['scan',chat], {next:0,revision:0});
export async function mutateBook(chat, change, invalidate = false, unlinkFolder) {
    const db = await database();
    const tx = db.transaction(['meta','items'], 'readwrite'), committed = finish(tx);
    const store = tx.objectStore('meta');
    const req = store.get(['book',chat]);
    let result, failure;
    req.onsuccess = () => {
        try {
            result = req.result ?? blankBook();
            const hasTaggedChildren = unlinkFolder && result.folders.some(f=>f.parent===unlinkFolder) &&
                result.folders.some(f=>f.name===unlinkFolder && (f.persons || splitPeople(f.person)).length);
            change(result);
            if(unlinkFolder){
                // Visit only manual bookmarks that reference this folder. The same
                // transaction also reparents its children and saves the new rules.
                const items=tx.objectStore('items');
                const refs=items.index('facets').openCursor(IDBKeyRange.only([chat,'note','folder',unlinkFolder]));
                refs.onsuccess=()=>{
                    const cursor=refs.result;
                    if(!cursor)return;
                    const row=cursor.value;
                    row.folders=row.folders.filter(key=>key!==unlinkFolder);
                    cursor.update(prepare(chat,'note',row.id,row));
                    cursor.continue();
                };
            }
            if (invalidate) {
                result.revision++;
                if (invalidate === 'existing') {
                    const scan = store.get(['scan',chat]);
                    scan.onsuccess = () => {
                        const prior=scan.result;
                        const folder=unlinkFolder && !hasTaggedChildren && (prior?.revisit==null || prior.revisitFolder===unlinkFolder) ? unlinkFolder : null;
                        store.put({...prior,next:prior?.next || 0,revision:result.revision,revisit:0,revisitFolder:folder},['scan',chat]);
                    };
                } else {
                    tx.objectStore('items').delete(range(chat,'block'));
                    store.put({next:0,revision:result.revision}, ['scan',chat]);
                }
            }
            store.put(result, ['book',chat]);
        } catch (e) { failure = e; tx.abort(); }
    };
    try { await committed; } catch (e) { throw failure || e; }
    return result;
}
function prepare(chat,kind,id,row) {
    const key = [chat,kind,id,row.slot || 0], facets = [];
    const p = row.people.length ? row.people : [''], f = row.folders.length ? row.folders : [''];
    for (const person of p) {
        facets.push([chat,kind,'person',person]);
        for (const folder of f) {
            facets.push([chat,kind,'person/folder',person,folder], [chat,kind,'folder/person',folder,person]);
        }
    }
    for (const folder of f) facets.push([chat,kind,'folder',folder]);
    for (const tag of row.tags || []) facets.push([chat,kind,'tag',tag]);
    const sort = [row.floor,row.slot || 0,String(id)];
    const filteredOrder = facets.filter(k=>k.length===4).map(k=>[...k,...sort]);
    return {...row,key,facets,filteredOrder,order:[chat,kind,...sort]};
}
export async function writeBatch(chat, floors, progress, active) {
    const db = await database();
    if (!active()) return false;
    const tx = db.transaction(['meta','items'], 'readwrite'), committed = finish(tx), items = tx.objectStore('items');
    for (const {floor,rows} of floors) {
        items.delete(range(chat,'block',floor));
        for (const row of rows) items.put(prepare(chat,'block',floor,{...row,floor}));
    }
    if (progress) tx.objectStore('meta').put(progress,['scan',chat]);
    await committed;
    return true;
}
export async function rewind(chat, floor, revision, next) {
    const db = await database(), tx = db.transaction(['meta','items'],'readwrite'), done = finish(tx);
    tx.objectStore('items').delete(IDBKeyRange.bound([chat,'block',floor],[chat,'block',[]]));
    tx.objectStore('meta').put({next:Math.min(next,floor),revision}, ['scan',chat]);
    await done;
}
export async function saveNote(chat,row,updateBook) {
    const db = await database(), tx = db.transaction(['items','meta'],'readwrite'), done = finish(tx);
    tx.objectStore('items').put(prepare(chat,'note',row.id,row));
    const meta = tx.objectStore('meta');
    const request = meta.get(['book',chat]);
    let book;
    request.onsuccess = () => { book = request.result || blankBook(); updateBook(book); meta.put(book,['book',chat]); };
    await done;
    return book;
}
export async function list(chat,kind,filters = {},before,limit = 36, ignoredNames) {
    const db = await database();
    const primary = ['tag','person','folder'].find(dim => filters[dim] != null);
    const prefix = primary ? [chat,kind,primary,filters[primary]] : [chat,kind];
    const index = db.transaction('items').objectStore('items').index(primary ? 'filteredOrder' : 'order');
    const bounds = IDBKeyRange.bound(prefix,before ? [...prefix,...before.slice(2)] : [...prefix,[]],false,!!before);
    const result = [];
    return new Promise((resolve,reject) => {
        const req = index.openCursor(bounds,'prev');
        req.onsuccess = () => {
            const c = req.result;
            if (!c) return resolve({rows:result,more:false});
            const v = c.value;
            const match = (field, key) => filters[key] == null ||
                (v[field]?.length ? v[field] : ['']).includes(filters[key]);
            if (!ignoredNames?.has(v.name) && match('people','person') && match('folders','folder') && match('tags','tag')) {
                if (result.length === limit) return resolve({rows:result,more:true});
                result.push(v);
            }
            c.continue();
        };
        req.onerror = () => reject(req.error);
    });
}
export async function groups(chat,kind,dimension,parent) {
    const db = await database();
    const prefix = parent == null ? [chat,kind,dimension] :
        [chat,kind,dimension === 'folder' ? 'person/folder' : 'folder/person',parent];
    const idx = db.transaction('items').objectStore('items').index('facets');
    return new Promise((resolve,reject) => {
        const out = [], req = idx.openKeyCursor(range(...prefix),'nextunique');
        req.onsuccess = () => {
            const c = req.result;
            if (!c) return resolve(out);
            out.push(c.key.at(-1)); c.continue();
        };
        req.onerror = () => reject(req.error);
    });
}
export async function notesAt(chat,floor) {
    const db = await database();
    return pending(db.transaction('items').objectStore('items').index('order').getAll(range(chat,'note',floor)));
}
export async function backup(chat,theme) {
    const db = await database(), tx = db.transaction(['meta','items']);
    const [book,notes] = await Promise.all([pending(tx.objectStore('meta').get(['book',chat])),
        pending(tx.objectStore('items').getAll(range(chat,'note')))]);
    return {format:'mnemosyne-notes',version:2,chat,theme,book:book || blankBook(),
        notes:notes.map(({key,order,facets,filteredOrder,...n}) => n)};
}

export async function restore(chat,data,{host,active=()=>true,beforeWrite} = {}) {
    const backup = readBackup(data), cross = backup.chat !== chat;
    if (cross && host?.key !== chat) throw Error('导入目标聊天不匹配');
    const notes = cross ? await locateNotes(backup.notes,host,active) : backup.notes;
    const db = await database();
    if (!active()) throw Error('聊天已切换，导入已取消');
    beforeWrite?.(backup.book);
    const tx = db.transaction(['items','meta'],'readwrite'), done = finish(tx);
    const items = tx.objectStore('items'), store = tx.objectStore('meta');
    let imported = 0, kept = 0, missing = 0, book, reindex;
    try {
        const prior = await pending(store.get(['book',chat])) ?? blankBook();
        if (!active()) throw Error('聊天已切换，导入已取消');
        reindex = !sameIndexRules(prior,backup.book);
        book = {...backup.book, revision:prior.revision + Number(reindex)};
        if (reindex) {
            items.delete(range(chat,'block'));
            store.put({next:0,revision:book.revision},['scan',chat]);
        }
        store.put(book,['book',chat]);
        async function write(note) {
            if (cross) {
                const local = await pending(items.get([chat,'note',note.id,0]));
                if (local) {
                    const sameSource = local.sourceMatch && local.identity === note.identity && local.hash === note.hash;
                    if (!sameSource || (local.floor === note.floor && local.sourceMatch === note.sourceMatch)) {
                        kept++;
                        return;
                    }
                    note = {...local,floor:note.floor,sourceMatch:note.sourceMatch};
                }
            }
            await pending(items.put(prepare(chat,'note',note.id,note)));
            imported++;
            if (note.sourceMatch === 'missing') missing++;
        }
        for (let start = 0; start < notes.length; start += 32) {
            if (!active()) throw Error('聊天已切换，导入已取消');
            await Promise.all(notes.slice(start,start+32).map(write));
        }
    } catch(e) { tx.abort(); await done.catch(()=>{}); throw e; }
    await done;
    return {book,reindex,imported,kept,missing,theme:backup.theme};
}

export async function candidateFloors(chat,first,limit=16,folder=null) {
    const db = await database(), items = db.transaction('items').objectStore('items');
    const prefix=folder ? [chat,'block','folder',folder] : [chat,'block'];
    const source=folder ? items.index('filteredOrder') : items;
    const bounds=IDBKeyRange.bound([...prefix,first],[...prefix,[]]);
    return new Promise((resolve,reject) => {
        const rows=[], req=source.openKeyCursor(bounds);
        req.onsuccess=()=>{
            const c=req.result;
            if(!c||rows.length===limit)return resolve(rows);
            const floor=c.key[prefix.length];rows.push(floor);c.continue([...prefix,floor+1]);
        };
        req.onerror=()=>reject(req.error);
    });
}

export async function removeNote(chat,id) {
    const db=await database(),tx=db.transaction('items','readwrite'),done=finish(tx);
    tx.objectStore('items').delete([chat,'note',id,0]);await done;
}

// Font files belong to the reader across chats. Keep the catalog small enough to
// open the picker without reading the files, and commit both records together.
export async function storeFont(id, label, bytes) {
    const db = await database();
    const tx = db.transaction('meta', 'readwrite'), done = finish(tx);
    const store = tx.objectStore('meta'), catalog = store.get('fontCatalog');
    catalog.onsuccess = () => {
        const entries = (catalog.result || []).filter(entry => entry.id !== id);
        if (bytes) {
            entries.push({id, label});
            store.put(bytes, ['fontFile', id]);
        } else store.delete(['fontFile', id]);
        store.put(entries, 'fontCatalog');
    };
    await done;
}
