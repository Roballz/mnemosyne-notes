import test from 'node:test';
import assert from 'node:assert/strict';
import { parseHTML } from 'linkedom/worker';
import { WorkbenchController } from '../lib/workbench/controller.js';
import { WorkbenchView } from '../lib/workbench/view.js';
import { reviewBatch } from '../lib/workbench/review.js';
import { settingsWithDefaults } from '../lib/workbench/model.js';

function fixture(t) {
    const { document, Event, HTMLElement, HTMLSelectElement } = parseHTML('<html><body><div class="mn-notebook"></div></body></html>');
    const before = { document: globalThis.document, Worker: globalThis.Worker };
    globalThis.document = document; globalThis.Worker = undefined;
    HTMLElement.prototype.showModal = function () { this.open = true; };
    HTMLElement.prototype.close = function () { this.open = false; this.dispatchEvent(new Event('close')); };
    const descriptor = Object.getOwnPropertyDescriptor(HTMLSelectElement.prototype, 'value');
    Object.defineProperty(HTMLSelectElement.prototype, 'value', { ...descriptor, set(value) {
        for (const option of this.options) if (option.value === value) option.setAttribute('selected', ''); else option.removeAttribute('selected');
    } });
    const items = ['甲', '乙'].map((name, index) => ({ id: 'item-' + index, title: name, action: 'replace',
        target: { id: 'char:c:field-' + index, kind: 'char' }, before: { content: '旧' + name }, after: { content: '新' + name } }));
    const batch = { id: 'batch-1', index: 0, status: 'review', items, report: {}, confirmationRequired: true,
        draftRevision: 3, sealedRevision: 3, reply: { messageId: 'reply-1', revision: 3, path: 'output/mnemosyne-workbench.md' } };
    const saved = [], drafts = [], writes = [], sends = [];
    const c = new WorkbenchController({ storage: { putJob: async job => { saved.push(structuredClone(job)); }, getBatchOutcomes: async () => [] } });
    Object.assign(c, { settings: settingsWithDefaults(), state: { mode: 'archive', archivedFloor: 0 },
        scope: { chatKey: 'confirmation-ui' }, lastFloor: 10, selected: new Set(), targets: [], worlds: [], presets: [],
        running: true, starting: true, saving: false,
        job: { id: 'job-1', scope: { chatKey: 'confirmation-ui' }, mode: 'archive', status: 'review', firstFloor: 0, lastFloor: 10,
            plan: [], batches: [batch], messages: [{ id: 'reply-1', role: 'assistant', kind: 'receipt', content: '## 本批结果\n\n修改甲与乙，**草案已提交**，等待审核。' }] },
    });
    c.open = async () => {};
    const saveDraft = c.saveDraft.bind(c);
    c.saveDraft = async (values, index, expected) => { drafts.push(structuredClone(expected)); return saveDraft(values, index, expected); };
    c.saveReviewed = async (values, expected) => { writes.push({ values: structuredClone(values), expected: structuredClone(expected) }); c.job.status = 'done'; return { complete: true }; };
    c.send = async (input, options) => { sends.push({ input, options }); };
    const view = new WorkbenchView(document.querySelector('.mn-notebook'), { controller: c });
    t.after(() => { view.close(); view.unsubscribe(); document.removeEventListener('keydown', view.keydown); globalThis.document = before.document; globalThis.Worker = before.Worker; });
    const button = (host, text) => { const found = [...host.querySelectorAll('button')].find(el => el.textContent === text); assert.ok(found, text); return found; };
    return { view, c, batch, saved, drafts, writes, sends, button, document };
}

