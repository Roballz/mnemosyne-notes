import test from 'node:test';
import assert from 'node:assert/strict';
import { parseHTML } from 'linkedom/worker';
import { WorkbenchController } from '../lib/workbench/controller.js';
import { WorkbenchView } from '../lib/workbench/view.js';
import { reviewBatch } from '../lib/workbench/review.js';
import { settingsWithDefaults } from '../lib/workbench/model.js';

function setup(t, itemCount = 2) {
    const { document, Event, HTMLElement, HTMLSelectElement } = parseHTML('<html><body><div class="mn-notebook"></div></body></html>');
    const before = { document: globalThis.document, Worker: globalThis.Worker };
    globalThis.document = document;
    HTMLElement.prototype.showModal = function () { this.open = true; };
    HTMLElement.prototype.close = function () { this.open = false; this.dispatchEvent(new Event('close')); };
    const select = Object.getOwnPropertyDescriptor(HTMLSelectElement.prototype, 'value');
    Object.defineProperty(HTMLSelectElement.prototype, 'value', { ...select, set(value) {
        for (const option of this.options) if (option.value === value) option.setAttribute('selected', ''); else option.removeAttribute('selected');
    } });
    const workers = { created: 0, ended: 0, inputs: [] };
    globalThis.Worker = class {
        constructor() { workers.created++; }
        postMessage(value) { workers.inputs.push(value); queueMicrotask(() => this.onmessage?.({ data: { id: value.id,
            segments: [{ type: 'remove', text: value.before }, { type: 'add', text: value.after }] } })); }
        terminate() { workers.ended++; }
    };
    const items = Array.from({ length: itemCount }, (_, i) => ({ id: 'item-' + i, title: '合成设定 ' + i, action: i === 0 ? 'create' : 'replace',
        target: { id: 'char:c:field-' + i, kind: 'char' }, before: i === 0 ? null : { content: '不可默认展开的旧正文 ' + i }, after: { content: '不可默认展开的新正文 ' + i } }));
    const batch = { id: 'batch-1', index: 0, title: '第一批', status: 'review', items, report: {}, confirmationRequired: true, draftRevision: 1 };
    const progress = { run: { id: 'run-1', phase: 'edit', batchId: batch.id, sourceId: 'main', status: 'running', startedAt: Date.now() - 2000, round: 1, attempt: 1 },
        entries: Array.from({ length: 12 }, (_, i) => ({ id: 'event-' + i, kind: i % 2 ? 'tool' : 'model', toolName: i % 2 ? 'read_settings' : undefined,
            status: i === 11 ? 'running' : 'completed', startedAt: Date.now() - 2000, endedAt: i === 11 ? undefined : Date.now() - 1000,
            round: 1, attempt: 1, summary: '合成回执 ' + i, targets: [{ id: 'char:c:field-1', title: '合成目标' }] })),
        stats: { modelRequests: 2, modelRounds: 2, retries: 0, toolCalls: 1, toolFailures: 0, repairCalls: 0,
            inputTokens: 12000, outputTokens: 600, cacheReadTokens: 8000, cacheWriteTokens: null, reasoningTokens: null,
            elapsedMs: 3400, usagePartial: true, usageSource: '合成上游回执', materialReads: 3, materialCacheHits: 2, materialReturnedChars: 1200, materialOmittedChars: 3456 },
        totals: { modelRequests: 4, inputTokens: null, outputTokens: null, cacheReadTokens: null }, recentRuns: [] };
    for (const entry of progress.entries) for (const key of ['arguments', 'args', 'result', 'results']) Object.defineProperty(entry, key, {
        enumerable: true,
        get() { throw Error('default activity rendering accessed an unbounded payload'); },
    });
    const saved = [], drafts = [], submits = [], sends = [];
    const c = new WorkbenchController({ storage: { putJob: async job => { saved.push(structuredClone(job)); }, getBatchOutcomes: async () => [] } });
    Object.assign(c, { settings: settingsWithDefaults(), state: { mode: 'archive', archivedFloor: 0 }, scope: { chatKey: 'activity-ui' },
        targets: [], worlds: [], presets: [], lastFloor: 10, selected: new Set(), running: true, starting: true, saving: false,
        job: { id: 'job-1', scope: { chatKey: 'activity-ui' }, mode: 'archive', status: 'running', firstFloor: 0, lastFloor: 10,
            plan: [], batches: [batch], messages: [{ role: 'user', content: '按范围整理合成资料' }] } });
    c.open = async () => {}; c.progressState = () => progress;
    c.canRevise = () => c.canReview() && !c.running && !c.starting && batch.status !== 'partial' && !batch.outcomes?.length;
    const saveDraft = c.saveDraft.bind(c);
    c.saveDraft = async (values, index, expected) => { drafts.push({ index, expected }); return saveDraft(values, index, expected); };
    c.saveReviewed = async (values, expected) => { submits.push({ values, expected }); return { complete: true }; };
    c.send = async (input, options) => { sends.push({ input, options }); };
    const view = new WorkbenchView(document.querySelector('.mn-notebook'), { controller: c });
    const ready = () => {
        c.running = c.starting = false; c.job.status = 'review'; batch.sealedRevision = 1;
        batch.reply = { revision: 1, messageId: 'confirmation' };
        c.job.messages.push({ role: 'assistant', id: 'confirmation', content: '本批草案已提交，尚待审核。' });
        progress.run.status = 'completed'; progress.run.endedAt = Date.now();
    };
    const button = (host, text) => { const found = [...host.querySelectorAll('button')].find(el => el.textContent === text); assert.ok(found, text); return found; };
    t.after(() => { view.close(); view.unsubscribe(); document.removeEventListener('keydown', view.keydown); globalThis.document = before.document; globalThis.Worker = before.Worker; });
    return { c, view, batch, progress, ready, button, document, workers, saved, drafts, submits, sends };
}

