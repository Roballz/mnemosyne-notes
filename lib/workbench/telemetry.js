// Thin, optional telemetry. Never retain prompts, tool arguments/results, model
// text, reasoning text, connection settings, or complete native event payloads.
export const TOKEN_FIELDS = ['inputTokens', 'outputTokens', 'totalTokens', 'cacheReadTokens', 'cacheWriteTokens', 'reasoningTokens'];
const COUNT_FIELDS = ['modelRequests', 'modelRounds', 'retries', 'toolCalls', 'toolFailures', 'repairCalls'];
const numeric = value => Number.isSafeInteger(value) && value >= 0 ? value : null;
const duration = value => typeof value === 'number' && Number.isFinite(value) && value >= 0 ? Math.round(value) : null;
const object = value => value !== null && typeof value === 'object' && !Array.isArray(value);
const first = (...values) => values.map(numeric).find(value => value !== null) ?? null;
const clean = (value, limit = 160) => typeof value === 'string' ? value.slice(0, limit) : undefined;
const emptyTokens = () => Object.fromEntries(TOKEN_FIELDS.map(key => [key, null]));
const sumKnown = values => {
    const known = values.filter(value => numeric(value) !== null);
    const sum = known.reduce((total, value) => total + value, 0);
    return known.length && Number.isSafeInteger(sum) ? sum : null;
};
const RAW_FIELDS = ['prompt_tokens', 'completion_tokens', 'total_tokens', 'input_tokens', 'output_tokens',
    'cache_read_input_tokens', 'cache_creation_input_tokens', 'cached_tokens', 'prompt_cache_hit_tokens', 'reasoning_tokens',
    'promptTokenCount', 'candidatesTokenCount', 'totalTokenCount', 'cachedContentTokenCount', 'thoughtsTokenCount',
    'total_input_tokens', 'total_output_tokens', 'total_thought_tokens', 'total_cached_tokens'];
const DETAIL_FIELDS = {
    prompt_tokens_details: ['cached_tokens'], completion_tokens_details: ['reasoning_tokens'],
    input_tokens_details: ['cached_tokens'], output_tokens_details: ['reasoning_tokens'],
    tokens: ['input_tokens', 'output_tokens'],
};
const nativeUsagePools = new WeakMap();

/** Stream usage frames are snapshots, not deltas. Merge missing fields without
 * adding repeated cumulative counters or retaining arbitrary provider metadata. */
export function mergeReportedUsage(previous, next) {
    const value = {};
    for (const source of [previous, next]) {
        if (!object(source)) continue;
        for (const key of RAW_FIELDS) if (numeric(source[key]) !== null) value[key] = source[key];
        for (const [key, fields] of Object.entries(DETAIL_FIELDS)) for (const field of fields) {
            if (numeric(source[key]?.[field]) === null) continue;
            value[key] ??= {}; value[key][field] = source[key][field];
        }
    }
    return Object.keys(value).length ? value : undefined;
}

/** Keep each provider's reported semantics. Cache/reasoning counters are never
 * inferred from total-minus-input/output; absent optional fields remain null. */
