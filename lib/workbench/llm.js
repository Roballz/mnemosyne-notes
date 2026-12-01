import { assembleWorkbenchPrompt, runtimeCapture } from './context.js';
import { getTTRuntime, prepareNativeProfile, startNativeRun, releaseNativeRun, toProviderMessages, WORKBENCH_OUTPUT_PATH } from './tt.js';
import { describeRunEvent, describeRunFailure, watchInactivity } from './progress.js';
import { runFailure, nativeToolFailure, readToolFailure, failureDetails } from './failures.js';
import { createRunTelemetry, normalizeUsage } from './telemetry.js';

const RUN_INSTRUCTIONS = [
    '你在独立记事簿工作台中工作，正文聊天可以同时继续。',
    '修改工具只提交待审核草案；不要等人类在工具回调内审核。',
    '需要修改时调用已提供的记事簿工具。不要直接写入世界书、用户或角色设定。',
    '收到 repair_required 时只修补回执指定的未完成部分，保留已成功草案；blocked 或执行异常时停止。不要反复重交成功项。',
    '先完成本轮所有业务工具并核对回执。有未完成或待修项目时继续处理，不得提前结束。业务工具与收尾文件分轮执行。',
    '业务回执确认完整后，下一轮先用 workspace.write_file 将你撰写的改动说明与结果确认完整写入 ' + WORKBENCH_OUTPUT_PATH + '，紧接着在同一轮调用 workspace.finish，finish 必须是最后一个工具。不再单独请求一轮结束。说明须区分待审核草案和实际写入；只写此文件，不调用 workspace.commit。',
    '本轮若只登记归档计划，文件仅需一小段登记回执，说明接下来自动开始第一批或暂停原因；无需复述计划表或撰写尚不存在的草案说明。首批由工作台在本轮结束后另行调度，不在登记轮调用编辑工具。',
].join('\n');
const REPLY_TOOLS = [
    { name: 'workspace_write_file', description: '完整保存本轮给用户的改动说明和结果确认。业务回执确认完成后调用，随后在同轮调用 workspace_finish。', parameters: {
        type: 'object', additionalProperties: false, properties: { path: { type: 'string', enum: [WORKBENCH_OUTPUT_PATH] }, content: { type: 'string' } }, required: ['path', 'content'],
    } },
    { name: 'workspace_finish', description: '在完整说明文件保存成功后结束本轮；必须是当前回复的最后一个工具。', parameters: {
        type: 'object', additionalProperties: false, properties: { reason: { type: 'string' } },
    } },
];
const MAX_MODEL_ROUNDS = 12;

function aborted(signal) {
    if (signal?.aborted) throw signal.reason instanceof Error ? signal.reason : new DOMException('已停止', 'AbortError');
}
function fail(message, code, partial) {
    const error = new Error(message); error.code = code;
    if (partial !== undefined) error.partial = partial;
    return error;
}
function safeResult(value) { return JSON.stringify(value === undefined ? null : value); }
function notify(callback, ...args) { try { callback?.(...args); } catch { /* Rendering cannot strand a run. */ } }

function addUsage(total, next) {
    if (!next || typeof next !== 'object') return total;
    const result = { ...(total ?? {}) };
    for (const [key, value] of Object.entries(next)) {
        if (typeof value === 'number' && Number.isFinite(value)) result[key] = (Number(result[key]) || 0) + value;
        else if (value && typeof value === 'object' && !Array.isArray(value)) result[key] = addUsage(result[key], value);
    }
    return result;
}

function replyProtocol(capture, { signal, onToolRoundComplete, onReply, onActivity, replyOnly }) {
    let readyForReply = replyOnly === true || !onToolRoundComplete, text = '', phase = '', saved = false, sealed = replyOnly === true, nativeSignal;
    const active = () => { aborted(signal); aborted(nativeSignal); };
    const activity = event => notify(onActivity, { sourceId: capture.sourceId, ...event });
    return {
        get text() { return text; },
        get ready() { return readyForReply; },
        get saved() { return saved; },
        get sealed() { return sealed; },
        bindSignal(value) { nativeSignal = value; },
        activity,
        async completeRound(info) {
            active();
            const values = info.results.map(result => result.value);
            const result = await onToolRoundComplete?.({ sourceId: capture.sourceId, signal: nativeSignal ?? signal, ...info });
            active();
            const blocked = result?.status === 'blocked' ? result : values.find(value => value?.status === 'blocked');
            if (blocked) throw fail(blocked.message || blocked.reason || '本轮无法继续，请核对保留的草案。', blocked.code || 'workbench_blocked');
            phase = result?.status || '';
            if (result) readyForReply = result.readyForReply === true;
            else if (values.some(value => value?.status === 'repair_required')) readyForReply = false;
            else if (values.some(value => ['pending_review', 'planned', 'ready'].includes(value?.status))) readyForReply = true;
            if (readyForReply && (['pending_review', 'planned', 'ready', 'awaiting_reply'].includes(result?.status)
                || values.some(value => ['pending_review', 'planned', 'ready'].includes(value?.status)))) sealed = true;
            return { status: phase, readyForReply };
        },
        async save(value, info = {}) {
            active();
            if (!readyForReply) throw fail('本轮业务尚未完成，不能保存结果确认或结束。', 'reply_before_ready');
            if (typeof value !== 'string' || !value.trim()) throw fail('没有完整工作台回复文件。', 'missing_output');
            if (saved) {
                if (text !== value) throw fail('结果确认已保存，不能覆盖已经开放审核的说明。', 'reply_already_saved');
                return;
            }
            await onReply?.({ sourceId: capture.sourceId, path: WORKBENCH_OUTPUT_PATH, text: value, signal: nativeSignal ?? signal, ...info });
            active();
            text = value; saved = true; sealed = true;
            activity({ type: 'reply_saved', path: WORKBENCH_OUTPUT_PATH, ...info });
        },
    };
}