test('activity bursts update bounded keyed rows without rebuilding conversation or reading tool payloads', async t => {
    const h = setup(t); let bodyReads = 0;
    Object.defineProperty(h.batch.items[1].before, 'content', { enumerable: true, get() { bodyReads++; return '完整正文不应在进度更新时读取'; } });
    await h.view.open();
    const card = h.view.activity, message = h.view.body.querySelector('.mn-wb-user');
    assert.equal(card.events.children.length, 8); assert.equal(h.workers.created, 0);
    const last = card.events.querySelector('[data-event-id="event-11"]');
    assert.equal(last.querySelector('.mn-wb-activity-event-details>div').childNodes.length, 0);
    assert.doesNotMatch(card.root.textContent, /不可默认展开/);
    let renders = 0, updates = 0;
    const render = h.view.render.bind(h.view), update = card.update.bind(card);
    h.view.render = () => { renders++; return render(); }; card.update = () => { updates++; return update(); };
    Object.assign(h.progress.entries.at(-1), { status: 'completed', round: 2, attempt: 2, durationMs: 2450 });
    for (let i = 0; i < 80; i++) { h.c.liveText = '流式片段 ' + i; h.c.changed('text'); h.c.changed('activity'); }
    await new Promise(resolve => setTimeout(resolve, 110));
    assert.equal(renders, 0); assert.equal(updates, 1);
    assert.equal(bodyReads, 0, 'activity updates must not clone or inspect complete draft bodies');
    assert.equal(h.view.body.querySelector('.mn-wb-user'), message); assert.equal(card.events.querySelector('[data-event-id="event-11"]'), last);
    assert.match(last.textContent, /第 2 轮.*第 2 次尝试.*2\.5 秒/);
    const details = last.querySelector('details'); details.open = true; details.ontoggle();
    assert.match(details.textContent, /合成目标/); const expanded = details.lastChild.firstChild;
    details.open = false; details.ontoggle(); details.open = true; details.ontoggle(); assert.equal(details.lastChild.firstChild, expanded);
    h.progress.entries = Array.from({ length: 120 }, (_, i) => ({ id: 'later-' + i, kind: 'model', status: 'completed', durationMs: 10, round: i + 1 }));
    card.update(); assert.equal(card.entries.length, 60); assert.equal(card.events.children.length, 8); assert.ok(card.eventNodes.size <= 60);
    card.eventMore.onclick(); assert.equal(card.events.children.length, 20); card.eventOlder.onclick(); assert.equal(card.events.children.length, 20);
    Object.defineProperty(h.document, 'visibilityState', { configurable: true, value: 'hidden' });
    card.scheduleClock(); assert.equal(card.clock, null);
    Object.defineProperty(h.document, 'visibilityState', { configurable: true, value: 'visible' });
    card.scheduleClock(); assert.ok(card.clock);
    h.progress.run.id = 'run-2'; card.update(); assert.equal(card.eventsExpanded, false); assert.equal(card.eventNodes.size, 8);
    h.view.close(); assert.equal(card.clock, null);
});