export function normalizeUsage(raw, { source = 'provider', format = '', unknownReason, incomplete = false } = {}) {
    const value = mergeReportedUsage(undefined, raw) || {}, result = { ...emptyTokens(), source, inputBasis: 'unknown' };
    result.cacheReadTokens = first(value.prompt_tokens_details?.cached_tokens, value.input_tokens_details?.cached_tokens,
        value.cached_tokens, value.prompt_cache_hit_tokens, value.cache_read_input_tokens, value.cachedContentTokenCount, value.total_cached_tokens);
    result.cacheWriteTokens = first(value.cache_creation_input_tokens);
    result.reasoningTokens = first(value.completion_tokens_details?.reasoning_tokens, value.output_tokens_details?.reasoning_tokens,
        value.reasoning_tokens, value.thoughtsTokenCount, value.total_thought_tokens);
    const claude = /claude|anthropic/i.test(format) || value.cache_read_input_tokens !== undefined || value.cache_creation_input_tokens !== undefined;
    if (numeric(value.prompt_tokens) !== null) {
        // TT's normalized Claude/Responses/Gemini usage already includes cached
        // input. Adding the cache counter again would double count it.
        result.inputTokens = value.prompt_tokens; result.inputBasis = 'includes_cache';
        result.outputTokens = first(value.completion_tokens);
    } else if (numeric(value.promptTokenCount) !== null) {
        result.inputTokens = value.promptTokenCount; result.inputBasis = 'includes_cache';
        result.outputTokens = first(value.candidatesTokenCount);
    } else if (numeric(value.total_input_tokens) !== null) {
        result.inputTokens = value.total_input_tokens; result.inputBasis = 'includes_cache';
        result.outputTokens = value.total_output_tokens !== undefined && value.total_thought_tokens !== undefined
            ? sumKnown([value.total_output_tokens, value.total_thought_tokens]) : first(value.total_output_tokens);
    } else if (numeric(value.input_tokens) !== null) {
        result.inputTokens = claude ? sumKnown([value.input_tokens, value.cache_creation_input_tokens, value.cache_read_input_tokens]) : value.input_tokens;
        result.inputBasis = claude && (value.cache_creation_input_tokens === undefined || value.cache_read_input_tokens === undefined)
            ? 'reported_lower_bound' : 'includes_cache';
        result.outputTokens = first(value.output_tokens);
    } else {
        result.inputTokens = first(value.tokens?.input_tokens); result.outputTokens = first(value.tokens?.output_tokens, value.output_tokens, value.completion_tokens);
        if (result.inputTokens !== null) result.inputBasis = 'provider_reported';
    }
    result.totalTokens = first(value.total_tokens, value.totalTokenCount);
    // Native Gemini candidate output does not include its separate reasoning
    // counter. Use its reported total; never manufacture a contradictory total.
    if (result.totalTokens === null && result.inputTokens !== null && result.outputTokens !== null
        && value.promptTokenCount === undefined && result.inputBasis !== 'reported_lower_bound')
        result.totalTokens = sumKnown([result.inputTokens, result.outputTokens]);
    if (result.cacheReadTokens !== null && result.inputTokens !== null && result.cacheReadTokens > result.inputTokens) result.cacheReadTokens = null;
    const known = TOKEN_FIELDS.some(key => result[key] !== null);
    result.incomplete = incomplete === true;
    result.unknownReason = unknownReason || (!known ? 'not_reported'
        : incomplete ? 'partial_usage' : TOKEN_FIELDS.some(key => result[key] === null) ? source === 'tt_model_turn' ? 'host_fields_unavailable' : 'partial_usage' : null);
    return result;
}

function tokenMerge(previous, next) {
    if (!previous) return next;
    if (!TOKEN_FIELDS.some(key => numeric(next?.[key]) !== null) && TOKEN_FIELDS.some(key => numeric(previous[key]) !== null)) return previous;
    const result = { ...previous, ...next };
    for (const key of TOKEN_FIELDS) if (numeric(next?.[key]) === null) result[key] = previous[key];
    if (!result.incomplete && TOKEN_FIELDS.every(key => result[key] !== null)) result.unknownReason = null;
    return result;
}
function stamp(event) {
    const value = typeof event?.timestamp === 'string' ? Date.parse(event.timestamp) : NaN;
    return Number.isFinite(value) ? { at: value, timingSource: 'tt_event' } : { at: Date.now(), timingSource: 'unknown' };
}

/** Each completed native round gets at most one small metadata projection.
 * A timed-out native call keeps its slot until it really settles: two stalled
 * host calls cannot turn into an unbounded backlog of concurrent IPC reads. */
export function createModelUsageReader(agent, onUsage, { timeoutMs = 1500, concurrency = 2 } = {}) {
    const entries = new Map(), queue = [], waiters = new Set();
    let pool;
    if (agent && typeof agent === 'object') {
        pool = nativeUsagePools.get(agent);
        if (!pool) { pool = { active: 0, pumps: new Set() }; nativeUsagePools.set(agent, pool); }
    }
    let active = 0, closed = false;
    const wake = () => { for (const fn of [...waiters]) fn(); };
    const report = (entry, raw, format, reason) => {
        if (closed || entry.reported) return;
        entry.reported = true;
        try { onUsage({ ...entry.info, usage: normalizeUsage(raw, { source: 'tt_model_turn', format, unknownReason: reason }) }); }
        catch { /* Metadata projections cannot interrupt the agent. */ }
        wake();
    };
    const pump = () => {
        while (!closed && active < Math.min(2, concurrency) && (!pool || pool.active < 2) && queue.length) {
            const entry = queue.shift(); active++;
            if (pool) pool.active++;
            entry.timer = setTimeout(() => report(entry, null, '', 'metadata_timeout'), timeoutMs);
            Promise.resolve().then(() => agent.readModelTurn({ runId: entry.info.runId,
                ...(entry.info.invocationId ? { invocationId: entry.info.invocationId } : {}), round: entry.info.round, maxChars: 1 })).then(
                result => report(entry, result?.provider?.usage, result?.provider?.format || '', undefined),
                () => report(entry, null, '', 'metadata_unavailable'),
            ).finally(() => {
                clearTimeout(entry.timer); active--;
                if (pool) { pool.active--; for (const next of pool.pumps) next(); }
                else pump();
                wake();
            });
        }
    };
    pool?.pumps.add(pump);
    return {
        enqueue(info) {
            const key = [info.runId, info.invocationId || 'inv_root', info.round].join(':');
            if (closed || entries.has(key) || !Number.isSafeInteger(info.round) || info.round < 1) return false;
            const entry = { info, reported: false }; entries.set(key, entry);
            if (typeof agent?.readModelTurn !== 'function') report(entry, null, '', 'metadata_unavailable');
            else { queue.push(entry); pump(); }
            return true;
        },
        async drain(limitMs = 2000) {
            if (closed || [...entries.values()].every(entry => entry.reported)) return;
            await new Promise(resolve => {
                const done = () => { if (closed || [...entries.values()].every(entry => entry.reported)) finish(); };
                const finish = () => { clearTimeout(timer); waiters.delete(done); resolve(); };
                const timer = setTimeout(() => {
                    for (const entry of entries.values()) report(entry, null, '', 'metadata_timeout');
                    finish();
                }, limitMs);
                waiters.add(done); done();
            });
        },
        close() { if (closed) return; closed = true; queue.length = 0; pool?.pumps.delete(pump); for (const entry of entries.values()) clearTimeout(entry.timer); wake(); },
    };
}