function combineToolSignals(...values) {
    const signals = [...new Set(values.filter(Boolean))];
    const noop = () => {};
    if (!signals.length) return { signal: undefined, dispose: noop };
    if (signals.length === 1) return { signal: signals[0], dispose: noop };
    if (typeof globalThis.AbortSignal?.any === 'function') {
        return { signal: globalThis.AbortSignal.any(signals), dispose: noop };
    }
    // Older WebViews have AbortController but no AbortSignal.any. Remove both
    // listeners on abort or completion, including when the tool callback rejects.
    const controller = new AbortController();
    const listeners = [];
    const dispose = () => {
        for (const [signal, listener] of listeners.splice(0)) signal.removeEventListener('abort', listener);
    };
    const forward = signal => {
        if (!controller.signal.aborted) controller.abort(signal.reason);
        dispose();
    };
    for (const signal of signals) {
        if (signal.aborted) { forward(signal); break; }
        const listener = () => forward(signal);
        listeners.push([signal, listener]);
        signal.addEventListener('abort', listener, { once: true });
    }
    return { signal: controller.signal, dispose };
}

/** A run consumes one frozen story/material selection. UI chat switching is safe:
 * no live context is read here and no global generation/preset settings are edited. */
export async function runWorkbench(capture, options = {}) {
    const { signal, messages = [], tools = [], onText, onReasoning, onStatus, onTool, onRunStart, onCancel } = options;
    const telemetry = createRunTelemetry({ sourceId: capture.sourceId, onActivity: options.onActivity });
    const protocol = replyProtocol(capture, { ...options, onActivity: event => telemetry.emit(event) });
    telemetry.emit({ type: 'run_started' });
    try {
        aborted(signal);
        const saved = runtimeCapture(capture);
        notify(onStatus, '正在组装已选材料');
        const instructions = options.plainReply ? '' : capture.sourceId === 'main' ? RUN_INSTRUCTIONS
            : RUN_INSTRUCTIONS.replaceAll('workspace.write_file', 'workspace_write_file').replaceAll('workspace.finish', 'workspace_finish');
        const assembled = await assembleWorkbenchPrompt(capture, messages, instructions);
        aborted(signal);
        let result;
        if (options.plainReply && capture.sourceId === 'main') {
            const {requestMainDiscussion} = await import('./providers.js');
            const started = performance.now();
            protocol.activity({ type: 'model_started', round: 1, attempt: 1, timingSource: 'local' });
            try {
                result = await requestMainDiscussion(capture, saved, toProviderMessages(assembled.promptSnapshot), {signal,onText,onReasoning,onStatus});
                protocol.activity({ type: 'model_completed', round: 1, attempt: 1, timingSource: 'local',
                    elapsedMs: result.timing?.elapsedMs ?? performance.now() - started,
                    usage: normalizeUsage(result.usage, { format: result.usageFormat, source: 'provider' }) });
            } catch (error) {
                protocol.activity({ type: 'model_failed', round: 1, attempt: 1, timingSource: 'local', errorCode: error.code,
                    elapsedMs: error.partial?.timing?.elapsedMs ?? performance.now() - started,
                    usage: normalizeUsage(error.partial?.usage, { format: error.partial?.usageFormat, source: 'provider', incomplete: true }) });
                if (signal?.aborted || error.name === 'AbortError') throw error;
                throw runFailure(error, 'model', {}, saved.settings);
            }
            await protocol.completeRound({ round: 1, calls: [], results: [] });
            await protocol.save(result.text, { round: 1 });
        } else if (capture.sourceId === 'main') {
            result = await runNative(capture, saved, assembled, { signal, tools, onText, onReasoning, onStatus, onTool, onRunStart, onCancel, protocol, telemetry });
        } else {
            const request = options.requestChannel ?? (await import('./providers.js')).requestChannel;
            result = await runProvider(capture, saved, assembled, { signal, tools, onText, onReasoning, onStatus, onTool, request, protocol, replyOnly: options.replyOnly });
        }
        telemetry.markEnd();
        await telemetry.drain();
        protocol.activity({ type: 'run_completed' });
        return { ...result, stats: telemetry.snapshot() };
    } catch (error) {
        telemetry.markEnd();
        if (!signal?.aborted && error.name !== 'AbortError') await telemetry.drain();
        protocol.activity({ type: signal?.aborted || error.name === 'AbortError' ? 'run_cancelled' : 'run_failed', errorCode: error.code });
        error.stats = telemetry.snapshot();
        throw error;
    } finally {
        telemetry.close();
    }
}