test('target summaries stay paged and diff work begins only on selection, with review still gated', async t => {
    const h = setup(t, 65);
    h.batch.patchRepair = { groups: [{ item: { id: 'pending', target: { id: 'char:c:pending', kind: 'char' }, title: '待修目标', action: 'patch',
        before: { content: '待修原文' }, after: { content: '已保留部分' } }, pending: [{ id: 'a' }, { id: 'b' }] }] };
    await h.view.open(); const card = h.view.activity;
    assert.equal(card.targetList.children.length, 6); assert.match(card.targetSummary.textContent, /66 项.*待修 2 处/);
    assert.equal(h.workers.created, 0); assert.doesNotMatch(card.root.textContent, /不可默认展开|待修原文|已保留部分/);
    card.targetMore.onclick(); assert.equal(card.targetList.children.length, 30);
    card.targetNext.onclick(); assert.equal(card.targetList.children.length, 30); assert.equal(card.targetNodes.size, 30);
    card.targetNext.onclick(); assert.equal(card.targetList.children.length, 6);
    await card.targetList.querySelector('[data-target-id="char:c:pending"]').onclick();
    let dialog = h.document.querySelector('dialog');
    assert.match(dialog.textContent, /仍有待修内容/); assert.equal(h.workers.created, 1); assert.equal(dialog.querySelector('.mn-wb-editor'), null);
    assert.equal([...dialog.querySelectorAll('button')].some(button => button.textContent === '审核此项'), false); dialog.close();
    assert.equal(h.workers.ended, 1); assert.equal(h.drafts.length, 0); assert.equal(h.submits.length, 0);
    delete h.batch.patchRepair; h.ready(); h.view.render(); card.targetsExpanded = false; card.renderTargets();
    await card.targetList.querySelector('[data-target-id="char:c:field-1"]').onclick();
    dialog = h.document.querySelector('dialog'); await h.button(dialog, '审核此项').onclick();
    dialog = h.document.querySelector('dialog'); assert.equal(dialog.querySelector('.mn-wb-editor').value, h.batch.items[1].after.content);
    assert.throws(() => reviewBatch(h.view, { itemId: 'missing' }), /变化/);
    dialog.close(); await Promise.resolve();
    assert.equal(h.drafts.at(-1).index, 1); assert.equal(h.drafts.at(-1).expected.draftRevision, 1);
    assert.equal(h.submits.length, 0);
});

test('statistics distinguish unavailable tokens from zero and keep local material reuse separate', async t => {
    const h = setup(t); h.ready();
    Object.assign(h.progress.stats, { modelMs: null, toolMs: null, usageSource: 'provider', unknownReason: 'metadata_pending,host_fields_unavailable' });
    h.progress.recentRuns = Array.from({ length: 25 }, (_, i) => ({ id: 'history-' + i, phase: 'edit', status: 'completed', startedAt: 1000, endedAt: 2000, stats: h.progress.stats }));
    await h.view.open(); h.view.activity.statsButton.onclick();
    const dialog = h.document.querySelector('dialog'), sections = dialog.querySelectorAll('.mn-wb-statistics-section');
    const metric = (section, title) => [...section.querySelectorAll('dl>div')].find(pair => pair.querySelector('dt').textContent === title)?.querySelector('dd').textContent;
    assert.equal(metric(sections[0], '模型请求'), '2'); assert.equal(metric(sections[0], '请求重试'), '0');
    assert.equal(metric(sections[0], '缓存写入 token'), '未提供'); assert.equal(metric(sections[0], '推理 token'), '未提供');
    assert.equal(metric(sections[0], '模型累计耗时'), '未提供'); assert.equal(metric(sections[0], '工具累计耗时'), '未提供');
    assert.equal(metric(sections[0], '耗时'), '3.4 秒'); assert.equal(metric(sections[0], '同版本复用次数'), '2');
    assert.equal(metric(sections[1], '输入 token'), '未提供'); assert.match(dialog.textContent, /部分请求未返回完整用量/);
    assert.match(dialog.textContent, /本地材料读取/); assert.match(dialog.textContent, /和模型缓存 token 分开记录/);
    assert.match(dialog.textContent, /用量来源：模型用量回执/); assert.match(dialog.textContent, /正在补齐宿主用量信息。 宿主未返回部分用量字段。/);
    const history = dialog.querySelectorAll('.mn-wb-statistics-section>details'); assert.equal(history.length, 20);
    assert.equal(history[0].querySelectorAll('dl').length, 0); history[0].open = true; history[0].ontoggle();
    assert.equal(history[0].querySelectorAll('dl').length, 1);
    assert.doesNotMatch(dialog.textContent, /预计费用|¥|\$/);
});

