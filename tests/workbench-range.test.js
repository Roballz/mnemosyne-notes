import test from 'node:test';
import assert from 'node:assert/strict';
import 'fake-indexeddb/auto';
import { Host } from '../lib/host.js';
import { WorkbenchController } from '../lib/workbench/controller.js';
import { captureWorkbenchContext, captureTaskContextSeed, assembleWorkbenchPrompt, runtimeCapture } from '../lib/workbench/context.js';
import { captureHistory } from '../lib/workbench/memory.js';
import { settingsWithDefaults } from '../lib/workbench/model.js';
import { snapshotText } from '../lib/workbench/tt.js';
import * as storage from '../lib/workbench/store.js';

const clone = value => structuredClone(value);
let sequence = 0;
function fixture(t) {
    const prior = { st: globalThis.SillyTavern, tt: globalThis.__TAURITAVERN__, memory: globalThis.STMnemosyne };
    t.after(() => { globalThis.SillyTavern = prior.st; globalThis.__TAURITAVERN__ = prior.tt; globalThis.STMnemosyne = prior.memory; });
    const fileName = 'range-' + (++sequence), ref = { kind: 'character', characterId: 'c.png', fileName };
    const scope = { chatKey: JSON.stringify(['character', 'c.png', fileName]), chatRef: ref,
        characterAvatar: 'c.png', personaAvatar: 'u.png', worldNames: ['w'] };
    const chat = Array.from({ length: 2202 }, (_, floor) => ({ name: floor % 2 ? 'Char' : 'User', is_user: floor % 2 === 0,
        mes: floor === 2201 ? '<rolling key="cutoff">截止楼的进行中事实</rolling>' : '合成正文 ' + floor }));
    chat.at(-1).swipes = ['合成旧版本', chat.at(-1).mes]; chat.at(-1).swipe_id = 1;
    const ctx = { chat, getCurrentChatId: () => fileName, characterId: 0, characters: [{ avatar: 'c.png', chat: fileName }] };
    const counters = { macro: 0, presets: 0, history: 0, ranges: [] }, assemblies = [], requests = [];
    const selected = [{ id: 'world:w:1', kind: 'world', world: 'w', uid: 1, title: 'S-001 合成条目',
        content: '已选世界书内容', metadata: { constant: true, position: 0 } }];
    const macro = { engine: 'new', names: { user: 'User', char: 'Char' }, character: { personaPosition: 0, description: '不该复制的未选设定' },
        chat: { lastMessage: chat.at(-1).mes, lastMessageId: 2201, lastSwipeId: 2, currentSwipeId: 2, idHash: 7 },
        state: { input: '未发送的正文输入', lastGenerationType: 'normal', ephemeralStoppingStrings: [] },
        settings: { context: {}, reasoning: {} }, system: {}, now: 100,
        variables: { local: { rolling: '冻结的局部变量' }, global: { rolling: '冻结的全局变量' } },
        extra: { synthetic: '冻结的扩展宏资料' }, extensionPrompts: {}, bannedWords: [] };
    const preset = { prompts: [{ identifier: 'main', content: '原预设 {{getvar::rolling}} {{getglobalvar::rolling}} {{lastMessage}} {{synthetic}}' }] };
    let historyText = '截止起点之前的已核实摘要', failHistory = false;
    const api = { chat: { current: { ref: () => ref, windowInfo: async () => ({ totalCount: chat.length, windowStartIndex: 0 }) },
        open: () => ({ stableId: async () => 'stable-' + fileName }) }, agent: { promptAssembly: { buildSnapshot: async input => {
            assemblies.push(clone(input));
            const frozen = input.frozenRunInputSnapshot, p = frozen.promptInputs, m = frozen.macroContext;
            // The broker is a host boundary fixture, not the range implementation.
            // TT 85dc990's createMacroContextFromSnapshot uses snapshot.variables;
            // built-in getvar/getglobalvar/lastMessage resolve only that context.
            const expand = text => String(text ?? '').replace(/\{\{getvar::rolling\}\}/g, frozen.variables.local.rolling)
                .replace(/\{\{getglobalvar::rolling\}\}/g, frozen.variables.global.rolling)
                .replace(/\{\{lastMessage\}\}/g, m.chat.lastMessage).replace(/\{\{synthetic\}\}/g, m.extra.synthetic);
            const materials = [p.charDescription, p.charPersonality, p.scenario, m.characterTemplates.persona,
                p.worldInfoBefore, p.worldInfoAfter, ...Object.values(p.extensionPrompts).map(value => value.value)];
            const messages = [input.agentSystemPrompt, input.agentTaskPrompt,
                ...(input.settings.prompts ?? []).map(prompt => expand(prompt.content)), ...materials.filter(Boolean)]
                .map(content => ({ role: 'system', content }));
            messages.push(...clone(p.messages).reverse());
            return { promptSnapshot: { messages }, frozenRunInputSnapshot: clone(frozen) };
        } } } };
    const runtime = { api, script: { main_api: 'openai', extension_prompts: {} },
        macros: { captureContext: () => { counters.macro++; return clone(macro); } },
        openai: { oai_settings: { chat_completion_source: 'custom', custom_model: 'synthetic', proxy_password: 'private-connection-only' },
            getChatCompletionModel: value => value.custom_model,
            normalizeChatCompletionSettingsForPromptAssembly: value => ({ prompts: [{ identifier: 'main', content: 'Default' }], ...clone(value) }) },
        presets: { getPresetManager: () => ({ getCompletionPresetByName: () => { counters.presets++; return clone(preset); } }) },
        secrets: { resolveSecretKey: () => 'secret', secret_state: {} },
        frozen: {
            buildCurrentModelConnectionSnapshot: async ({ settings }) => ({ settings: clone(settings) }),
            buildSettingsWithCurrentModelConnectionSnapshot: async (settings, connection) => ({ ...clone(settings), ...clone(connection.settings) }),
            updateFrozenMacroContext: (snapshot, value, { characterValues }) => {
                const { variables, character, extensionPrompts, bannedWords, ...facts } = value;
                return { ...snapshot, macroContext: { ...clone(facts), characterTemplates: clone(character), character: clone(characterValues) }, variables: clone(variables) };
            },
            buildFrozenRunInputSnapshot: clone,
        } };
    globalThis.SillyTavern = { getContext: () => ctx }; globalThis.__TAURITAVERN__ = { api };
    globalThis.STMnemosyne = { getHistory: async ({ before }) => {
        counters.history++;
        if (failHistory) { failHistory = false; throw Error('合成前情读取失败'); }
        return { apiVersion: 1, before, chat: { id: fileName }, text: historyText, revision: counters.history,
            nodes: [{ id: 'prefix', floorStart: 0, floorEnd: before - 1, text: historyText }], coverage: { complete: true } };
    } };
    const readRange = async options => {
        const host = new Host(scope.chatKey), read = host.read.bind(host);
        host.read = (first, end) => { counters.ranges.push([first, end]); return read(first, end); };
        return captureWorkbenchContext({ ...options, runtime, reader: host });
    };
    const options = { runtime, scope, firstFloor: 2101, lastFloor: 2201, mode: 'archive', presetId: 'Named', selectedTargets: selected,
        historyBlock: historyText, sourceId: 'main', generationSettings: { contextSize: 128000, maxTokens: 4096 } };
    let failRequest = false;
    const c = new WorkbenchController({ storage, latestFloor: async () => chat.length - 1, listPresets: async () => [],
        captureTaskContextSeed: value => captureTaskContextSeed({ ...value, runtime }), captureWorkbenchContext: readRange, captureHistory,
        targets: { captureScope: async () => scope, listTargets: async () => ({ targets: clone(selected), worlds: [{ name: 'w' }] }) },
        runWorkbench: async (capture, request) => {
            const assembled = await assembleWorkbenchPrompt(capture, request.messages);
            requests.push({ capture, assembled, text: snapshotText(assembled.promptSnapshot) });
            if (failRequest) { failRequest = false; throw Error('合成上游临时失败'); }
            if (request.tools.some(tool => tool.name === 'plan_archive')) await request.onTool('plan_archive', {
                batches: [{ title: '第一批', targets: ['world:w:1'], instructions: '整理已知条目' },
                    { title: '第二批', targets: ['world:w:1'], instructions: '整理余下条目' }],
            });
            return { text: '合成范围规划' };
        },
    });
    Object.assign(c, { scope, settings: settingsWithDefaults({ presetId: 'Named' }),
        state: { mode: 'archive', archivedFloor: 2101, throughFloor: 2201 }, targets: clone(selected), worlds: [{ name: 'w' }],
        selected: new Set(['world:w:1']), enabledWorlds: new Set(['w']), lastFloor: 2201 });
    const append = () => {
        chat.push({ name: 'User', is_user: true, mes: '<rolling key="future-2202">范围外事实2202</rolling>' },
            { name: 'Char', is_user: false, mes: '<rolling key="future-2203">范围外事实2203</rolling>', swipes: ['future'], swipe_id: 0 });
        macro.variables.local.rolling = '后来出现的局部变量'; macro.variables.global.rolling = '后来出现的全局变量';
        macro.extra.synthetic = '后来出现的扩展宏资料'; macro.chat.lastMessage = chat.at(-1).mes;
        macro.chat.lastMessageId = 2203; macro.chat.lastSwipeId = 1; macro.chat.currentSwipeId = 1;
        preset.prompts[0].content = '后来修改的预设 {{getvar::rolling}}'; historyText = '后来更新的摘要';
    };
    return { c, options, runtime, counters, assemblies, requests, chat, scope, append, readRange,
        failNextRequest: () => { failRequest = true; }, failNextHistory: () => { failHistory = true; } };
}

