import test from 'node:test';
import assert from 'node:assert/strict';
import { WorkbenchController } from '../lib/workbench/controller.js';
import { captureWorkbenchContext, captureTaskContextSeed } from '../lib/workbench/context.js';
import { runWorkbench } from '../lib/workbench/llm.js';
import { settingsWithDefaults } from '../lib/workbench/model.js';
import { prepareOperations, repairPatchGroups } from '../lib/workbench/targets.js';
import { WORKBENCH_OUTPUT_PATH } from '../lib/workbench/tt.js';

const copy = value => structuredClone(value);
const deferred = () => {
    let resolve, reject;
    const promise = new Promise((yes, no) => { resolve = yes; reject = no; });
    return { promise, resolve, reject };
};
const tick = () => new Promise(resolve => setImmediate(resolve));
async function until(predicate, label) {
    const deadline=Date.now()+1500;
    while(!predicate()&&Date.now()<deadline)await new Promise(resolve=>setTimeout(resolve,1));
    assert.ok(predicate(), label);
}
const toolTurn = toolCalls => ({ text: '', toolCalls, finishReason: 'tool_calls' });
const propose = (id, operations, report) => ({ id, name: 'propose_changes', arguments: { operations, ...(report ? { report } : {}) } });
const replyTurn = text => toolTurn([
    { id: 'reply-write', name: 'workspace_write_file', arguments: { path: WORKBENCH_OUTPUT_PATH, content: text } },
    { id: 'reply-finish', name: 'workspace_finish', arguments: { reason: '完整说明已保存，等待人工审核。' } },
]);
const receipts = messages => messages.filter(message => message.role === 'tool').map(message => JSON.parse(message.content));