async function runProvider(capture, saved, assembled, { signal, tools, onText, onReasoning, onStatus, onTool, request, protocol, replyOnly }) {
    const messages = toProviderMessages(assembled.promptSnapshot);
    const channel = { ...saved.channel, ...capture.generationSettings };
    const allTools = tools.length || replyOnly ? [...tools, ...REPLY_TOOLS] : tools;
    const allow = new Set(allTools.map(tool => tool.name));
    const business = new Set(tools.map(tool => tool.name));
    const completed = new Map();
    const diagnosticSettings = { ...saved.settings, key: saved.channel?.key };
    let usage = null, result, reasoning = '';
    const finish = round => {
        return { text: protocol.text, ...(reasoning ? { reasoning } : {}), usage, finishReason: 'stop', outputPath: WORKBENCH_OUTPUT_PATH };
    };
    for (let round = 1; round <= MAX_MODEL_ROUNDS; round++) {
        aborted(signal);
        const prefix = reasoning ? reasoning + '\n\n' : '';
        const modelStarted = performance.now();
        protocol.activity({ type: 'model_started', round, attempt: 1, timingSource: 'local' });
        try {
            result = await request(channel, messages, { tools: allTools, signal, onText, onStatus,
                onReasoning: (delta, complete) => notify(onReasoning, delta, prefix + complete), round });
        } catch (error) {
            protocol.activity({ type: 'model_failed', round, attempt: 1, timingSource: 'local', errorCode: error.code,
                elapsedMs: error.partial?.timing?.elapsedMs ?? performance.now() - modelStarted,
                usage: normalizeUsage(error.partial?.usage, { format: error.partial?.usageFormat, source: 'provider', incomplete: true }) });
            if (signal?.aborted || error.name === 'AbortError') throw error;
            throw runFailure(error, 'model', { round }, diagnosticSettings);
        }
        aborted(signal);
        if (result.reasoning) reasoning = prefix + result.reasoning;
        usage = addUsage(usage, result.usage);
        protocol.activity({ type: 'model_completed', round, attempt: 1, timingSource: 'local',
            elapsedMs: result.timing?.elapsedMs ?? performance.now() - modelStarted,
            usage: normalizeUsage(result.usage, { format: result.usageFormat, source: 'provider' }) });
        if (!result.toolCalls?.length) {
            if (['length', 'max_tokens', 'content_filter'].includes(result.finishReason)) throw runFailure(fail('本次输出未完整结束；已提交的草案仍可查看，请缩短下一批。', 'incomplete_response', result), 'model', { round }, diagnosticSettings);
            await protocol.completeRound({ round, calls: [], results: [] });
            await protocol.save(result.text ?? '', { round });
            return finish(round);
        }
        // Only complete, parsed tool calls reach this boundary. Providers reject
        // truncated JSON; never guess or automatically replay a partial mutation.
        messages.push({ role: 'assistant', content: result.text ?? '', ...(result.reasoning ? { reasoning_content: result.reasoning } : {}), tool_calls: result.toolCalls.map(call => ({
            id: call.id, type: 'function', function: { name: call.name, arguments: safeResult(call.arguments) },
        })) });
        const roundResults = [], roundCalls = result.toolCalls.map(({ id, name }) => ({ id, name }));
        const hasBusiness = result.toolCalls.some(call => business.has(call.name));
        let explicitFinish = false;
        for (const [index, call] of result.toolCalls.entries()) {
            aborted(signal);
            if (!call.id || !allow.has(call.name) || (business.has(call.name) && !onTool)) throw runFailure(fail('模型返回了未授权的工作台工具。', 'invalid_tool_call', result), 'tool', { toolName: call.name, callId: call.id }, diagnosticSettings);
            const signature = call.name + ':' + safeResult(call.arguments);
            const previous = completed.get(call.id);
            if (previous && previous.signature !== signature) throw runFailure(fail('模型重复使用工具调用编号且更改参数；已停止本批。', 'tool_call_id_collision', result), 'tool', { toolName: call.name, callId: call.id }, diagnosticSettings);
            let value = previous?.value;
            let elapsedMs = previous?.elapsedMs;
            if (!previous) {
                const toolStarted = performance.now();
                notify(onStatus, '执行工作台工具 ' + call.name);
                protocol.activity({ type: 'tool_started', round, callId: call.id, toolName: call.name });
                try {
                    if (business.has(call.name)) {
                        if (protocol.sealed) throw fail('本轮草案已封存，请完成结果确认，不得继续修改。', 'phase_sealed');
                        value = await onTool(call.name, call.arguments, { callId: call.id, signal, scope: capture.scope, round });
                        if (value?.status === 'blocked') throw fail(value.message || value.reason || '本轮已暂停，请核对草案。', value.code || 'workbench_blocked');
                    } else {
                        if (hasBusiness) throw fail('请先确认整轮业务工具回执，再在下一轮写说明并结束。', 'reply_before_ready');
                        if (call.name === 'workspace_write_file') {
                            if (call.arguments?.path !== WORKBENCH_OUTPUT_PATH || Object.keys(call.arguments ?? {}).some(key => !['path', 'content'].includes(key)))
                                throw fail('结果确认只允许写入指定工作台回复文件。', 'invalid_output_path');
                            await protocol.save(call.arguments.content, { round });
                            value = { status: 'reply_saved', path: WORKBENCH_OUTPUT_PATH };
                        } else {
                            if (!protocol.ready || !protocol.saved) throw fail('先完成业务并保存完整结果确认，再结束。', 'finish_before_reply');
                            if (index !== result.toolCalls.length - 1) throw fail('结束必须是本轮最后一个工具。', 'tool_after_finish');
                            explicitFinish = true;
                            value = { status: 'completed' };
                        }
                    }
                }
                catch (error) {
                    protocol.activity({ type: 'tool_failed', round, callId: call.id, toolName: call.name,
                        elapsedMs: performance.now() - toolStarted, timingSource: 'local', errorCode: error.code });
                    if (signal?.aborted || error.name === 'AbortError') throw error;
                    const failure = runFailure(error, 'tool', { toolName: call.name, callId: call.id, round }, diagnosticSettings);
                    failure.partial = { ...result, reasoning };
                    throw failure; // Known repairable business issues return structured receipts instead.
                }
                aborted(signal);
                elapsedMs = performance.now() - toolStarted;
                completed.set(call.id, { signature, value, elapsedMs });
            }
            if (business.has(call.name)) roundResults.push({ id: call.id, name: call.name, value });
            messages.push({ role: 'tool', tool_call_id: call.id, content: safeResult(value) });
            notify(onStatus, '工作台工具 ' + call.name + ' 已返回');
            protocol.activity({ type: 'tool_completed', round, callId: call.id, toolName: call.name, resultStatus: value?.status,
                elapsedMs, timingSource: 'local', ...(call.name === 'workspace_write_file' ? { path: WORKBENCH_OUTPUT_PATH } : {}) });
        }
        await protocol.completeRound({ round, calls: roundCalls, results: roundResults });
        // A fully persisted reply is the local runner's terminal artifact. Do not
        // buy another model request solely because it omitted the virtual finish.
        if (!hasBusiness && protocol.saved && (explicitFinish || result.toolCalls.some(call => call.name === 'workspace_write_file'))) return finish(round);
    }
    throw fail('本批工具往返超过 12 次，已停止。请查看已保存草案后缩小任务。', 'tool_round_limit', result);
}

