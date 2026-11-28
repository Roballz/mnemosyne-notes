import { button, node } from '../dom.js';
import { clone } from './model.js';
import { reviewBatch, snapshotDiff } from './review.js';

const EVENT_PREVIEW = 8, EVENT_PAGE = 20, TARGET_PREVIEW = 6, TARGET_PAGE = 30;
const phases = { discuss: '规划讨论', negotiate: '调整规划', plan: '登记计划', batchChat: '批次讨论', edit: '整理本批', repair: '局部修补', confirm: '补写确认说明', revise: '修订本批草案' };
const statuses = { running: '进行中', started: '进行中', pending: '等待中', working: '进行中', preparing: '准备中',
    completed: '已完成', complete: '已完成', succeeded: '已完成', success: '已完成', done: '已完成',
    failed: '失败', error: '失败', blocked: '已暂停', cancelled: '已停止', interrupted: '已中断',
    repair_required: '待局部修补', pending_review: '草案已暂存', reply_saved: '确认已保存', awaiting_reply: '待确认说明',
    review: '待审核', confirming: '整理说明', repairing: '局部修补', saved: '已保存', retrying: '等待重试' };
const toolLabels = { read_settings: '读取设定', read_drafts: '读取暂存草案', revise_drafts: '修订草案', propose_changes: '提交草案', repair_patches: '修补草案', plan_archive: '登记计划',
    workspace_write_file: '保存确认说明', 'workspace.write_file': '保存确认说明', workspace_finish: '结束本轮', 'workspace.finish': '结束本轮' };
const metrics = [['modelRequests', '模型请求'], ['modelRounds', '模型轮次'], ['retries', '请求重试'], ['toolCalls', '工具调用'],
    ['toolFailures', '工具失败'], ['repairCalls', '修补调用'], ['inputTokens', '输入 token'], ['outputTokens', '输出 token'],
    ['cacheReadTokens', '缓存读取 token'], ['cacheWriteTokens', '缓存写入 token'], ['reasoningTokens', '推理 token'], ['totalTokens', '总 token']];
const localMetrics = [['materialReads', '材料读取次数'], ['materialCacheHits', '同版本复用次数'],
    ['materialReturnedChars', '返回字符'], ['materialOmittedChars', '省略字符']];
const usageSources = { provider: '模型用量回执', tt_event: 'TT 运行事件', tt_model_turn: 'TT 模型轮次回执', mixed: '多个上游回执', unknown: '未提供', unavailable: '未提供' };
const usageReasons = { not_reported: '上游未返回 token 用量。', host_fields_unavailable: '宿主未返回部分用量字段。', partial_usage: '上游未返回部分用量字段。',
    metadata_pending: '正在补齐宿主用量信息。', metadata_timeout: '读取宿主用量信息超时。', metadata_unavailable: '宿主未提供可读取的用量信息。',
    historical_usage_unavailable: '升级前的运行未记录用量。' };
const numbers = new Intl.NumberFormat('zh-CN');
const short = (value, limit = 240) => String(value ?? '').slice(0, limit);
const setText = (element, value) => { const text = String(value ?? ''); if (element.textContent !== text) element.textContent = text; };
const row = (...children) => { const element = node('div', 'mn-row'); element.append(...children); return element; };
const known = value => typeof value === 'number' && Number.isFinite(value) && value >= 0;
const count = value => known(value) ? numbers.format(value) : '未提供';
const terminal = value => value?.endedAt != null || /^(?:complete|completed|succeeded|success|done|failed|error|blocked|cancelled|interrupted|repair_required|pending_review|reply_saved|review|saved)$/.test(value?.status || '');
const tone = value => /fail|error|blocked|interrupted/.test(value || '') ? 'error' : /complete|success|saved|review/.test(value || '') ? 'done' : 'running';