// Real context, controller, preparation, and runtime. Only TT's prompt/native
// boundary, network responses, and persistence/host storage are synthetic.
function setup(t, sourceId = 'own') {
    const originalST = globalThis.SillyTavern, originalTT = globalThis.__TAURITAVERN__;
    t.after(() => { globalThis.SillyTavern = originalST; globalThis.__TAURITAVERN__ = originalTT; });
    const chat = [{ is_user: true, name: 'User', mes: '整理甲与乙的设定。' }, { is_user: false, name: 'Char', mes: '甲与乙均有新事实。' }];
    const ref = { kind: 'character', characterId: 'c.png', fileName: 'agent-test' };
    const scope = { chatKey: JSON.stringify(['character', 'c.png', 'agent-test']), chatRef: ref, characterAvatar: 'c.png', personaAvatar: 'u.png', worldNames: ['w'] };
    const targets = [
        { id: 'world:w:1', kind: 'world', world: 'w', uid: 1, title: 'S-001 甲', content: '旧内容甲', metadata: { comment: 'S-001 甲', constant: true }, selected: true },
        { id: 'world:w:2', kind: 'world', world: 'w', uid: 2, title: 'S-002 乙', content: '乙前段\n乙后段', metadata: { comment: 'S-002 乙', constant: true }, selected: true },
    ];
    const seen = { requests: [], invocations: [], captures: [], reads: [], hostWrites: [], starts: [], cancelled: [], callbacks: new Map(), subscribers: new Map() };
    const h = { scope, targets, seen, jobs: new Map(), contexts: new Map(), settings: new Map([[scope.chatKey, { mode: 'archive', archivedFloor: 0 }]]), replyText: '甲条目的草案已暂存，等待审核，尚未写入世界书。' };
    let serial = 0;
    const agent = {
        promptAssembly: { buildSnapshot: async input => {
            const frozen = input.frozenRunInputSnapshot, p = frozen.promptInputs;
            const material = [p.charDescription, p.charPersonality, p.scenario, frozen.macroContext.characterTemplates.persona,
                p.worldInfoBefore, p.worldInfoAfter, ...Object.values(p.extensionPrompts).map(value => value.value),
                ...[...p.worldInfoExamples.before, ...p.messageExamples, ...p.worldInfoExamples.after].flat().map(value => value.content)];
            const messages = [{ role: 'system', content: input.agentSystemPrompt }, { role: 'system', content: input.agentTaskPrompt },
                ...material.filter(Boolean).map(content => ({ role: 'system', content })), ...copy(p.messages).reverse()];
            return { promptSnapshot: { messages: messages.map(message => ({ role: message.role, parts: [{ type: 'text', text: message.content }] })), generationParameters: copy(input.settings) }, frozenRunInputSnapshot: copy(frozen) };
        } },
        profiles: { load: async () => ({ profile: { schemaVersion: 5, kind: 'tauritavern.agentProfile', id: 'default-writer', run: {}, tools: {}, delegation: {}, workspace: {}, output: {} } }), save: async () => {} },
        tools: { register: async (definition, execute) => { seen.callbacks.set(definition.name, execute); } },
        startRunWithPromptSnapshot: async input => { seen.starts.push(copy(input)); return { runId: 'native-' + (++serial) }; },
        subscribe: (runId, callback) => { seen.subscribers.set(runId, callback); return () => seen.subscribers.delete(runId); },
        subscribeLiveProjection: () => () => {},
        readWorkspaceFile: async () => ({ text: h.replyText }),
        cancel: async runId => { seen.cancelled.push(runId); return { runId, status: 'cancelling' }; },
    };
    const api = { agent, chat: { current: { ref: () => ref, windowInfo: async () => ({ totalCount: chat.length, windowStartIndex: 0 }) }, open: () => ({ stableId: async () => 'stable-agent-test' }) } };
    const runtime = {
        api, script: { main_api: 'openai', extension_prompts: {} }, power: {},
        openai: { oai_settings: { chat_completion_source: 'custom', custom_model: 'synthetic-model' }, getChatCompletionModel: value => value.custom_model,
            normalizeChatCompletionSettingsForPromptAssembly: value => ({ prompts: [{ identifier: 'main', content: 'Default' }], ...copy(value) }) },
        secrets: { resolveSecretKey: () => 'synthetic-key', secret_state: {} },
        macros: { captureContext: () => ({ engine: 'new', names: { user: 'User', char: 'Char' }, character: { personaPosition: 0 }, chat: {}, state: {}, settings: { context: {}, reasoning: {} }, system: {}, variables: { local: {}, global: {} }, extensionPrompts: {}, now: 1 }) },
        frozen: {
            buildCurrentModelConnectionSnapshot: async ({ settings, model }) => ({ schemaVersion: 1, kind: 'tauritavern.currentModelConnectionSnapshot', settings: { ...copy(settings), model } }),
            buildSettingsWithCurrentModelConnectionSnapshot: async (base, connection) => ({ ...copy(base), ...copy(connection.settings) }),
            updateFrozenMacroContext: (snapshot, macro, { characterValues }) => ({ ...snapshot, macroContext: { ...copy(macro), characterTemplates: copy(macro.character), character: copy(characterValues) }, variables: copy(macro.variables) }),
            buildFrozenRunInputSnapshot: value => ({ schemaVersion: 2, kind: 'tauritavern.agentFrozenRunInputSnapshot', ...copy(value) }),
        },
    };
    globalThis.SillyTavern = { getContext: () => ({ chat, characterId: 0, characters: [{ avatar: 'c.png', chat: 'agent-test' }] }) };
    globalThis.__TAURITAVERN__ = { api };
    const reader = { sync: async () => chat.length, read: async (first, end) => { seen.reads.push([first, end]); return copy(chat.slice(first, end)); } };
    const storage = {
        getSettings: async key => copy(h.settings.get(typeof key === 'string' ? key : key.chatKey) || {}),
        saveSettings: async (key, patch) => { key = typeof key === 'string' ? key : key.chatKey; h.settings.set(key, { ...h.settings.get(key), ...copy(patch) }); },
        putJob: async job => { await h.beforePut?.(job); h.jobs.set(job.id, copy(job)); },
        getJob: async id => copy(h.jobs.get(id)), listJobs: async () => [...h.jobs.values()].map(copy), pruneSnapshots: async () => ({ deleted: 0, hasMore: false }),
        putTaskContext: async (id, context) => { h.contexts.set(id, copy(context)); }, getTaskContext: async id => copy(h.contexts.get(id)),
        saveBatch: async options => {
            seen.hostWrites.push(copy(options));
            return { complete: true, outcomes: options.items.map(item => ({ itemId: item.id, status: item.accepted === false ? 'skipped' : 'applied' })) };
        },
    };
    h.makeController = () => {
        const c = new WorkbenchController({
            storage, latestFloor: async () => chat.length - 1, listPresets: async () => [], getDefaultPreset: async () => '合成工作台提示',
            captureHistory: async () => ({ available: true, text: '固定的合成历史。', coverage: { complete: true } }),
            captureTaskContextSeed: options => captureTaskContextSeed({ ...options, runtime }),
            captureWorkbenchContext: options => { seen.captures.push({ phase: options.discussionOnly ? 'discussion' : 'source' }); return captureWorkbenchContext({ ...options, runtime, reader }); },
            targets: {
                captureScope: async () => copy(scope), listTargets: async () => ({ targets: copy(targets), worlds: [{ name: 'w' }] }),
                prepareOperations: (operations, options) => prepareOperations(operations, { ...options, adapter: { worldEntryTemplate: { role: null, depth: 4, order: 100 } } }),
                repairPatchGroups,
            },
            runWorkbench: (capture, options) => {
                seen.invocations.push({ replyOnly: options.replyOnly, tools: options.tools.map(tool => tool.name), phase: c.job.requestPhase });
                return runWorkbench(capture, { ...options, requestChannel: async (channel, messages, request) => {
                    seen.requests.push({ messages: copy(messages), tools: copy(request.tools), round: request.round });
                    return h.respond(channel, messages, request);
                } });
            },
        });
        Object.assign(c, { scope: copy(scope), settings: settingsWithDefaults({ sourceId, channels: [{ id: 'own', name: '合成 API', url: 'https://example.invalid/v1', model: 'synthetic-model' }], generation: { timeoutSec: 30 } }),
            state: { mode: 'archive', archivedFloor: 0 }, targets: copy(targets), worlds: [{ name: 'w' }], selected: new Set(targets.map(target => target.id)), enabledWorlds: new Set(['w']), lastFloor: chat.length - 1 });
        t.after(() => c.stop());
        return c;
    };
    h.c = h.makeController();
    h.prepare = async () => {
        const job = await h.c.newJob();
        await h.c.onTool(job, 'plan', 'plan_archive', { batches: [{ title: '甲乙设定', targets: targets.map(target => target.id) }] });
        return job;
    };
    return h;
}