test('revision requires ready drafts and an explicit request, and only submits the revise action', async t => {
    const h = setup(t); h.ready(); await h.view.open();
    assert.equal(h.view.revise.disabled, true); h.view.input.value = '把甲条目写得更简短'; h.view.input.oninput();
    assert.equal(h.view.revise.disabled, false); await h.view.revise.onclick();
    assert.deepEqual(h.sends, [{ input: '把甲条目写得更简短', options: { revise: true } }]); assert.equal(h.submits.length, 0);
    h.view.input.value = '继续修订'; h.batch.outcomes = [{ itemId: 'item-0', status: 'prepared', snapshotId: 'intent-1' }]; h.view.renderTaskbar();
    assert.equal(h.view.revise.disabled, true);
    h.batch.status = 'partial'; h.view.renderTaskbar(); assert.equal(h.view.revise, null);
    h.batch.status = 'review'; delete h.batch.reply; h.view.renderTaskbar(); assert.equal(h.view.revise, null);
});

test('save-and-continue is explicit, preserves draft identity and cannot race the ordinary save button', async t => {
    const h = setup(t); h.ready();
    h.c.job.batches.push({ id: 'batch-2', index: 1, title: '第二批', status: 'pending', items: [] });
    await h.view.open(); let dialog = reviewBatch(h.view, { itemId: 'item-1' });
    await h.button(dialog, '全部保存').onclick(); assert.equal(h.submits.length, 1); assert.equal(h.submits[0].expected.continue, undefined);
    let release;
    h.c.saveReviewed = async (items, expected) => { h.submits.push({ items, expected }); return new Promise(resolve => { release = resolve; }); };
    dialog = reviewBatch(h.view, { itemId: 'item-1' });
    const continuing = h.button(dialog, '保存并继续下一批').onclick(), normal = h.button(dialog, '全部保存').onclick();
    await Promise.resolve(); await Promise.resolve();
    assert.equal(h.submits.length, 2); assert.deepEqual(h.submits[1].expected, { jobId: 'job-1', batchId: 'batch-1', draftRevision: 1, continue: true });
    release({ complete: true, continuePending: true, continueNotice: '本批已保存，等待当前运行收尾后继续下一批。' }); await Promise.all([continuing, normal]);
    assert.equal(h.sends.length, 0); assert.equal(h.view.message.textContent, '本批已保存，等待当前运行收尾后继续下一批。');
});

test('explicitly empty batches retain a manual confirmation step and never open an empty item editor', async t => {
    const h = setup(t, 0); h.batch.explicitNoChanges = true;
    await h.view.open(); assert.throws(() => reviewBatch(h.view), /等待/);
    h.ready(); h.c.job.messages.at(-1).content = '本批已撤销全部草案，当前 0 项改动，等待确认。';
    h.view.render(); assert.equal(h.c.canReview(), true);
    await h.button(h.view.taskbar, '确认本批无改动').onclick();
    let dialog = h.document.querySelector('dialog'); assert.match(dialog.textContent, /本批 0 项改动/);
    assert.match(dialog.querySelector('.mn-wb-confirmation').textContent, /撤销全部草案/);
    assert.equal(dialog.querySelector('.mn-wb-editor'), null); assert.equal(h.submits.length, 0); dialog.close();
    assert.equal(h.drafts.length, 0); assert.equal(h.submits.length, 0);
    dialog = reviewBatch(h.view); await h.button(dialog, '确认本批无改动').onclick();
    assert.equal(h.submits.length, 1); assert.deepEqual(h.submits[0].values, []);
    assert.deepEqual(h.submits[0].expected, { jobId: 'job-1', batchId: 'batch-1', draftRevision: 1 });
    assert.equal(h.sends.length, 0);
});