async function runNative(capture, saved, assembled, { signal, tools, onText, onReasoning, onStatus, onTool, onRunStart, onCancel, protocol, telemetry }) {
    const agent = saved.runtime.api.agent;
    notify(onStatus, '正在连接正文主 API');
    const profileId = await prepareNativeProfile(agent, tools, saved.duties + '\n' + RUN_INSTRUCTIONS);
    aborted(signal);
    const completed = new Map();
    const local = new AbortController();
    protocol.bindSignal(local.signal);
    let stageQueue = Promise.resolve(), nativeTerminalObserved = false, drainingToolFailure = false;
    let watchdog, lastStage, pendingToolFailure, stopToolFailure, cancellation;
    const requestCancel = runId => cancellation ??= Promise.resolve().then(() => agent.cancel(runId)).then(
        receipt => { notify(onCancel, { runId, receipt }); },
        error => { notify(onCancel, { runId, error }); },
    );
    const stopFailedTool = (name, execution, error) => {
        pendingToolFailure ??= runFailure(error, 'tool', { toolName: name, callId: execution.callId,
            runId: execution.runId, errorCode: 'extension.tool_error' }, saved.settings);
        local.abort(pendingToolFailure);
        if (!nativeTerminalObserved) requestCancel(execution.runId);
        stopToolFailure?.(pendingToolFailure);
        return pendingToolFailure;
    };
    const progress = stage => {
        watchdog?.progress(stage);
        if (lastStage !== stage) { lastStage = stage; notify(onStatus, stage); }
    };
    const handle = await startNativeRun(agent, {
        chatRef: capture.chatRef, stableChatId: capture.stableChatId, generationType: 'normal', profileId,
        promptSnapshot: assembled.promptSnapshot,
        frozenRunInputSnapshot: assembled.frozenRunInputSnapshot ?? saved.frozen,
        generationIntent: assembled.generationIntent, presentation: 'background',
        options: { stream: capture.generationSettings.stream, startWithEmptyPersist: true },
    }, async (name, args, execution) => {
        if (nativeTerminalObserved) throw fail('此工具调用来自已经结束的工作台任务。', 'stale_tool_call');
        if (pendingToolFailure) throw pendingToolFailure;
        aborted(signal); aborted(local.signal); aborted(execution.signal);
        if (!onTool) throw stopFailedTool(name, execution, new Error('没有可用的记事簿工具处理器。'));
        const signature = name + ':' + safeResult(args);
        const prior = completed.get(execution.callId);
        if (prior) {
            if (prior.signature !== signature) throw stopFailedTool(name, execution, new Error('工具调用编号冲突。'));
            return prior.promise;
        }
        // A native cancellation receipt may precede the native tool signal.
        // Forward the local stop immediately so an in-flight preparation cannot
        // submit stale drafts after the same workbench job has been retried.
        const combined = combineToolSignals(signal, local.signal, execution.signal);
        progress('执行工作台工具 ' + name);
        const record = { signature, name, value: undefined, promise: null };
        const precedingStages = stageQueue;
        const promise = Promise.resolve().then(async () => {
            await precedingStages;
            aborted(combined.signal);
            if (nativeTerminalObserved) throw fail('此工具调用来自已经结束的工作台任务。', 'stale_tool_call');
            if (drainingToolFailure) throw pendingToolFailure;
            if (protocol.sealed) throw fail('本轮草案已封存，请完成结果确认，不得继续修改。', 'phase_sealed');
            record.started = performance.now();
            protocol.activity({ type: 'tool_started', runId: execution.runId, invocationId: execution.invocationId || 'inv_root', callId: execution.callId, toolName: name });
            return onTool(name, args, { ...execution, invocationId: execution.invocationId || 'inv_root', signal: combined.signal, scope: capture.scope });
        }).then(value => {
            aborted(combined.signal);
            if (value?.status === 'blocked') throw fail(value.message || value.reason || '本轮已暂停，请核对草案。', value.code || 'workbench_blocked');
            record.value = value;
            progress('工作台工具 ' + name + ' 已返回');
            protocol.activity({ type: 'tool_completed', runId: execution.runId, invocationId: execution.invocationId || 'inv_root', callId: execution.callId, toolName: name, resultStatus: value?.status,
                elapsedMs: performance.now() - record.started, timingSource: 'local' });
            return value;
        }).catch(error => {
            protocol.activity({ type: 'tool_failed', runId: execution.runId, invocationId: execution.invocationId || 'inv_root', callId: execution.callId, toolName: name,
                ...(record.started != null ? { elapsedMs: performance.now() - record.started } : {}), timingSource: 'local', errorCode: error.code });
            if (signal?.aborted || error.name === 'AbortError') throw error;
            throw stopFailedTool(name, execution, error);
        }).finally(combined.dispose);
        record.promise = promise;
        completed.set(execution.callId, record);
        return promise;
    });
    try { await onRunStart?.({ runId: handle.runId, stableChatId: capture.stableChatId, sourceId: 'main' }); }
    catch (error) {
        local.abort(); releaseNativeRun(agent, handle.runId);
        try { await agent.cancel(handle.runId); } catch (cancelError) { error.cancelError = cancelError; }
        error.runId = handle.runId; throw error;
    }
    let stopEvents = () => {}, stopLive = () => {}, flushTimer;
    let settled = false, finalizing = false, preview = '', shown = '', shownReasoning = '', lastFailure = '';
    const responses = new Map(), reasonings = new Map();
    const fullReasoning = () => [...reasonings.values()].filter(Boolean).join('\n\n');
    let latestResponse = '';
    const flush = () => {
        clearTimeout(flushTimer);
        flushTimer = undefined;
        if (settled) return;
        const visibleText = protocol.saved ? protocol.text : preview;
        if (visibleText !== shown) {
            const delta = visibleText.startsWith(shown) ? visibleText.slice(shown.length) : '';
            shown = visibleText; notify(onText, delta, visibleText);
        }
        const reasoning = fullReasoning();
        if (reasoning !== shownReasoning) {
            const delta = reasoning.startsWith(shownReasoning) ? reasoning.slice(shownReasoning.length) : '';
            shownReasoning = reasoning; notify(onReasoning, delta, reasoning);
        }
    };
    const schedulePreview = () => { if (!flushTimer) flushTimer = setTimeout(flush, 60); };
    const cleanup = () => {
        local.abort(); stopEvents(); stopLive(); watchdog?.stop(); clearTimeout(flushTimer);
        signal?.removeEventListener('abort', onAbort); releaseNativeRun(agent, handle.runId);
    };
    let rejectRun;
    const stop = (error, diagnostic) => {
        if (settled) return;
        flush();
        error.partial = { ...error.partial, text: protocol.saved ? protocol.text : preview, reasoning: fullReasoning() };
        settled = true;
        // Cancellation is per run and never invokes the main-chat stop button.
        error.runId = handle.runId;
        if (nativeTerminalObserved) error.nativeTerminal = true;
        else { error.cancellation = 'requested'; requestCancel(handle.runId); }
        cleanup();
        if (diagnostic) diagnostic.then(() => rejectRun(error), () => rejectRun(error));
        else rejectRun(error);
    };
    const onAbort = () => stop(signal.reason instanceof Error ? signal.reason : new DOMException('已停止', 'AbortError'));
    const rounds = new Map(), reportedCalls = new Set(), usageRounds = new Set();
    let latestRound = 0, nativeUsage = null, hadRoundCompletion = false;
    const enqueueStage = action => {
        stageQueue = stageQueue.then(async () => {
            if (settled) return;
            aborted(signal); aborted(local.signal);
            return action();
        });
        stageQueue.catch(error => {
            const failure = runFailure(error, 'run', { runId: handle.runId }, saved.settings);
            if (finalizing && !settled) {
                // The native run really completed; a failed local receipt is a
                // persistence failure, not a new native cancellation request.
                flush(); failure.runId = handle.runId; failure.nativeTerminal = true;
                failure.partial = { ...failure.partial, text: protocol.saved ? protocol.text : preview, reasoning: fullReasoning() };
                settled = true; cleanup(); rejectRun(failure);
            } else stop(failure);
        });
        return stageQueue;
    };
    const completeNativeRound = entry => {
        if (entry.queued || entry.expected === null || entry.finished.size < entry.expected) return;
        entry.queued = true;
        enqueueStage(async () => {
            const results = [];
            for (const [id] of entry.calls) {
                const record = completed.get(id);
                if (!record) continue;
                const value = await record.promise;
                results.push({ id, name: record.name, value });
            }
            await protocol.completeRound({ runId: handle.runId, round: entry.round,
                calls: [...entry.calls].map(([id, name]) => ({ id, name })), results });
            for (const result of results) reportedCalls.add(result.id);
            hadRoundCompletion = true;
        });
    };
    const recordRoundEvent = event => {
        const p = event.payload ?? {};
        if (!Number.isSafeInteger(p.round) || p.round < 1) return;
        latestRound = Math.max(latestRound, p.round);
        const key = String(p.invocationId || 'root') + ':' + p.round;
        let entry = rounds.get(key);
        if (!entry) {
            entry = { round: p.round, calls: new Map(), finished: new Set(), expected: null, queued: false };
            rounds.set(key, entry);
        }
        if (event.type === 'model_completed' && Number.isSafeInteger(p.toolCallCount) && p.toolCallCount >= 0) entry.expected = p.toolCallCount;
        if (event.type.startsWith('tool_call_') && p.callId) {
            entry.calls.set(p.callId, String(p.toolId || p.name || '').split(':').pop());
            if (event.type === 'tool_call_completed') entry.finished.add(p.callId);
        }
        completeNativeRound(entry);
    };
    const saveNativeReply = async info => {
        const file = await agent.readWorkspaceFile({ runId: handle.runId, path: WORKBENCH_OUTPUT_PATH });
        if (settled) return;
        await protocol.save(file?.text, { runId: handle.runId, ...info });
        if (settled) return;
        notify(onText, protocol.text.startsWith(shown) ? protocol.text.slice(shown.length) : '', protocol.text);
        shown = protocol.text;
    };
    return new Promise((resolve, reject) => {
        rejectRun = reject;
        stopToolFailure = error => stop(error);
        if (pendingToolFailure) { stop(pendingToolFailure); return; }
        signal?.addEventListener('abort', onAbort, { once: true });
        if (signal?.aborted) { onAbort(); return; }
        const seconds = capture.generationSettings.timeoutSec;
        watchdog = watchInactivity(seconds, '等待 TT 首条运行记录', stage =>
            stop(fail(`正文主 API 连续 ${seconds} 秒未见进展。最后阶段：${stage}。`, 'timeout', { text: preview })));
        progress('等待 TT 首条运行记录');
        const resultEvents = [];
        try {
            stopEvents = agent.subscribe(handle.runId, event => {
                if (settled || finalizing) return;
                if (!telemetry.observeNative(event, handle.runId, agent)) return;
                if (drainingToolFailure) {
                    if (['run_completed', 'run_partial_success', 'run_failed', 'run_cancelled'].includes(event.type)) nativeTerminalObserved = true;
                    return;
                }
                const p = event.payload ?? {};
                if (event.type === 'model_call_attempt_started') {
                    if (Number.isSafeInteger(p.round) && p.round > MAX_MODEL_ROUNDS) {
                        stop(fail('本批工具往返超过 12 次，已停止。已保存草案与确认说明仍保留。', 'tool_round_limit'));
                        return;
                    }
                }
                if (event.type === 'model_completed') {
                    const key = String(p.invocationId || 'root') + ':' + p.round;
                    if (!usageRounds.has(key)) { usageRounds.add(key); nativeUsage = addUsage(nativeUsage, p.usage); }
                }
                recordRoundEvent(event);
                if (event.type === 'tool_result_stored') resultEvents.push(event);
                const stage = describeRunEvent(event);
                if (stage) progress(stage);
                if (event.type === 'tool_call_failed') {
                    const error = nativeToolFailure(handle.runId, event, saved.settings, resultEvents);
                    pendingToolFailure = error;
                    if (p.toolId === 'builtin:workspace.finish' || p.name === 'workspace.finish') {
                        // Finish may fail in the same journal page as a complete
                        // reply. Freeze new tools and cancel native continuation
                        // now, but keep the queued local commits reviewable.
                        drainingToolFailure = true;
                        requestCancel(handle.runId);
                        const diagnostic = readToolFailure(agent, error, saved.settings);
                        stageQueue.then(() => stop(error, diagnostic), () => { /* Local stage failures are reported separately. */ });
                        return;
                    }
                    // Cancel and latch the failure before awaiting its diagnostic file.
                    stop(error, readToolFailure(agent, error, saved.settings));
                    return;
                }
                if (event.type === 'model_call_attempt_failed') {
                    lastFailure = describeRunFailure(event, saved.settings);
                    if (lastFailure) notify(onStatus, '模型调用失败：' + lastFailure);
                } else if (event.type === 'model_completed') lastFailure = '';
                if (event.type === 'workspace_file_written' && p.path === WORKBENCH_OUTPUT_PATH && p.mode !== 'append') {
                    enqueueStage(async () => {
                        // Older event schemas may omit round counts. Defer those
                        // runs to authoritative completion instead of guessing.
                        if (protocol.ready) await saveNativeReply({ round: p.round ?? latestRound });
                    });
                }
                if (!['run_completed', 'run_partial_success', 'run_failed', 'run_cancelled'].includes(event.type)) return;
                finalizing = true; nativeTerminalObserved = true;
                if (event.type !== 'run_completed') {
                    const cancelled = event.type === 'run_cancelled';
                    const detail = describeRunFailure(event, saved.settings);
                    const error = cancelled ? new DOMException('已停止', 'AbortError')
                        : runFailure(fail([detail, lastFailure].filter((value, index, all) => value && all.indexOf(value) === index).join('\n') || 'TT 工作台任务未完整完成；已提交草案仍可查看。', event.type,
                            { text: protocol.saved ? protocol.text : preview, reasoning: fullReasoning() }), lastFailure ? 'model' : 'run', { runId: handle.runId }, saved.settings);
                    error.runId = handle.runId; error.nativeTerminal = true;
                    // One journal page can contain the completed write and a
                    // later finish failure. Drain the already queued checkpoint
                    // and reply commits before reporting that real failure.
                    stageQueue.then(() => {
                        if (settled) return;
                        error.partial = { ...error.partial, text: protocol.saved ? protocol.text : preview, reasoning: fullReasoning() };
                        flush(); settled = true; cleanup(); reject(error);
                    }, () => { /* The stage's error handler reports local failures. */ });
                    return;
                }
                progress('读取已完成的工作台回复文件');
                enqueueStage(async () => {
                    const results = [];
                    for (const [id, record] of completed) {
                        const value = await record.promise;
                        if (!reportedCalls.has(id)) results.push({ id, name: record.name, value });
                    }
                    if (!hadRoundCompletion || results.length) await protocol.completeRound({ runId: handle.runId, round: latestRound || 1,
                        calls: results.map(({ id, name }) => ({ id, name })), results });
                    await saveNativeReply({ round: latestRound || 1 });
                }).then(() => {
                        if (settled) return;
                        flush(); settled = true; cleanup();
                        notify(onText, protocol.text.startsWith(shown) ? protocol.text.slice(shown.length) : '', protocol.text);
                        const reasoning = fullReasoning();
                        resolve({ text: protocol.text, ...(reasoning ? { reasoning } : {}), usage: nativeUsage, finishReason: 'stop', runId: handle.runId, outputPath: WORKBENCH_OUTPUT_PATH });
                    }).catch(error => {
                        if (!settled) {
                            flush(); error.runId = handle.runId;
                            error.partial = { ...error.partial, text: preview, reasoning: fullReasoning() };
                            settled = true; cleanup(); reject(error);
                        }
                    });
            }, { afterSeq: 0, intervalMs: 750, limit: 100, onError: error => stop(error) });
            if (settled) stopEvents();
            if (!settled && typeof agent.subscribeLiveProjection === 'function') {
                stopLive = agent.subscribeLiveProjection(handle.runId, update => {
                    if (settled || finalizing) return;
                    const active = update.type === 'responseAppend' ? update
                        : update.type === 'responseReplace' ? update.response : null;
                    if (active?.text) progress('已收到模型正文');
                    else if (active?.reasoning) progress('已收到模型推理');
                    else if (active?.toolIds?.length || (update.type === 'append' && update.text) || (update.type === 'replace' && update.call))
                        progress('已收到模型工具调用');
                    if (update.type === 'snapshot') {
                        responses.clear(); reasonings.clear();
                        for (const response of update.responses ?? []) {
                            responses.set(response.invocationId, response.text ?? '');
                            reasonings.set(response.invocationId, response.reasoning ?? ''); latestResponse = response.invocationId;
                        }
                        if (update.calls?.length || update.responses?.some(r => r.text || r.reasoning || r.toolIds?.length)) progress('已收到 TT 输出快照');
                    } else if (update.type === 'responseReplace') {
                        const response = update.response;
                        if (response) {
                            responses.set(response.invocationId, response.text ?? '');
                            reasonings.set(response.invocationId, response.reasoning ?? ''); latestResponse = response.invocationId;
                        }
                    } else if (update.type === 'responseAppend') {
                        latestResponse = update.invocationId;
                        responses.set(latestResponse, (responses.get(latestResponse) ?? '') + (update.text ?? ''));
                        reasonings.set(latestResponse, (reasonings.get(latestResponse) ?? '') + (update.reasoning ?? ''));
                    } else if (update.type === 'responseRemove') { responses.delete(update.invocationId); reasonings.delete(update.invocationId); }
                    preview = responses.get(latestResponse) ?? preview;
                    schedulePreview();
                }, { onError: () => { /* Journal remains authoritative; losing preview is not a failed edit. */ } });
            }
        } catch (error) { stop(error); }
    });
}