test('real controller and provider complete proposal plus confirmation in two requests, with review gated on durable reply', async t => {
    const h = setup(t), job = await h.prepare(), committing = deferred(), release = deferred();
    const text = '本批按第一至第二楼修改 S-001 的正文，保留其属性。共修改一条，草案已暂存，待用户审核；尚未写入世界书。';
    let held = false;
    h.beforePut = async value => {
        if (!held && value.batches[0].reply) { held = true; committing.resolve(); await release.promise; }
    };
    t.after(() => release.resolve());
    h.respond = async () => {
        if (h.seen.requests.length === 1) return toolTurn([propose('draft', [{ action: 'replace', target: h.targets[0].id, content: '新内容甲' }])]);
        assert.equal(h.seen.requests.length, 2);
        assert.equal(h.c.canReview(), false);
        assert.equal(h.jobs.get(job.id).pendingReply.draftRevision, 1);
        return replyTurn(text);
    };
    const pending = h.c.send('', { execute: true });
    await committing.promise;
    assert.equal(h.c.running, true); assert.equal(h.c.canReview(), false);
    assert.equal(h.jobs.get(job.id).batches[0].reply, undefined);
    assert.equal(h.seen.hostWrites.length, 0);
    release.resolve(); await pending;
    assert.equal(job.status, 'review'); assert.equal(h.c.canReview(), true);
    assert.equal(h.c.confirmationText(), text); assert.equal(h.c.currentBatch().reply.path, WORKBENCH_OUTPUT_PATH);
    assert.equal(h.jobs.get(job.id).messages.find(message => message.id === h.c.currentBatch().reply.messageId).content, text);
    assert.equal(h.seen.requests.length, 2); assert.deepEqual(h.seen.requests[0].tools, h.seen.requests[1].tools);
    assert.equal(h.seen.hostWrites.length, 0);
});