function duration(value, now = Date.now()) {
    const ms = known(value?.elapsedMs) ? value.elapsedMs : known(value?.durationMs) ? value.durationMs : known(value?.startedAt)
        ? Math.max(0, (known(value.endedAt) ? value.endedAt : now) - value.startedAt) : null;
    if (ms == null) return '耗时未提供';
    const seconds = Math.floor(ms / 1000);
    if (seconds < 10) return (ms / 1000).toFixed(1) + ' 秒';
    if (seconds < 60) return seconds + ' 秒';
    if (seconds < 3600) return Math.floor(seconds / 60) + ' 分 ' + seconds % 60 + ' 秒';
    return Math.floor(seconds / 3600) + ' 时 ' + Math.floor(seconds % 3600 / 60) + ' 分';
}

function reconcile(parent, children) {
    for (let index = 0; index < children.length; index++) {
        if (parent.childNodes[index] !== children[index]) parent.insertBefore(children[index], parent.childNodes[index] || null);
    }
    while (parent.childNodes.length > children.length) parent.lastChild.remove();
}

function identity(item) { return item?.target?.id || item?.id || ''; }
function targetStatus(item, pending, outcome, canReview) {
    if (pending) return '待修 ' + pending + ' 处';
    if (outcome) return ({ applied: '已保存', skipped: '已跳过', unknown: '写入待核对', prepared: '写入待核对', conflict: '写入冲突', failed: '保存失败' })[outcome.status] || '待核对';
    if (item.accepted === false) return '已选跳过';
    return canReview ? '待审核' : '草案已暂存';
}

/** A bounded projection of already collected activity; this view never reads the host or database. */
export class WorkbenchActivityView {
    constructor(view) {
        this.view = view; this.controller = view.controller; this.eventNodes = new Map(); this.targetNodes = new Map();
        this.root = node('section', 'mn-wb-activity'); this.root.setAttribute('aria-label', '工作台进度与本批目标'); this.root.hidden = true;
        this.title = node('strong', 'mn-wb-activity-title', '本轮工作'); this.runStatus = node('span', 'mn-wb-activity-state');
        this.statsButton = button('统计', () => this.showStatistics(), 'mn-wb-activity-statistics');
        const heading = row(this.title, this.runStatus, this.statsButton); heading.classList.add('mn-wb-activity-heading');
        this.runMeta = node('small', 'mn-hint'); this.runTime = node('small', 'mn-wb-activity-time');
        this.persistenceError = node('small', 'mn-wb-activity-warning'); this.persistenceError.hidden = true;
        this.events = node('div', 'mn-wb-activity-events');
        this.eventMore = button('查看更早进度', () => { this.eventsExpanded = !this.eventsExpanded; this.eventPage = 0; this.updateEvents(); });
        this.eventOlder = button('较早', () => { this.eventPage++; this.updateEvents(); });
        this.eventNewer = button('较新', () => { this.eventPage--; this.updateEvents(); });
        this.eventPageLabel = node('small', 'mn-hint');
        this.eventPager = row(this.eventMore, this.eventNewer, this.eventPageLabel, this.eventOlder); this.eventPager.classList.add('mn-wb-activity-pager');
        this.targets = node('details', 'mn-wb-activity-targets'); this.targets.open = true;
        this.targetSummary = node('summary'); this.targetList = node('div', 'mn-wb-activity-target-list');
        this.targetMore = button('查看全部目标', () => { this.targetsExpanded = !this.targetsExpanded; this.targetPage = 0; this.renderTargets(); });
        this.targetPrevious = button('上一页', () => { this.targetPage--; this.renderTargets(); });
        this.targetNext = button('下一页', () => { this.targetPage++; this.renderTargets(); });
        this.targetPageLabel = node('small', 'mn-hint');
        this.targetPager = row(this.targetMore, this.targetPrevious, this.targetPageLabel, this.targetNext); this.targetPager.classList.add('mn-wb-activity-pager');
        this.targets.append(this.targetSummary, this.targetList, this.targetPager);
        this.root.append(heading, row(this.runMeta, this.runTime), this.persistenceError, this.events, this.eventPager, this.targets);
        this.visibilityChanged = () => this.scheduleClock();
        this.eventPage = this.targetPage = 0;
    }

