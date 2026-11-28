import test from 'node:test';
import assert from 'node:assert/strict';
import { WorkbenchController } from '../lib/workbench/controller.js';
import { settingsWithDefaults } from '../lib/workbench/model.js';
import { prepareOperations } from '../lib/workbench/targets.js';

const copy = value => structuredClone(value);
const reply = '甲条目的正文草案已保留，仍待人工审核，尚未写入世界书。';

// Controller, preparation, tool serialization, and recovery are real. The host
// and persistence boundary are small synthetic adapters with explicit failures.
function setup() {
    const scope = { chatKey: 'synthetic-recovery', worldNames: ['w'] };
    const target = { id: 'world:w:1', kind: 'world', world: 'w', uid: 1, title: 'S-001 甲',
        content: '旧内容甲', metadata: { comment: 'S-001 甲', constant: true }, selected: true };
    const h = { jobs: new Map(), settings: {}, requests: [], prepared: [], writes: [], captures: [], target };
    const storage = {
        putJob: async job => { await h.beforePut?.(job); h.jobs.set(job.id, copy(job)); },
        getJob: async id => copy(h.jobs.get(id)),
        getSettings: async () => copy(h.settings),
        saveSettings: async (_, patch) => { Object.assign(h.settings, copy(patch)); },
        saveBatch: async options => { h.writes.push(copy(options)); return { complete: true, outcomes: [] }; },
    };
    h.makeController = () => {
        const c = new WorkbenchController({ storage, latestFloor: async () => 1, getDefaultPreset: async () => '',
            captureTaskContextSeed: async () => null,
            captureHistory: async () => ({ available: true, text: '合成前情', coverage: { complete: true } }),
            captureWorkbenchContext: async options => {
                h.captures.push({ discussionOnly: options.discussionOnly === true });
                return { rawMessages: options.discussionOnly ? [] : [{ floor: 0, role: 'assistant', content: '固定合成正文' }] };
            },
            targets: { captureScope: async () => copy(scope), listTargets: async () => ({ targets: [copy(target)], worlds: [{ name: 'w' }] }),
                prepareOperations: (operations, options) => {
                    h.prepared.push(copy(operations));
                    return prepareOperations(operations, { ...options, adapter: { worldEntryTemplate: { role: null, depth: 4, order: 100 } } });
                } },
            runWorkbench: async (_, options) => {
                h.requests.push({ phase: c.job.requestPhase, replyOnly: options.replyOnly,
                    tools: options.tools.map(tool => tool.name), messages: copy(options.messages) });
                return h.respond(options);
            },
        });
        Object.assign(c, { scope: copy(scope), settings: settingsWithDefaults(), state: { mode: 'archive', archivedFloor: 0 },
            targets: [copy(target)], worlds: [{ name: 'w' }], selected: new Set([target.id]), enabledWorlds: new Set(['w']), lastFloor: 1 });
        return c;
    };
    h.c = h.makeController();
    h.prepare = async () => {
        const job = await h.c.newJob();
        await h.c.onTool(job, 'plan', 'plan_archive', { batches: [{ title: '甲设定', targets: [target.id], instructions: '整理甲' }] });
        return job;
    };
    h.propose = options => options.onTool('propose_changes', {
        operations: [{ action: 'replace', target: target.id, content: '已保留的甲稿', reason: '归并甲的新事实' }],
        explanation: '本批保留甲的条目属性，更新正文。', report: { retained: [{ key: '甲的未完成事项', reason: '继续观察', into: [target.id] }] },
    });
    h.completeRound = (options, value) => options.onToolRoundComplete({
        calls: [{ id: 'synthetic-call', name: 'propose_changes' }], results: [{ id: 'synthetic-call', name: 'propose_changes', value }],
    });
    h.saveReply = async options => { await options.onReply({ text: reply, path: 'output/mnemosyne-workbench.md' }); return { text: reply }; };
    return h;
}