/** A per-run ledger, separate from the UI's bounded activity list. Updates are
 * constant-sized; duplicate tool callbacks/journal events enrich one record. */
export function createRunTelemetry({ sourceId, onActivity, now = () => performance.now(), wallNow = () => Date.now() } = {}) {
    const localId = 'workbench-' + (globalThis.crypto?.randomUUID?.() || wallNow().toString(36) + Math.random().toString(36).slice(2));
    const started = now(), startedAt = wallNow();
    const requests = new Map(), rounds = new Map(), tools = new Map(), usages = new Map(), seenNative = new Set(), lastEvents = new Map();
    const totals = Object.fromEntries(TOKEN_FIELDS.map(key => [key, 0])), coverage = Object.fromEntries(TOKEN_FIELDS.map(key => [key, 0]));
    const usageSources = new Map(), unknownReasons = new Map();
    let runId = localId, ended, closed = false, reader, retries = 0, toolFailures = 0, repairCalls = 0, modelMs = 0, modelTimed = 0, toolMs = 0, toolTimed = 0, knownUsage = 0;
    const count = (map, key, delta) => { if (key) { const next = (map.get(key) || 0) + delta; if (next) map.set(key, next); else map.delete(key); } };
    const roundKey = event => (event.invocationId || 'root') + ':' + (event.round ?? 0);
    const getRound = event => {
        const key = roundKey(event);
        if (!rounds.has(key)) rounds.set(key, { key, attempts: new Map(), completed: false });
        return rounds.get(key);
    };
    const setModelDuration = (record, value) => {
        if (record.elapsedMs != null) { modelMs -= record.elapsedMs; modelTimed--; }
        record.elapsedMs = duration(value);
        if (record.elapsedMs != null) { modelMs += record.elapsedMs; modelTimed++; }
    };
    const reconcileRound = round => {
        const latest = [...round.attempts.values()].sort((a, b) => b.attempt - a.attempt)[0];
        for (const record of round.attempts.values()) {
            const end = record.failed ? record.endedAt : record === latest && round.completed ? round.endedAt : null;
            const source = record.failed ? record.endSource : round.endSource;
            if (record.reportedMs != null) setModelDuration(record, record.reportedMs);
            else setModelDuration(record, record.startedAt != null && end != null && record.startSource === source && source !== 'unknown'
                ? end - record.startedAt : null);
        }
    };
    const updateUsage = (key, next) => {
        const prior = usages.get(key), value = tokenMerge(prior, next);
        const hasCore = usage => usage?.inputTokens != null && usage?.outputTokens != null && !usage.incomplete && usage?.inputBasis !== 'reported_lower_bound';
        if (hasCore(prior)) knownUsage--; if (hasCore(value)) knownUsage++;
        for (const field of TOKEN_FIELDS) {
            if (prior?.[field] != null) { totals[field] -= prior[field]; coverage[field]--; }
            if (value[field] != null) { totals[field] += value[field]; coverage[field]++; }
        }
        count(usageSources, prior?.source, -1); count(usageSources, value.source, 1);
        count(unknownReasons, prior?.unknownReason, -1); count(unknownReasons, value.unknownReason, 1);
        usages.set(key, value);
    };
    const snapshot = () => {
        const modelRequests = requests.size + [...rounds.values()].filter(round => round.completed && !round.attempts.size).length;
        return { version: 1, sourceId, modelRequests, modelRounds: rounds.size, retries, toolCalls: tools.size, toolFailures, repairCalls,
            ...Object.fromEntries(TOKEN_FIELDS.map(key => [key, coverage[key] && Number.isSafeInteger(totals[key]) ? totals[key] : null])),
            usagePartial: modelRequests > knownUsage || [...usages.values()].some(value => value.inputBasis === 'reported_lower_bound'),
            usageSource: usageSources.size === 1 ? [...usageSources.keys()][0] : usageSources.size ? 'mixed' : 'unavailable',
            unknownReason: unknownReasons.size ? [...unknownReasons.keys()].join(',') : modelRequests > knownUsage ? 'not_reported' : null,
            usageKnownRequests: knownUsage, usageUnknownRequests: Math.max(0, modelRequests - knownUsage), usageCoverage: { ...coverage },
            elapsedMs: duration((ended ?? now()) - started), modelMs: modelTimed ? Math.max(0, modelMs) : null, toolMs: toolTimed ? Math.max(0, toolMs) : null,
        };
    };
    const emit = input => {
        if (closed) return;
        if (input.runId) runId = clean(input.runId) || runId;
        const event = { version: 1, type: input.type, sourceId, runId, at: numeric(input.at) ?? wallNow() };
        for (const key of ['invocationId', 'requestId', 'callId', 'toolName', 'resultStatus', 'errorCode', 'path', 'timingSource']) {
            const value = clean(input[key]); if (value !== undefined) event[key] = value;
        }
        for (const key of ['round', 'attempt', 'nextAttempt', 'intervalMs']) if (numeric(input[key]) !== null) event[key] = input[key];
        if (duration(input.elapsedMs) !== null) event.elapsedMs = duration(input.elapsedMs);
        if (input.usage) event.usage = { ...input.usage };
        event.id = clean(input.id, 512) || [runId, event.type, event.callId || event.requestId || roundKey(event), event.attempt ?? ''].join(':');
        // A replay with exactly the same thin data cannot churn UI or totals.
        const signature = JSON.stringify(event);
        if (lastEvents.get(event.id) === signature) return;
        lastEvents.set(event.id, signature);
        if (['model_started', 'model_completed', 'model_failed', 'usage_updated'].includes(event.type)) {
            const round = getRound(event);
            if (event.type === 'model_started' || event.type === 'model_failed') {
                const attempt = event.attempt || 1, key = event.requestId || [runId, round.key, attempt].join(':');
                let record = requests.get(key);
                if (!record) { record = { attempt, elapsedMs: null }; requests.set(key, record); round.attempts.set(attempt, record); if (attempt > 1) retries++; }
                if (event.type === 'model_started') { record.startedAt ??= event.at; record.startSource ??= event.timingSource || 'local'; }
                else { record.failed = true; record.endedAt = event.at; record.endSource = event.timingSource || 'local'; record.reportedMs = event.elapsedMs; }
            }
            if (event.type === 'model_completed') {
                round.completed = true; round.endedAt = event.at; round.endSource = event.timingSource || 'local';
                const record = round.attempts.get(event.attempt || 1);
                if (record && event.elapsedMs != null) record.reportedMs = event.elapsedMs;
            }
            reconcileRound(round);
            if (event.usage) updateUsage(input.usageId || [runId, round.key].join(':'), event.usage);
        }
        if (event.type.startsWith('tool_') && event.callId) {
            let record = tools.get(event.callId);
            if (!record) { record = {}; tools.set(event.callId, record); }
            if (event.toolName === 'repair_patches' && !record.repair) { record.repair = true; repairCalls++; }
            if (event.type === 'tool_failed' && !record.failed) { record.failed = true; toolFailures++; }
            const rank = event.timingSource === 'tt_elapsed' ? 2 : 1;
            if (event.elapsedMs != null && rank >= (record.timeRank || 0)) {
                if (record.elapsedMs != null) { toolMs -= record.elapsedMs; toolTimed--; }
                record.elapsedMs = event.elapsedMs; record.timeRank = rank; toolMs += event.elapsedMs; toolTimed++;
            }
        }
        try { onActivity?.({ ...event, stats: snapshot() }); } catch { /* Optional UI telemetry must not abort work. */ }
        return event;
    };
    return {
        get runId() { return runId; }, snapshot, emit,
        markEnd() { ended ??= now(); },
        observeNative(event, nativeRunId, agent) {
            if (closed) return false;
            const seq = numeric(event?.seq), identity = seq !== null ? nativeRunId + ':' + seq : clean(event?.id, 512);
            if (identity) { if (seenNative.has(identity)) return false; seenNative.add(identity); }
            const p = event?.payload ?? {}, base = { runId: nativeRunId, invocationId: clean(p.invocationId) || 'inv_root', round: numeric(p.round), ...stamp(event) };
            const key = roundKey(base), round = rounds.get(key), attempt = numeric(p.attempt);
            const lastAttempt = Math.max(1, ...(round?.attempts.keys() || [1]));
            const requestId = [nativeRunId, key, attempt || lastAttempt].join(':');
            const id = identity ? identity + ':' + event.type : undefined;
            if (event.type === 'model_call_attempt_started') {
                emit({ ...base, id, type: 'model_started', attempt: attempt || 1, requestId });
                // The host journal is ordered, but merged observers may deliver
                // the completion first. Enrich the eventual attempt row once its
                // start arrives; no new request or usage is counted here.
                if (round?.completed && round.endedAt >= base.at) emit({ ...base, type: 'model_completed',
                    id: [nativeRunId, key, attempt || 1, 'completed'].join(':'), at: round.endedAt,
                    timingSource: round.endSource, attempt: attempt || 1, requestId });
            }
            else if (event.type === 'model_call_attempt_failed') emit({ ...base, id, type: 'model_failed', attempt: attempt || 1, requestId, errorCode: clean(p.errorCode || p.code) });
            else if (event.type === 'model_call_retry_scheduled') emit({ ...base, id, type: 'model_retry_scheduled',
                attempt: numeric(p.nextAttempt) > 1 ? p.nextAttempt - 1 : lastAttempt, nextAttempt: numeric(p.nextAttempt), intervalMs: numeric(p.intervalMs) });
            else if (event.type === 'model_completed') {
                const usage = normalizeUsage(p.usage, { source: 'tt_event', unknownReason: p.usage ? undefined : 'metadata_pending' });
                emit({ ...base, id, type: 'model_completed', attempt: lastAttempt, requestId, usage });
                if (!mergeReportedUsage(undefined, p.usage)) {
                    reader ??= createModelUsageReader(agent, value => emit({ ...value, type: 'usage_updated',
                        id: [value.runId, value.invocationId || 'root', value.round, 'usage'].join(':') }));
                    reader.enqueue({ runId: nativeRunId, invocationId: base.invocationId, round: base.round, attempt: lastAttempt, requestId });
                }
            } else if (['tool_call_requested', 'tool_call_completed', 'tool_call_failed'].includes(event.type) && clean(p.callId)) {
                const name = String(p.toolId || p.name || '').split(':').pop();
                if (/^[\w.-]{1,64}$/.test(name)) emit({ ...base, id, type: event.type === 'tool_call_requested' ? 'tool_started' : event.type === 'tool_call_failed' ? 'tool_failed' : 'tool_completed',
                    callId: p.callId, toolName: name, elapsedMs: duration(p.elapsedMs), timingSource: duration(p.elapsedMs) !== null ? 'tt_elapsed' : base.timingSource, errorCode: clean(p.errorCode) });
            }
            return true;
        },
        async drain() { await reader?.drain(2000); },
        close() { closed = true; reader?.close(); },
        startedAt,
    };
}

/** Task totals sum active run time, not pauses awaiting the human. Missing
 * historical statistics remain unknown rather than becoming zero-cost runs. */
export function sumRunStats(list = []) {
    const values = list.filter(object), result = { version: 1 };
    for (const key of [...COUNT_FIELDS, ...TOKEN_FIELDS, 'elapsedMs', 'modelMs', 'toolMs', 'usageKnownRequests', 'usageUnknownRequests'])
        result[key] = sumKnown(values.map(value => value[key]));
    result.usagePartial = values.length !== list.length || values.some(value => value.usagePartial
        || value.modelRequests == null || value.modelRequests > 0 && (value.inputTokens == null || value.outputTokens == null));
    const sources = [...new Set(values.map(value => value.usageSource).filter(Boolean))];
    result.usageSource = sources.length === 1 ? sources[0] : sources.length ? 'mixed' : 'unavailable';
    result.unknownReason = [...new Set(values.flatMap(value => typeof value.unknownReason === 'string' ? value.unknownReason.split(',') : []))].join(',') || null;
    result.usageCoverage = Object.fromEntries(TOKEN_FIELDS.map(key => [key, sumKnown(values.map(value => value.usageCoverage?.[key]))]));
    return result;
}