const noFuture = (text, pattern = /范围外事实220[23]|future-220[23]|后来出现|后来修改|后来更新/) =>
    assert.equal(text.match(pattern)?.[0], undefined, 'fixed task leaked newer context');

test('fixed range checkpoint protects body, history, variables and preset inputs on both API paths', async t => {
    const h = fixture(t), original = await h.readRange(h.options), checkpoint = original.taskContext;
    h.append();
    for (const sourceId of ['main', 'own']) {
        const capture = await h.readRange({ ...h.options, sourceId, channel: { model: 'synthetic' }, taskContext: checkpoint,
            historyBlock: '后来更新的摘要' });
        assert.equal(capture.taskContext, checkpoint);
        assert.deepEqual(capture.rawMessages.map(message => message.floor), Array.from({ length: 101 }, (_, index) => 2101 + index));
        const assembled = await assembleWorkbenchPrompt(capture, [{ role: 'user', content: '继续当前批次' }]);
        const text = snapshotText(assembled.promptSnapshot); noFuture(text);
        assert.match(text, /冻结的局部变量.*冻结的全局变量/); assert.match(text, /截止起点之前的已核实摘要/);
        const chat = runtimeCapture(capture).macro.chat;
        assert.equal(chat.lastMessageId, 2201); assert.equal(chat.lastSwipeId, 2); assert.equal(chat.currentSwipeId, 2);
        assert.equal(chat.allChatRange, '2101-2201'); noFuture(JSON.stringify(runtimeCapture(capture).frozen));
    }
    assert.equal(h.counters.macro, 1); assert.equal(h.counters.presets, 1);
    assert.ok(h.counters.ranges.every(([first, end]) => first === 2101 && end === 2202));
    assert.doesNotMatch(JSON.stringify(checkpoint), /private-connection-only|不该复制的未选设定|未发送的正文输入/);
    const nextTask = await h.readRange({ ...h.options, lastFloor: 2203, historyBlock: '后来更新的摘要' });
    const fresh = snapshotText((await assembleWorkbenchPrompt(nextTask, [])).promptSnapshot);
    assert.match(fresh, /范围外事实2203/); assert.match(fresh, /后来出现的局部变量/);
});