    setVisible(visible) {
        if (this.visible === visible) return;
        this.visible = visible;
        if (visible) document.addEventListener('visibilitychange', this.visibilityChanged);
        else document.removeEventListener('visibilitychange', this.visibilityChanged);
        this.scheduleClock();
    }

    scheduleClock() {
        clearTimeout(this.clock); this.clock = null;
        if (!this.visible || this.root.hidden || !this.controller.running || document.visibilityState === 'hidden') return;
        this.clock = setTimeout(() => { this.clock = null; this.updateTimes(); this.scheduleClock(); }, 1000);
    }

    updateTimes() {
        const now = Date.now(), run = this.state?.run;
        setText(this.runTime, run ? duration(run, now) : '');
        for (const record of this.eventNodes.values()) if (record.el.parentNode === this.events) this.updateEventMeta(record, now);
    }

    update() {
        const job = this.controller.job;
        if (this.jobId !== job?.id) {
            this.jobId = job?.id; this.eventNodes.clear(); this.targetNodes.clear(); this.targetKey = null;
            this.eventsExpanded = this.targetsExpanded = false; this.eventPage = this.targetPage = 0;
        }
        this.state = this.controller.progressState?.() || null;
        const run = this.state?.run;
        if (this.runId !== run?.id) { this.runId = run?.id; this.eventNodes.clear(); this.eventsExpanded = false; this.eventPage = 0; }
        setText(this.title, phases[run?.phase] || '本轮工作');
        setText(this.runStatus, statuses[run?.status] || (this.controller.running ? '进行中' : ''));
        this.runStatus.dataset.state = tone(run?.status);
        const batch = job?.batches?.find(value => value.id === run?.batchId);
        setText(this.runMeta, [batch?.title, run ? this.sourceLabel(run.sourceId) : '', known(run?.round) && run.round > 0 ? '第 ' + run.round + ' 轮' : '',
            known(run?.attempt) && run.attempt > 0 ? '第 ' + run.attempt + ' 次尝试' : ''].filter(Boolean).join(' · '));
        this.statsButton.hidden = !this.state;
        setText(this.persistenceError, short(this.state?.persistenceError, 400)); this.persistenceError.hidden = !this.persistenceError.textContent;
        this.updateEvents(); this.updateTargets();
        this.root.hidden = !job || (!run && !this.entries.length && !this.targetRows.length);
        this.updateTimes(); this.scheduleClock();
    }

    updateEvents() {
        this.entries = (Array.isArray(this.state?.entries) ? this.state.entries : []).slice(-60);
        const ids = new Set(this.entries.map(entry => entry.id));
        for (const id of this.eventNodes.keys()) if (!ids.has(id)) this.eventNodes.delete(id);
        const pages = Math.max(1, Math.ceil(this.entries.length / EVENT_PAGE));
        this.eventPage = Math.max(0, Math.min(this.eventPage, pages - 1));
        const end = this.entries.length - (this.eventsExpanded ? this.eventPage * EVENT_PAGE : 0);
        const displayed = this.entries.slice(Math.max(0, end - (this.eventsExpanded ? EVENT_PAGE : EVENT_PREVIEW)), end);
        reconcile(this.events, displayed.map(entry => this.eventRow(entry)));
        this.events.hidden = !displayed.length;
        this.eventPager.hidden = this.entries.length <= EVENT_PREVIEW;
        setText(this.eventMore, this.eventsExpanded ? '收起进度' : '查看全部进度（' + this.entries.length + '）');
        this.eventNewer.hidden = this.eventOlder.hidden = this.eventPageLabel.hidden = !this.eventsExpanded;
        this.eventNewer.disabled = this.eventPage === 0; this.eventOlder.disabled = this.eventPage >= pages - 1;
        setText(this.eventPageLabel, '第 ' + (this.eventPage + 1) + ' / ' + pages + ' 页');
    }