test('a failed seal transaction retains confirmation intent and reload retries only the explanation', async () => {
    const h = setup(), job = await h.prepare(); let failed = false;
    h.beforePut = async value => {
        if (!failed && value.pendingReply) {
            failed = true; assert.equal(h.c.canReview(), false);
            throw Error('合成封印事务失败');
        }
    };
    h.respond = async options => {
        const receipt = await h.propose(options);
        await h.completeRound(options, receipt);
        assert.fail('a rejected seal must not request a confirmation in this run');
    };
    await h.c.send('', { execute: true });
    assert.equal(job.status, 'interrupted'); assert.match(job.error, /封印事务失败/);
    assert.equal(h.c.canReview(), false); assert.equal(job.batches[0].reply, undefined);
    assert.equal(h.jobs.get(job.id).pendingReply.phase, 'edit');
    assert.equal(h.jobs.get(job.id).batches[0].sealedRevision, job.batches[0].draftRevision);
    const items = copy(job.batches[0].items), revision = job.batches[0].draftRevision;
    h.c = h.makeController(); await h.c.resume(job.id);
    h.respond = async options => {
        assert.equal(options.replyOnly, true); assert.deepEqual(options.tools, []);
        assert.equal(h.c.canReview(), false); return h.saveReply(options);
    };
    await h.c.send('', { retry: true });
    assert.equal(h.c.job.status, 'review'); assert.equal(h.c.canReview(), true);
    assert.equal(h.requests.at(-1).phase, 'confirm'); assert.equal(h.c.confirmationText(), reply);
    assert.deepEqual(h.c.currentBatch().items, items); assert.equal(h.c.currentBatch().draftRevision, revision);
    assert.equal(h.prepared.length, 1); assert.equal(h.writes.length, 0);
});

test('persistent seal storage failure never opens review or loses the already durable items', async () => {
    const h = setup(), job = await h.prepare();
    h.beforePut = async value => { if (value.pendingReply) throw Error('合成持续存储失败'); };
    h.respond = async options => { const receipt = await h.propose(options); await h.completeRound(options, receipt); return { text: reply }; };
    await assert.rejects(h.c.send('', { execute: true }), /持续存储失败/);
    assert.equal(h.c.running, false); assert.equal(h.c.starting, false); assert.equal(h.c.canReview(), false);
    const durable = h.jobs.get(job.id);
    assert.equal(durable.batches[0].items.length, 1); assert.equal(durable.pendingReply, undefined);
    assert.deepEqual(durable.batches[0].items, h.c.currentBatch().items);
    assert.equal(h.c.currentBatch().reply, undefined); assert.equal(h.writes.length, 0);
});

test('recovery before a round-complete event can confirm retained drafts without preparing or duplicating them', async () => {
    const h = setup(), job = await h.prepare();
    h.respond = async options => { await h.propose(options); throw Error('合成整轮完成事件前中断'); };
    await h.c.send('', { execute: true });
    assert.equal(job.status, 'interrupted'); assert.equal(job.pendingReply, undefined);
    assert.equal(job.batches[0].sealedRevision, undefined); assert.equal(h.c.canReview(), false);
    const original = copy(job.batches[0]);
    h.c = h.makeController(); await h.c.resume(job.id);
    h.respond = async options => {
        const prompt = options.messages.at(-1).content;
        for (const value of [h.target.id, h.target.title, 'replace', '归并甲的新事实', '甲的未完成事项']) assert.ok(prompt.includes(value), value);
        assert.match(prompt, /complete/);
        const prepared = h.prepared.length;
        const receipt = await options.onTool('propose_changes', { operations: [], complete: true });
        assert.equal(receipt.status, 'pending_review'); assert.equal(h.prepared.length, prepared);
        assert.deepEqual(h.c.currentBatch().items, original.items); assert.deepEqual(h.c.currentBatch().report, original.report);
        const stage = await h.completeRound(options, receipt);
        assert.equal(stage.readyForReply, true); assert.equal(h.c.canReview(), false);
        return h.saveReply(options);
    };
    await h.c.send('', { retry: true });
    assert.equal(h.c.job.status, 'review'); assert.equal(h.c.canReview(), true);
    assert.deepEqual(h.c.currentBatch().items, original.items); assert.equal(h.c.currentBatch().draftRevision, original.draftRevision);
    assert.equal(h.prepared.length, 1); assert.equal(h.writes.length, 0);
});

test('an empty new batch cannot use completion-only proposal to bypass business work', async () => {
    const h = setup(); await h.prepare();
    h.respond = async options => { await options.onTool('propose_changes', { operations: [], complete: true }); assert.fail('empty completion was accepted'); };
    await h.c.send('', { execute: true });
    assert.equal(h.c.job.status, 'interrupted'); assert.match(h.c.job.error, /草案|完整|至少|没有/);
    assert.equal(h.c.currentBatch().items.length, 0); assert.equal(h.c.job.pendingReply, undefined);
    assert.equal(h.c.canReview(), false); assert.equal(h.prepared.length, 0); assert.equal(h.writes.length, 0);
});