test('a seed freezes macros before asynchronous preparation and gains history only once', async t => {
    const h = fixture(t), seed = await captureTaskContextSeed(h.options);
    assert.equal(seed.historyCaptured, false); h.append();
    const capture = await h.readRange({ ...h.options, taskContext: seed });
    assert.equal(capture.taskContext.historyCaptured, true);
    noFuture(snapshotText((await assembleWorkbenchPrompt(capture, [])).promptSnapshot));
    const only = await h.readRange({ ...h.options, taskContext: capture.taskContext, discussionOnly: true });
    assert.deepEqual(only.rawMessages, []); assert.equal(only.historyBlock, '');
    noFuture(snapshotText((await assembleWorkbenchPrompt(only, [{ role: 'user', content: '登记已有方案' }])).promptSnapshot));
    assert.equal(h.counters.macro, 1);
});

test('context checkpoints cannot cross chats or change the locked range', async t => {
    const h = fixture(t), capture = await h.readRange(h.options);
    await assert.rejects(h.readRange({ ...h.options, taskContext: capture.taskContext, lastFloor: 2200 }), /快照.*不匹配/);
    await assert.rejects(h.readRange({ ...h.options, taskContext: { ...capture.taskContext, chatKey: 'other' } }), /快照.*不匹配/);
});

test('first ordinary planning retry keeps its task checkpoint after new floors, including after reload', async t => {
    const h = fixture(t); h.failNextRequest(); await h.c.send('整理2101到2201');
    assert.equal(h.c.job.status, 'interrupted'); assert.equal(h.requests.length, 1);
    const jobId = h.c.job.id; h.append();
    await h.c.resume(jobId); h.c.taskContext = null;
    await h.c.send('', { retry: true });
    assert.equal(h.c.job.id, jobId); assert.equal(h.c.job.lastFloor, 2201); assert.equal(h.c.job.status, 'discussion');
    assert.equal(h.requests.length, 2); noFuture(h.requests.at(-1).text);
    assert.equal(h.counters.macro, 1); assert.equal(h.counters.history, 1);
    assert.ok(h.counters.ranges.every(([first, end]) => first === 2101 && end === 2202));
    assert.equal(Object.hasOwn(h.c.job, 'taskContext'), false, 'the full checkpoint must not inflate every job write');
});