test('same-turn success and partial failure repair only the failed checkpoint before the third confirmation request', async t => {
    const h = setup(t), job = await h.prepare(); let successful, failedId;
    const text = '本批修改两条；甲条目保留成功草案，乙条目仅重定位未命中的后段，前段修改保持原样。均待审核，尚未写入世界书。';
    h.respond = async (_, messages) => {
        switch (h.seen.requests.length) {
        case 1:
            return toolTurn([
                propose('good', [{ action: 'replace', target: h.targets[0].id, content: '新内容甲' }], { cleared: [{ key: '甲事实', into: [h.targets[0].id] }] }),
                propose('partial', [{ action: 'patch', target: h.targets[1].id, edits: [{ oldText: '乙前段', newText: '乙前段新' }, { oldText: '误写的乙后段', newText: '乙后段新' }] }]),
            ]);
        case 2: {
            const values = receipts(messages);
            assert.deepEqual(values.map(value => value.status), ['pending_review', 'repair_required']);
            assert.equal(values[1].remaining.length, 1); failedId = values[1].remaining[0];
            assert.deepEqual(values[1].repair[0].patches.map(patch => patch.id), [failedId]);
            successful = copy(h.c.currentBatch().items[0]);
            assert.equal(h.c.currentBatch().items.length, 1); assert.equal(h.c.currentBatch().sealedRevision, undefined);
            assert.equal(h.c.currentBatch().patchRepair.groups[0].ranges.length, 1);
            assert.equal(h.c.canReview(), false); assert.equal(job.pendingReply, undefined);
            return toolTurn([{ id: 'repair', name: 'repair_patches', arguments: { corrections: [{ id: failedId, oldText: '乙后段', newText: '乙后段新' }] } }]);
        }
        case 3:
            assert.deepEqual(h.c.currentBatch().items[0], successful);
            assert.equal(h.c.currentBatch().items[1].after.content, '乙前段新\n乙后段新');
            assert.equal(h.c.currentBatch().patchRepair, undefined);
            assert.equal(receipts(messages).at(-1).status, 'pending_review');
            assert.equal(h.c.canReview(), false);
            return replyTurn(text);
        default: assert.fail('no redundant model request');
        }
    };
    await h.c.send('', { execute: true });
    assert.equal(job.status, 'review'); assert.equal(h.seen.requests.length, 3); assert.equal(h.c.canReview(), true);
    assert.deepEqual(h.c.currentBatch().items[0], successful); assert.equal(h.c.currentBatch().report.cleared.length, 1);
    const sentRepair = h.seen.requests[2].messages.filter(message => message.role === 'assistant' && message.tool_calls).at(-1).tool_calls;
    assert.equal(sentRepair.length, 1); assert.equal(sentRepair[0].function.name, 'repair_patches');
    assert.deepEqual(JSON.parse(sentRepair[0].function.arguments).corrections.map(correction => correction.id), [failedId]);
    assert.equal(h.seen.hostWrites.length, 0);
});

