import { parseFilter, validateRule } from './extract.js';
import { blankBook, digest, identity, validToken } from './model.js';

export const themes = [['light','白绿 · 浅色'],['dark','深蓝 · 深色'],['neon','墨绿 · 霓虹']];
const strings = list => Array.isArray(list) && list.every(value => typeof value === 'string');

export function readBackup(data) {
    if (data?.format !== 'mnemosyne-notes' || ![1,2].includes(data.version) ||
        typeof data.chat !== 'string' || !data.chat || !Array.isArray(data.notes) || !Array.isArray(data.book?.folders))
        throw Error('记事簿备份格式不正确');
    const theme = data.version === 2 ? data.theme : undefined;
    if (theme !== undefined && !themes.some(([key]) => key === theme)) throw Error('备份中的主题无效');

    const book = {...blankBook(), ...data.book};
    for (const list of [book.people,book.ignoreAttrs,book.ignoreNames,book.tabNames ?? []])
        if (!strings(list)) throw Error('备份中的人物、过滤或拆分名单无效');
    for (const entry of [...book.folders,...(book.personNodes ?? [])]) {
        if (typeof entry?.name !== 'string' || !strings(entry.names) || (entry.persons != null && !strings(entry.persons)))
            throw Error('备份中的目录格式错误');
        validateRule(entry);
        for (const rule of entry.extra ?? []) {
            if (!strings(rule.names)) throw Error('备份中的识别规则无效');
            validateRule({...rule,pattern:''});
        }
    }
    for (const marker of book.discoveryMarkers ?? []) {
        if (![marker?.tag,marker?.attr].every(v=>typeof v === 'string' && validToken(v))) throw Error('备份中的识别标记无效');
    }
    book.ignoreAttrs.forEach(parseFilter);
    if (![book.startTag,book.endTag].every(v => typeof v === 'string' && validToken(v))) throw Error('备份中的日期标签无效');
    for (const pattern of [book.startPattern,book.endPattern]) if (pattern) {
        if (typeof pattern !== 'string' || pattern.length > 400) throw Error('备份中的日期正则无效');
        new RegExp(pattern,'u');
    }
    if (!Array.isArray(book.tags) || !book.tags.every(t => typeof t?.name === 'string' && Number.isFinite(t.last) && Number.isFinite(t.score)))
        throw Error('备份中的关键词无效');
    const ids = new Set();
    for (const n of data.notes) {
        if (typeof n?.id !== 'string' || !n.id || ids.has(n.id) || !Number.isSafeInteger(n.floor) || n.floor < 0 ||
            (n.slot != null && n.slot !== 0) || !strings(n.tags) || !strings(n.people) || !strings(n.folders))
            throw Error('收藏记录格式错误');
        ids.add(n.id);
    }
    return {chat:data.chat,book,notes:data.notes,theme};
}

// Only changes that affect extracted message rows require rebuilding the index.
export function sameIndexRules(a,b) {
    for (const key of ['folders','personNodes','discoveryMarkers','ignoreAttrs','ignoreNames','tabNames'])
        if (JSON.stringify(a[key] ?? []) !== JSON.stringify(b[key] ?? [])) return false;
    return ['startTag','endTag','startPattern','endPattern'].every(key => (a[key] || '') === (b[key] || ''));
}

// Check bookmarked pages first. If a source moved, search the remaining pages
// once for all unresolved notes, retaining only counts and floor numbers.
export async function locateNotes(notes, host, active) {
    const matches = new Map(), originalPages = new Set(), pageSize = 32;
    const cursor = {}; // A concurrent background scan keeps its own native history page.
    const total = notes.length ? await host.sync() : 0;
    const locators = notes.map(note => {
        if (!note.hash) return null;
        const author = note.identity || '';
        if (!matches.has(author)) matches.set(author,new Map());
        const hashes = matches.get(author);
        if (!hashes.has(note.hash)) hashes.set(note.hash,{count:0, floor:-1, expected:new Set(), confirmed:new Set()});
        const hit = hashes.get(note.hash);
        if (note.floor < total) {
            hit.expected.add(note.floor);
            originalPages.add(note.floor - note.floor % pageSize);
        }
        return hit;
    });
    async function inspect(start) {
        if (!active()) throw Error('聊天已切换，导入已取消');
        const messages = await host.read(start,Math.min(start+pageSize,total),cursor);
        for (const [i,msg] of messages.entries()) {
            const author = identity(msg), marked = author && matches.get(author), legacy = matches.get('');
            if (!marked && !legacy) continue;
            const hash = digest(msg.mes), floor = start+i;
            for (const hit of [marked && marked.get(hash),legacy?.get(hash)]) if (hit) {
                hit.count++;
                hit.floor = floor;
                if (hit.expected.has(floor)) hit.confirmed.add(floor);
            }
        }
        await new Promise(resolve=>setTimeout(resolve,0));
    }
    for (const page of [...originalPages].sort((a,b)=>b-a)) await inspect(page);
    if (locators.some((hit,i)=>hit && !hit.confirmed.has(notes[i].floor))) {
        for (let end=total; end>0;) {
            const start = Math.floor((end-1)/pageSize)*pageSize;
            if (!originalPages.has(start)) await inspect(start);
            end = start;
        }
    }
    if (!active()) throw Error('聊天已切换，导入已取消');
    return notes.map((note,i) => {
        const hit = locators[i];
        if (hit?.confirmed.has(note.floor)) return {...note,sourceMatch:'exact'};
        if (hit?.count === 1) return {...note,floor:hit.floor,sourceMatch:'exact'};
        return {...note,sourceMatch:'missing'};
    });
}