    eventRow(entry) {
        let record = this.eventNodes.get(entry.id);
        if (!record) {
            const el = node('div', 'mn-wb-activity-event'), name = node('strong'), state = node('span', 'mn-wb-activity-state');
            const meta = node('small', 'mn-wb-activity-event-meta'), summary = node('div', 'mn-wb-activity-event-summary');
            const details = node('details', 'mn-wb-activity-event-details'), body = node('div');
            details.append(node('summary', '', '详情'), body); el.append(row(name, state), meta, summary, details);
            el.dataset.eventId = String(entry.id); record = { el, name, state, meta, summary, details, body };
            details.ontoggle = () => { if (details.open) this.eventDetails(record); };
            this.eventNodes.set(entry.id, record);
        }
        record.entry = entry;
        const name = entry.toolName || (entry.kind === 'model' ? '模型请求' : entry.kind === 'artifact' ? '确认说明文件' : '工作阶段');
        setText(record.name, (toolLabels[name] ? toolLabels[name] + ' · ' : '') + short(name, 100));
        setText(record.state, statuses[entry.status] || short(entry.status, 40)); record.state.dataset.state = tone(entry.status);
        setText(record.summary, short(entry.error || entry.summary)); record.summary.hidden = !record.summary.textContent;
        record.details.hidden = !entry.summary && !entry.error && !entry.targets?.length;
        this.updateEventMeta(record);
        if (record.details.open) this.eventDetails(record);
        return record.el;
    }

    updateEventMeta(record, now) {
        const entry = record.entry;
        setText(record.meta, [known(entry.round) && entry.round > 0 ? '第 ' + entry.round + ' 轮' : '',
            known(entry.attempt) && entry.attempt > 0 ? '第 ' + entry.attempt + ' 次尝试' : '',
            (terminal(entry) ? '用时 ' : '已用 ') + duration(entry, now)].filter(Boolean).join(' · '));
    }

    eventDetails(record) {
        const entry = record.entry, targets = (entry.targets || []).slice(0, 60);
        const key = [entry.summary, entry.error, ...targets.map(target => target.id + ':' + target.title)].join('\n');
        if (record.detailKey === key) return;
        record.detailKey = key; const children = [];
        if (entry.summary) children.push(node('p', 'mn-wb-prose', short(entry.summary, 1000)));
        if (entry.error) children.push(node('pre', 'mn-wb-prose', short(entry.error, 2000)));
        if (targets.length) {
            const list = node('ul');
            for (const target of targets) list.append(node('li', '', short(target.title || target.id, 160)));
            children.push(list);
        }
        record.body.replaceChildren(...children);
    }

    updateTargets() {
        const batch = this.controller.currentBatch?.(), canReview = !!this.controller.canReview?.(batch);
        const key = [batch, batch?.items, batch?.draftRevision, batch?.patchRepair, batch?.outcomes, batch?.status, canReview];
        if (!this.targetKey || key.some((value, index) => value !== this.targetKey[index])) {
            this.targetKey = key; this.batch = batch;
            const outcomes = new Map((batch?.outcomes || []).map(outcome => [outcome.itemId || outcome.id, outcome]));
            const rows = (batch?.items || []).map(item => ({ item, pending: 0, outcome: outcomes.get(item.id) }));
            for (const group of batch?.patchRepair?.groups || []) rows.push({ item: group.item, pending: group.pending?.length || 0 });
            this.targetRows = rows.map(value => ({ ...value, key: identity(value.item), status: targetStatus(value.item, value.pending, value.outcome, canReview) }));
            this.renderTargets();
        }
    }