test('reloading after confirmation-only failure retries the saved draft explanation without replaying proposals or source reads', async t => {
    const h = setup(t), job = await h.prepare();
    h.respond = async () => {
        if (h.seen.requests.length === 1) return toolTurn([propose('draft', [{ action: 'replace', target: h.targets[0].id, content: '已持久化的甲稿' }])]);
        throw Error('HTTP 502: confirmation request failed');
    };
    await h.c.send('', { execute: true });
    assert.equal(job.status, 'interrupted'); assert.equal(h.c.canReview(), false); assert.equal(job.pendingReply.phase, 'edit');
    const retained = copy(h.c.currentBatch()), readCount = h.seen.reads.length, original = h.c;
    h.c = h.makeController(); await h.c.resume(job.id);
    assert.notEqual(h.c.job, job); assert.deepEqual(h.c.currentBatch(), retained);
    const text = '补齐本批说明：甲条目正文拟改为已持久化的甲稿，共修改一条。草案仍待审核，未写入宿主。';
    h.respond = async (_, __, request) => {
        assert.deepEqual(request.tools.map(tool => tool.name), ['workspace_write_file', 'workspace_finish']);
        assert.deepEqual(h.c.currentBatch(), retained);
        return replyTurn(text);
    };
    await h.c.send('', { retry: true });
    assert.deepEqual(h.seen.invocations.at(-1), { replyOnly: true, tools: [], phase: 'confirm' });
    assert.equal(h.seen.requests.length, 3); assert.equal(h.seen.reads.length, readCount);
    assert.equal(h.c.job.status, 'review'); assert.equal(h.c.canReview(), true); assert.equal(h.c.confirmationText(), text);
    assert.deepEqual(h.c.currentBatch().items, retained.items); assert.equal(h.c.currentBatch().draftRevision, retained.draftRevision);
    assert.deepEqual(h.c.currentBatch().submissionKeys, retained.submissionKeys); assert.equal(h.c.job.pendingReply, undefined);
    assert.equal(original.activeRun, null); assert.equal(h.seen.hostWrites.length, 0);
});

test('free-mode read-only queries may write their complete explanation in the next provider or native round', async t => {
    for (const sourceId of ['own', 'main']) await t.test(sourceId, async t => {
        const h = setup(t, sourceId); h.c.state.mode = 'free';
        const job = await h.c.newJob(), text = '查询结果：S-001 当前正文是“旧内容甲”。本轮没有提交修改，也没有写入世界书。';
        h.replyText = text;
        const args = { ids: [h.targets[0].id] };
        const native = { claude: { content: [
            { type: 'thinking', thinking: '读取所选条目', signature: 'synthetic-signature' },
            { type: 'tool_use', id: 'read', name: 'read_settings', input: args },
        ], stop_reason: 'tool_use' } };
        h.respond = async (_, messages) => {
            if (h.seen.requests.length === 1) return { ...toolTurn([{ id: 'read', name: 'read_settings', arguments: args }]), native };
            assert.deepEqual(messages.find(message => message.tool_calls)?.native, native);
            assert.equal(h.seen.requests.length, 2); assert.equal(receipts(messages)[0][0].content, h.targets[0].content);
            return replyTurn(text);
        };
        const pending = h.c.send('查询甲条目的当前正文。');
        if (sourceId === 'main') {
            await until(() => h.seen.subscribers.has('native-1'), 'native free query subscribed');
            const event = h.seen.subscribers.get('native-1'), invoke = h.seen.callbacks.get('read_settings');
            const value = await invoke({ ids: [h.targets[0].id] }, { runId: 'native-1', callId: 'read', signal: new AbortController().signal });
            assert.equal(value[0].content, h.targets[0].content);
            event({ type: 'model_completed', payload: { invocationId: 'root', round: 1, toolCallCount: 1 } });
            event({ type: 'tool_call_completed', payload: { invocationId: 'root', round: 1, callId: 'read', name: 'read_settings' } });
            event({ type: 'model_completed', payload: { invocationId: 'root', round: 2, toolCallCount: 2 } });
            event({ type: 'workspace_file_written', payload: { path: WORKBENCH_OUTPUT_PATH, mode: 'overwrite' } });
            event({ type: 'tool_call_completed', payload: { invocationId: 'root', round: 2, callId: 'write', name: 'workspace.write_file' } });
            event({ type: 'tool_call_completed', payload: { invocationId: 'root', round: 2, callId: 'finish', name: 'workspace.finish' } });
            event({ type: 'run_completed', payload: {} });
        }
        await pending;
        assert.equal(job.status, 'discussion'); assert.equal(h.c.canReview(), false); assert.equal(h.c.currentBatch().items.length, 0);
        assert.equal(job.messages.at(-1).content, text); assert.equal(job.messages.at(-1).incomplete, undefined);
        assert.equal(h.seen.hostWrites.length, 0);
        if (sourceId === 'own') assert.equal(h.seen.requests.length, 2);
    });
});