test('preparation failure retains the macro seed before any model request', async t => {
    const h = fixture(t); h.failNextHistory(); await h.c.send('提出范围规划');
    assert.equal(h.requests.length, 0); assert.match(h.c.job.error, /前情读取失败/);
    const id = h.c.job.id; h.append(); await h.c.resume(id); h.c.taskContext = null;
    await h.c.send('', { retry: true });
    assert.equal(h.requests.length, 1); assert.equal(h.c.job.status, 'discussion');
    noFuture(h.requests[0].text, /范围外事实220[23]|后来出现|后来修改/);
    assert.equal(h.counters.macro, 1); assert.equal(h.counters.history, 2);
});

test('a durable seed is recovered when a page closes before the job reference is saved', async t => {
    const h = fixture(t); await h.c.newJob();
    const seed = await captureTaskContextSeed(h.options);
    await storage.putTaskContext(h.c.job.id, { version: 1, scopeKey: h.scope.chatKey, context: seed, history: null });
    assert.equal(h.c.job.taskContextVersion, undefined); h.append();
    await h.c.send('继续首次规划');
    assert.equal(h.requests.length, 1);
    noFuture(h.requests[0].text, /范围外事实220[23]|后来出现|后来修改/);
    assert.equal(h.counters.macro, 1);
});

test('changing a draft range during a preview cannot resurrect its old task context', async t => {
    const h = fixture(t); await h.c.newJob();
    let release, announce;
    const started = new Promise(resolve => { announce = resolve; });
    h.c.api.captureHistory = options => new Promise(resolve => {
        release = async () => resolve(await captureHistory(options)); announce();
    });
    const preview = h.c.preview();
    await Promise.race([started, preview]); assert.ok(release);
    await h.c.saveState({ archivedFloor: 2102 });
    await release(); await assert.rejects(preview, /任务|材料|快照/);
    h.c.api.captureHistory = captureHistory;
    const current = await h.c.preview();
    assert.equal(current.firstFloor, 2102); assert.equal(current.lastFloor, 2201);
    assert.equal(current.taskContext.firstFloor, 2102);
});

test('a preview started during checkpoint clearing waits for the new range instead of restoring the old seed', async t => {
    const h = fixture(t); await h.c.preview();
    let release, announce;
    const cleared = new Promise(resolve => { release = resolve; });
    const clearing = new Promise(resolve => { announce = resolve; });
    h.c.api.storage = { ...storage, clearTaskContext: async id => {
        announce(); await cleared; return storage.clearTaskContext(id);
    } };
    const resetting = h.c.saveState({ archivedFloor: 2102 });
    await clearing;
    const preview = h.c.preview();
    preview.catch(() => {});
    // A real IndexedDB read completes while the queued delete is held. Any
    // unsequenced task read would see this obsolete, still-durable checkpoint.
    const prior = await storage.getTaskContext(h.c.job.id);
    assert.equal(prior.context.firstFloor, 2101);
    release(); await resetting;
    const current = await preview;
    assert.equal(current.taskContext.firstFloor, 2102);
    assert.equal((await storage.getTaskContext(h.c.job.id)).context.firstFloor, 2102);
});

test('double preview from an empty workspace captures one task environment and reads history once', async t => {
    const h = fixture(t);
    const [first, second] = await Promise.all([h.c.preview(), h.c.preview()]);
    assert.equal(first.firstFloor, 2101); assert.equal(second.lastFloor, 2201);
    assert.equal((await storage.listJobs(h.scope)).length, 1);
    assert.equal(h.counters.macro, 1); assert.equal(h.counters.history, 1);
    assert.deepEqual(h.counters.ranges, [[2101, 2202]]);
});