    renderTargets() {
        const rows = this.targetRows || [], counts = { create: 0, modify: 0, delete: 0, repair: 0 };
        for (const value of rows) { counts[value.item.action === 'create' ? 'create' : value.item.action === 'delete' ? 'delete' : 'modify']++; counts.repair += value.pending; }
        setText(this.targetSummary, '本批目标 · ' + rows.length + ' 项' + (rows.length ? ' · 新增 ' + counts.create + ' / 修改 ' + counts.modify + ' / 删除 ' + counts.delete + (counts.repair ? ' · 待修 ' + counts.repair + ' 处' : '') : ''));
        this.targets.hidden = !rows.length;
        const pages = Math.max(1, Math.ceil(rows.length / TARGET_PAGE));
        this.targetPage = Math.max(0, Math.min(this.targetPage, pages - 1));
        const start = this.targetsExpanded ? this.targetPage * TARGET_PAGE : 0;
        const displayed = rows.slice(start, start + (this.targetsExpanded ? TARGET_PAGE : TARGET_PREVIEW));
        const keys = new Set(displayed.map(value => value.key));
        for (const key of this.targetNodes.keys()) if (!keys.has(key)) this.targetNodes.delete(key);
        reconcile(this.targetList, displayed.map(value => this.targetRow(value)));
        this.targetPager.hidden = rows.length <= TARGET_PREVIEW;
        setText(this.targetMore, this.targetsExpanded ? '收起目标' : '查看全部目标（' + rows.length + '）');
        this.targetPrevious.hidden = this.targetNext.hidden = this.targetPageLabel.hidden = !this.targetsExpanded;
        this.targetPrevious.disabled = this.targetPage === 0; this.targetNext.disabled = this.targetPage >= pages - 1;
        setText(this.targetPageLabel, '第 ' + (this.targetPage + 1) + ' / ' + pages + ' 页');
    }

    targetRow(value) {
        let record = this.targetNodes.get(value.key);
        if (!record) {
            const el = button('', this.view.guard(() => this.openTarget(record.value)), 'mn-wb-activity-target');
            const title = node('strong'), state = node('span', 'mn-wb-activity-state'), detail = node('small', 'mn-hint');
            el.append(row(title, state), detail); record = { el, title, state, detail }; this.targetNodes.set(value.key, record);
        }
        record.value = value; const { item } = value, target = item.target || {};
        setText(record.title, short(item.after?.metadata?.comment || item.title || target.id, 200));
        setText(record.state, value.status); record.state.dataset.state = /失败|冲突|待修|核对/.test(value.status) ? 'error' : /保存|跳过/.test(value.status) ? 'done' : 'running';
        const kind = target.kind === 'world' ? '世界书 · ' + (target.world || '') : target.kind === 'user' ? 'User 设定' : 'Char 设定';
        setText(record.detail, (({ create: '新增', delete: '删除' })[item.action] || '修改') + ' · ' + short(kind, 180) + ' · 查看差异');
        record.el.disabled = !Object.hasOwn(item, 'before') && !Object.hasOwn(item, 'after');
        record.el.dataset.targetId = target.id || ''; return record.el;
    }

    openTarget(value) {
        const job = this.controller.job, batch = this.batch, item = value.item;
        const { body } = snapshotDiff(this.view, clone(item));
        body.prepend(node('p', 'mn-hint', value.pending ? '此目标仍有待修内容；这里展示当前保留版本，不会写入设定。' : '查看已提交的草案差异；实际保存仍需审核。'));
        if (!value.pending && this.controller.canReview?.(batch)) body.append(button('审核此项', this.view.guard(async () => {
            if (this.controller.job !== job || this.controller.currentBatch() !== batch) throw Error('本批草案已变化，请重新选择目标');
            await this.controller.prepareReview(); reviewBatch(this.view, { itemId: item.id });
        }), 'mn-primary'));
    }