test('early native confirmation permits review, and late finish cannot rewind a saved archive or accept obsolete tools', async t => {
    for (const terminal of ['run_completed', 'run_failed', 'finish_tool_failed']) await t.test(terminal, async t => {
        const h = setup(t, 'main'), job = await h.prepare();
        const pending = h.c.send('', { execute: true });
        await until(() => h.seen.subscribers.has('native-1'), 'native run subscribed');
        const event = h.seen.subscribers.get('native-1'), invoke = h.seen.callbacks.get('propose_changes');
        const emit = (type, payload = {}) => event({ type, payload: { invocationId: 'root', round: 1, ...payload } });
        emit('model_completed', { toolCallCount: 1 });
        await invoke({ operations: [{ action: 'replace', target: h.targets[0].id, content: '审核后写入的甲稿' }], report: { cleared: [{ key: '甲事实', into: [h.targets[0].id] }] } },
            { runId: 'native-1', callId: 'draft', signal: new AbortController().signal });
        emit('tool_call_completed', { callId: 'draft', name: 'propose_changes' });
        await until(() => !!job.pendingReply, 'business round sealed');
        emit('model_completed', { round: 2, toolCallCount: 2 });
        emit('workspace_file_written', { round: 2, path: WORKBENCH_OUTPUT_PATH, mode: 'overwrite' });
        await until(() => h.c.canReview(), 'complete file persisted before native finish');
        assert.equal(h.c.running, true); assert.equal(h.c.confirmationText(), h.replyText); assert.equal(h.seen.hostWrites.length, 0);
        const batchId = h.c.currentBatch().id;
        await h.c.saveReviewed(copy(h.c.currentBatch().items));
        assert.equal(job.status, 'done'); assert.equal(h.settings.get(h.scope.chatKey).archivedFloor, job.lastFloor);
        const reviewed = copy(job.batches.find(batch => batch.id === batchId));
        emit('tool_call_completed', { round: 2, callId: 'write', name: 'workspace.write_file' });
        if (terminal === 'run_completed') emit('tool_call_completed', { round: 2, callId: 'finish', name: 'workspace.finish' });
        if (terminal === 'finish_tool_failed') {
            emit('tool_call_failed', { round: 2, callId: 'finish', toolId: 'builtin:workspace.finish', name: 'workspace.finish', message: 'finish contract rejected after review' });
            event({ type: 'run_cancelled', payload: {} });
        } else event({ type: terminal, payload: terminal === 'run_failed' ? { message: 'HTTP 502: finish failed after review' } : {} });
        await pending;
        assert.equal(job.status, 'done'); assert.equal(job.nativeTerminal, true); assert.deepEqual(job.batches[0], reviewed);
        assert.equal(h.jobs.get(job.id).status, 'done'); assert.equal(h.settings.get(h.scope.chatKey).archivedFloor, job.lastFloor);
        assert.equal(h.seen.hostWrites.length, 1); assert.equal(job.messages.filter(message => message.kind === 'receipt').length, 1);
        await assert.rejects(invoke({ operations: [{ action: 'replace', target: h.targets[1].id, content: '过期回调不得入库' }] },
            { runId: 'native-1', callId: 'late', signal: new AbortController().signal }), /仍在运行|已过期|封存/);
        assert.deepEqual(job.batches[0], reviewed); assert.equal(h.seen.hostWrites.length, 1);
        assert.deepEqual(h.seen.cancelled, terminal === 'finish_tool_failed' ? ['native-1'] : []);
    });
});