test('registered plan and later batch reuse the cutoff while edits within the source range still stop requests', async t => {
    const h = fixture(t); await h.c.send('提出规划'); await h.c.send('好');
    assert.equal(h.c.job.status, 'planned'); h.append();
    await h.c.send('', { execute: true });
    noFuture(h.requests.at(-1).text); assert.equal(h.c.job.lastFloor, 2201);
    // Advance only the already-existing synthetic batch checkpoint, then exercise
    // the real second-batch capture and source-signature validation.
    h.c.job.batches[0].status = 'saved'; h.c.job.status = 'ready';
    await h.c.send('', { execute: true }); noFuture(h.requests.at(-1).text);
    assert.equal(h.counters.macro, 1); assert.equal(h.counters.history, 1);
    const calls = h.requests.length;
    h.chat[2150].mes = '已编辑原范围正文';
    await h.c.send('', { retry: true });
    assert.equal(h.requests.length, calls); assert.match(h.c.job.error, /原文已变化/);
    await assert.rejects(h.c.verifySource(h.c.job), /原文已变化/);
});

test('author-note injection layout is frozen in the durable task seed without retaining live note text', async t => {
    const h=fixture(t),key='2_floating_prompt',layout={position:1,depth:7,role:1};
    h.runtime.script.extension_prompts[key]={...layout,value:'宿主作者注正文不应进入任务快照'};
    h.options.selectedTargets[0].metadata.position=2;
    const seed=await captureTaskContextSeed(h.options),first=await h.readRange({...h.options,taskContext:seed});
    assert.deepEqual(seed.noteLayout,layout);
    const id='note-layout-'+sequence;
    await storage.putTaskContext(id,{version:1,scopeKey:h.scope.chatKey,context:first.taskContext});
    h.runtime.script.extension_prompts[key]={position:0,depth:99,role:2,value:'后来修改的宿主作者注'};
    const persisted=await storage.getTaskContext(id);
    assert.deepEqual(persisted.context.noteLayout,layout);
    assert.doesNotMatch(JSON.stringify(persisted),/宿主作者注正文|后来修改的宿主作者注/);
    const resumed=await h.readRange({...h.options,taskContext:persisted.context});
    const assembled=await assembleWorkbenchPrompt(resumed,[{role:'user',content:'继续已固定的注入布局'}]);
    const extension=assembled.frozenRunInputSnapshot.promptInputs.extensionPrompts[key];
    assert.deepEqual({position:extension.position,depth:extension.depth,role:extension.role},layout);
    assert.match(extension.value,/已选世界书内容/);
    assert.doesNotMatch(snapshotText(assembled.promptSnapshot),/宿主作者注正文|后来修改的宿主作者注/);
});

test('cleaned source projections reuse stable captures but invalidate on rules and raw changes hidden by cleaning', async t => {
    const h=fixture(t),floor=2150;
    h.chat[floor].mes='保留事实<scratch>首次被清洗掉的内容</scratch>保留结尾';
    h.c.settings.cleanTags=['scratch'];await h.c.newJob();
    const first=await h.c.captureFor(h.c.job,'discuss'),readCount=h.counters.ranges.length;
    const repeated=await h.c.captureFor(h.c.job,'discuss');
    assert.equal(repeated.promptMessages,first.promptMessages,'unchanged raw source and rules reuse the cleaned projection');
    assert.equal(runtimeCapture(repeated).rawHistory,runtimeCapture(first).rawHistory,'unchanged history wrappers are reused too');
    assert.notEqual(repeated.rawMessages,first.rawMessages,'raw source is freshly read for source validation');
    assert.equal(h.counters.ranges.length,readCount+1);
    const text=capture=>capture.promptMessages.find(message=>message.floor===floor).content;
    assert.equal(text(repeated),'保留事实保留结尾');
    h.c.settings.cleanTags=[];
    const unfiltered=await h.c.captureFor(h.c.job,'discuss');
    assert.notEqual(unfiltered.promptMessages,repeated.promptMessages);assert.match(text(unfiltered),/首次被清洗掉的内容/);
    h.c.settings.cleanTags=['scratch'];const filteredAgain=await h.c.captureFor(h.c.job,'discuss');
    let changedCapture;
    h.c.api.captureWorkbenchContext=async options=>{changedCapture=await h.readRange(options);return changedCapture;};
    h.chat[floor].mes='保留事实<scratch>仅被清洗部分发生了变化</scratch>保留结尾';
    await assert.rejects(h.c.captureFor(h.c.job,'discuss'),/原文已变化/);
    assert.notEqual(changedCapture.promptMessages,filteredAgain.promptMessages,'a raw edit must invalidate the projection even when cleaned output is unchanged');
    assert.equal(text(changedCapture),text(filteredAgain));
    assert.match(changedCapture.rawMessages.find(message=>message.floor===floor).content,/仅被清洗部分发生了变化/);
    await assert.rejects(h.c.verifySource(h.c.job),/原文已变化/);
    assert.equal(h.requests.length,0,'changed source is rejected before any model request');
});