// One user-initiated tail read, including runs saved by older notebook versions.
export async function readWorkbenchRunLog(runId, runtime) {
    const host = runtime ?? await getTTRuntime();
    const agent = host.api.agent;
    if (typeof agent?.readEvents !== 'function') throw new Error('此 TT 版本未提供运行记录读取接口。');
    const page = await agent.readEvents({runId, beforeSeq: Number.MAX_SAFE_INTEGER, limit: 40});
    const events = page?.events ?? [];
    return (await Promise.all(events.map(async event => {
        const stage = describeRunEvent(event);
        if (!stage) return null;
        const failure = event.type.endsWith('_failed') || event.type === 'run_partial_success';
        let detail = failure ? describeRunFailure(event, host.openai?.oai_settings)
            || 'TT 只记录了失败状态，没有附上错误说明。' : '';
        if (event.type === 'tool_call_failed') {
            const error = nativeToolFailure(runId, event, host.openai?.oai_settings, events);
            await readToolFailure(agent, error, host.openai?.oai_settings);
            detail = failureDetails(error.failure);
        }
        return { label: '#' + event.seq + '　' + stage, detail };
    }))).filter(Boolean);
}

/** Request cancellation of a saved native run after a workbench/page reload.
 * The returned receipt is an acknowledgement, not a claimed terminal state. */
export async function cancelWorkbenchRun(runId, runtime) {
    if (typeof runId !== 'string' || !runId.trim()) throw new Error('工作台任务编号无效。');
    const host = runtime ?? await getTTRuntime();
    if (typeof host.api.agent?.cancel !== 'function') throw new Error('当前 TT 不支持按任务取消。');
    return host.api.agent.cancel(runId.trim());
}