test('confirmed sealed drafts can be reviewed during native cleanup, with explanation and revision preserved', async t => {
    const h = fixture(t); await h.view.open();
    const review = h.button(h.view.taskbar, '审核本批修改'); assert.equal(review.disabled, false);
    assert.equal(h.view.send.disabled, true, 'early review must not start a concurrent request');
    await review.onclick();
    const dialog = h.document.querySelector('dialog'), explanation = dialog.querySelector('.mn-wb-confirmation');
    assert.ok(explanation); assert.equal(explanation.open, true); assert.match(explanation.textContent, /修改甲与乙/);
    assert.ok(explanation.querySelector('strong'));
    await h.button(dialog, '继续下一个').onclick();
    assert.equal(dialog.querySelector('.mn-wb-confirmation'), explanation, 'navigation should reuse rendered confirmation Markdown');
    assert.deepEqual(h.drafts[0], { jobId: 'job-1', batchId: 'batch-1', draftRevision: 3 });
    await h.button(dialog, '全部保存').onclick();
    assert.equal(h.writes.length, 1); assert.equal(h.writes[0].expected.draftRevision, 3);
});

test('missing confirmation blocks review and exposes a confirmation-only retry label', async t => {
    const h = fixture(t); delete h.batch.reply; h.c.job.messages = [];
    h.c.job.pendingReply = { phase: 'edit', batchId: h.batch.id, draftRevision: 3 }; h.c.job.status = 'confirming';
    await h.view.open();
    assert.equal(h.button(h.view.taskbar, '正在完成本批说明…').disabled, true);
    assert.throws(() => reviewBatch(h.view), /等待/);
    h.c.running = h.c.starting = false; h.c.job.status = 'interrupted'; h.view.renderTaskbar();
    await h.button(h.view.taskbar, '重试本批说明').onclick();
    assert.deepEqual(h.sends, [{ input: '', options: { retry: true } }]); assert.equal(h.writes.length, 0);
    h.c.job.pendingReply = { phase: 'plan', planRevision: 1 }; h.view.renderTaskbar();
    assert.ok(h.button(h.view.taskbar, '重试确认说明'));
});

test('a review opened for an older draft revision cannot autosave over its replacement', async t => {
    const h = fixture(t); await h.view.open();
    const dialog = reviewBatch(h.view), editor = dialog.querySelector('.mn-wb-editor');
    editor.value = '旧审核窗口的人工作品'; editor.oninput();
    h.batch.draftRevision = h.batch.sealedRevision = h.batch.reply.revision = 4;
    await h.button(dialog, '继续下一个').onclick();
    assert.match(dialog.querySelector('.mn-error').textContent, /审核窗口已过期/);
    assert.equal(h.batch.items[0].after.content, '新甲'); assert.equal(h.writes.length, 0);
});

test('pending operation errors render their original and latest correction lazily alongside patch errors', t => {
    const h = fixture(t), operation = { action: 'replace', metadata: { depth: -1 }, content: '<script>原拟改内容</script>' },
        correction = { action: 'replace', metadata: { depth: '浅' } };
    const block = h.view.failureBlock({ kind: 'tool', message: '自动修复已达到上限', patches: [
        { title: '字段错误', reason: '深度无效', operation, lastAttempt: { operation: correction } },
        { title: '删除片段', reason: '原文未命中', oldText: '待删除原文', newText: '', lastAttempt: { oldText: '修正原文' } },
        { title: '替换片段', reason: '原文多处匹配', oldText: '旧片段', newText: '新片段' },
    ] });
    const pending = block.querySelector('details details');
    assert.equal(pending.querySelector('summary').textContent, '查看待修内容（3 处）');
    assert.equal(pending.querySelectorAll('pre').length, 0, 'collapsed details must not render operation JSON or patch bodies');
    pending.open = true; pending.ontoggle();
    assert.deepEqual([...pending.querySelectorAll('pre')].map(node => node.textContent), [
        JSON.stringify(operation, null, 2), JSON.stringify(correction, null, 2),
        '待删除原文', '（删除这段原文）', '修正原文', '（未提供）', '旧片段', '新片段',
    ]);
    assert.match(pending.textContent, /原拟改操作/); assert.match(pending.textContent, /最近一次补交的操作/);
    assert.equal(pending.querySelector('script'), null, 'operation content is displayed as text');
    const rendered = [...pending.childNodes];
    pending.open = false; pending.ontoggle(); pending.open = true; pending.ontoggle();
    assert.deepEqual([...pending.childNodes], rendered, 'reopening must reuse the first rendered details');
});