    sourceLabel(id) { return !id ? 'API 未记录' : id === 'main' ? '正文 API' : this.controller.settings?.channels?.find(channel => channel.id === id)?.name || '独立 API'; }

    showStatistics() {
        const state = this.controller.progressState?.() || this.state;
        const { body } = this.view.dialog('工作台运行统计');
        if (!state) { body.append(node('p', 'mn-hint', '此任务尚无可用统计。')); return; }
        const appendMetrics = (label, stats, run) => {
            const section = node('section', 'mn-wb-statistics-section'), list = node('dl', 'mn-wb-statistics-grid');
            section.append(node('h4', '', label));
            for (const [key, title] of metrics) { const pair = node('div'); pair.append(node('dt', '', title), node('dd', '', count(stats?.[key]))); list.append(pair); }
            if (run || known(stats?.durationMs) || known(stats?.elapsedMs)) { const pair = node('div'); pair.append(node('dt', '', '耗时'), node('dd', '', duration(known(stats?.durationMs) || known(stats?.elapsedMs) ? stats : run))); list.append(pair); }
            for (const [key, title] of [['modelMs', '模型累计耗时'], ['toolMs', '工具累计耗时']]) if (stats && Object.hasOwn(stats, key)) {
                const pair = node('div'); pair.append(node('dt', '', title), node('dd', '', known(stats[key]) ? duration({ durationMs: stats[key] }) : '未提供')); list.append(pair);
            }
            section.append(list);
            if (stats?.usagePartial) section.append(node('p', 'mn-hint', '部分请求未返回完整用量，token 仅汇总已返回值。'));
            if (stats?.usageSource) section.append(node('small', 'mn-hint', '用量来源：' + (usageSources[stats.usageSource] || short(stats.usageSource, 100))));
            if (stats?.unknownReason) section.append(node('p', 'mn-hint', '用量信息：' + [...new Set(String(stats.unknownReason).split(',').map(value => value.trim()).filter(Boolean))]
                .map(value => usageReasons[value] || short(value, 120)).join(' ')));
            if (localMetrics.some(([key]) => stats?.[key] != null)) {
                const local = node('dl', 'mn-wb-statistics-grid');
                for (const [key, title] of localMetrics) { const pair = node('div'); pair.append(node('dt', '', title), node('dd', '', count(stats?.[key]))); local.append(pair); }
                section.append(node('h5', '', '本地材料读取'), local, node('small', 'mn-hint', '读取与复用按目标计次；同版本复用与省略字符是本地读取统计，和模型缓存 token 分开记录。'));
            }
            body.append(section);
        };
        appendMetrics('本轮运行', state.stats, state.run);
        if (state.totals) appendMetrics('本次任务累计', state.totals);
        const history = (state.recentRuns || []).slice().sort((a, b) => (b.startedAt || 0) - (a.startedAt || 0)).slice(0, 20);
        if (history.length) {
            const group = node('section', 'mn-wb-statistics-section'); group.append(node('h4', '', '最近运行'));
            for (const run of history) {
                const details = node('details'); details.append(node('summary', '', (phases[run.phase] || '工作台运行') + ' · ' + (statuses[run.status] || short(run.status, 30)) + ' · ' + duration(run)));
                details.ontoggle = () => {
                    if (!details.open || details.childNodes.length > 1) return;
                    const list = node('dl', 'mn-wb-statistics-grid');
                    for (const [key, title] of metrics) { const pair = node('div'); pair.append(node('dt', '', title), node('dd', '', count(run.stats?.[key]))); list.append(pair); }
                    details.append(list);
                    if (run.stats?.usagePartial) details.append(node('small', 'mn-hint', '该轮用量不完整，仅列出已返回值。'));
                }; group.append(details);
            }
            body.append(group);
        }
        body.append(node('p', 'mn-hint', '未提供表示上游没有返回该项；未按字数估算 token 或费用。统计在打开时读取当前已记录值。'));
    }
}
