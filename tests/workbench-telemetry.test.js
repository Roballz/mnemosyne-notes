import test from 'node:test';
import assert from 'node:assert/strict';
import { normalizeUsage, mergeReportedUsage, createRunTelemetry, createModelUsageReader, sumRunStats } from '../lib/workbench/telemetry.js';

const tick = () => new Promise(resolve => setImmediate(resolve));
const deferred = () => { let resolve; const promise = new Promise(done => { resolve = done; }); return { promise, resolve }; };

test('usage normalization preserves reported zeros and each provider cache convention without double counting', () => {
    const openai = normalizeUsage({ prompt_tokens: 100, completion_tokens: 20, total_tokens: 120,
        prompt_tokens_details: { cached_tokens: 0 }, completion_tokens_details: { reasoning_tokens: 8 } });
    assert.equal(openai.inputTokens, 100); assert.equal(openai.cacheReadTokens, 0); assert.equal(openai.reasoningTokens, 8);
    assert.equal(openai.cacheWriteTokens, null);
    const responses = normalizeUsage({ input_tokens: 100, output_tokens: 20, total_tokens: 120,
        input_tokens_details: { cached_tokens: 70 }, output_tokens_details: { reasoning_tokens: 8 } }, { format: 'openai_responses' });
    assert.equal(responses.inputTokens, 100); assert.equal(responses.cacheReadTokens, 70); assert.equal(responses.totalTokens, 120);
    const claude = normalizeUsage({ input_tokens: 100, cache_creation_input_tokens: 200, cache_read_input_tokens: 700, output_tokens: 20 }, { format: 'claude_messages' });
    assert.equal(claude.inputTokens, 1000); assert.equal(claude.cacheWriteTokens, 200); assert.equal(claude.totalTokens, 1020);
    const native = normalizeUsage({ prompt_tokens: 1000, completion_tokens: 20, total_tokens: 1020, prompt_tokens_details: { cached_tokens: 700 } },
        { format: 'claude_messages', source: 'tt_model_turn' });
    assert.equal(native.inputTokens, 1000); assert.equal(native.cacheWriteTokens, null); assert.equal(native.reasoningTokens, null);
    assert.equal(native.unknownReason, 'host_fields_unavailable');
    const missing = normalizeUsage({ input_tokens: 100, cache_read_input_tokens: 700, output_tokens: 20 }, { format: 'claude_messages' });
    assert.equal(missing.inputTokens, 800); assert.equal(missing.inputBasis, 'reported_lower_bound'); assert.equal(missing.totalTokens, null);
});

test('Gemini and normalized native statistics never invent discarded reasoning or cache-write fields', () => {
    const gemini = normalizeUsage({ promptTokenCount: 100, candidatesTokenCount: 30, thoughtsTokenCount: 10, totalTokenCount: 140, cachedContentTokenCount: 70 }, { format: 'gemini' });
    assert.equal(gemini.inputTokens, 100); assert.equal(gemini.outputTokens, 30); assert.equal(gemini.reasoningTokens, 10); assert.equal(gemini.totalTokens, 140);
    const projected = normalizeUsage({ prompt_tokens: 100, completion_tokens: 30, total_tokens: 140, prompt_tokens_details: { cached_tokens: 70 } }, { source: 'tt_model_turn', format: 'gemini' });
    assert.equal(projected.totalTokens, 140); assert.equal(projected.reasoningTokens, null); assert.equal(projected.cacheWriteTokens, null);
    const invalid = normalizeUsage({ prompt_tokens: -1, completion_tokens: NaN, total_tokens: Infinity, prompt_tokens_details: { cached_tokens: '70' } });
    assert.equal(invalid.inputTokens, null); assert.equal(invalid.cacheReadTokens, null); assert.equal(invalid.unknownReason, 'not_reported');
});

test('stream usage snapshots merge fields and nested counters without summing repeated frames or retaining arbitrary metadata', () => {
    let usage = mergeReportedUsage(undefined, { prompt_tokens: 100, completion_tokens: 5,
        prompt_tokens_details: { cached_tokens: 70, secret: 'hidden' }, prompt: 'private story', tool_arguments: 'private edit' });
    usage = mergeReportedUsage(usage, { completion_tokens: 20, completion_tokens_details: { reasoning_tokens: 8 }, prompt_tokens_details: {} });
    usage = mergeReportedUsage(usage, { completion_tokens: 20, total_tokens: 120 });
    assert.deepEqual(usage, { prompt_tokens: 100, completion_tokens: 20, total_tokens: 120,
        prompt_tokens_details: { cached_tokens: 70 }, completion_tokens_details: { reasoning_tokens: 8 } });
});

test('native metadata upserts one round while out-of-order attempts and duplicate callback/journal tools are counted once', async () => {
    const events = [], pending = deferred(), reads = [], base = Date.parse('2026-01-01T00:00:00Z');
    let clock = 0;
    const telemetry = createRunTelemetry({ sourceId: 'main', onActivity: event => events.push(event), now: () => clock, wallNow: () => base + clock });
    const agent = { readModelTurn: async input => { reads.push(input); return pending.promise; } };
    const send = (seq, type, ms, payload) => telemetry.observeNative({ seq, type, timestamp: new Date(base + ms).toISOString(), payload: { invocationId: 'root', round: 1, ...payload } }, 'native', agent);
    // A replayed event can arrive before older events from another observer.
    send(4, 'model_completed', 50, { toolCallCount: 1, narration: { text: 'private narration' } });
    send(4, 'model_completed', 50, { toolCallCount: 1 });
    send(3, 'model_call_attempt_started', 20, { attempt: 2 });
    send(2, 'model_call_attempt_failed', 10, { attempt: 1, message: 'private error body' });
    send(1, 'model_call_attempt_started', 0, { attempt: 1 });
    send(5, 'model_call_retry_scheduled', 12, { nextAttempt: 2, intervalMs: 8 });
    telemetry.emit({ type: 'tool_started', runId: 'native', callId: 'repair-1', toolName: 'repair_patches' });
    telemetry.emit({ type: 'tool_completed', runId: 'native', callId: 'repair-1', toolName: 'repair_patches', resultStatus: 'pending_review', elapsedMs: 8, timingSource: 'local' });
    send(6, 'tool_call_completed', 61, { callId: 'repair-1', toolId: 'extension/mnemosyne-notes:repair_patches', elapsedMs: 11, arguments: 'private edit' });
    send(6, 'tool_call_completed', 61, { callId: 'repair-1', name: 'repair_patches', elapsedMs: 11 });
    await tick();
    assert.deepEqual(reads, [{ runId: 'native', invocationId: 'root', round: 1, maxChars: 1 }]);
    pending.resolve({ provider: { format: 'claude_messages', usage: { prompt_tokens: 1000, completion_tokens: 20, total_tokens: 1020, prompt_tokens_details: { cached_tokens: 700 } } },
        assistant: { text: 'private' }, reasoning: [{ text: 'private reasoning' }], toolCalls: [{ arguments: 'must not retain' }] });
    await telemetry.drain(); clock = 100;
    const stats = telemetry.snapshot();
    assert.equal(stats.modelRequests, 2); assert.equal(stats.modelRounds, 1); assert.equal(stats.retries, 1);
    assert.equal(stats.inputTokens, 1000); assert.equal(stats.cacheReadTokens, 700); assert.equal(stats.cacheWriteTokens, null);
    assert.equal(stats.usageKnownRequests, 1); assert.equal(stats.usageUnknownRequests, 1); assert.equal(stats.usagePartial, true);
    assert.equal(stats.toolCalls, 1); assert.equal(stats.repairCalls, 1); assert.equal(stats.modelMs, 40); assert.equal(stats.toolMs, 11);
    assert.doesNotMatch(JSON.stringify(events), /private|must not retain|arguments|narration/);
    send(7, 'model_completed', 50, { toolCallCount: 1 }); await tick();
    assert.equal(reads.length, 1); assert.equal(telemetry.snapshot().inputTokens, 1000); assert.equal(telemetry.snapshot().usageSource, 'tt_model_turn');
    telemetry.close();
});

test('native metadata read concurrency and final wait are bounded, and late results do not emit after close', async () => {
    const waits = [deferred(), deferred(), deferred()], calls = [], values = [];
    const reader = createModelUsageReader({ readModelTurn: input => { calls.push(input); return waits[calls.length - 1].promise; } }, value => values.push(value), { timeoutMs: 5, concurrency: 2 });
    for (const round of [1, 2, 3, 1]) reader.enqueue({ runId: 'native', invocationId: 'root', round });
    await tick(); assert.equal(calls.length, 2);
    await new Promise(resolve => setTimeout(resolve, 12));
    assert.equal(calls.length, 2, 'timeouts do not launch more concurrent native IPC reads');
    assert.equal(values.length, 2); assert.ok(values.every(value => value.usage.unknownReason === 'metadata_timeout'));
    await reader.drain(5); assert.equal(values.length, 3); reader.close();
    waits[0].resolve({ provider: { usage: { prompt_tokens: 999 } } }); waits[1].resolve({ provider: { usage: { prompt_tokens: 888 } } });
    await tick(); assert.equal(calls.length, 2); assert.equal(values.length, 3);
});

test('native usage supplied directly avoids metadata reads and duplicate completion cannot double totals', async () => {
    const telemetry = createRunTelemetry({ sourceId: 'main' }), agent = { readModelTurn: () => assert.fail('unnecessary metadata read') };
    for (const seq of [1, 2]) telemetry.observeNative({ seq, type: 'model_completed', payload: { round: 1, invocationId: 'root', usage: { prompt_tokens: 10, completion_tokens: 2 } } }, 'native', agent);
    await telemetry.drain();
    assert.equal(telemetry.snapshot().inputTokens, 10); assert.equal(telemetry.snapshot().totalTokens, 12);
    assert.equal(telemetry.snapshot().modelRequests, 1); telemetry.close();
});

test('stalled metadata calls from a closed run still occupy the shared two-call host limit', async () => {
    const pending = [deferred(), deferred(), deferred()], calls = [];
    const agent = { readModelTurn: input => { calls.push(input); return pending[calls.length - 1].promise; } };
    const previous = createModelUsageReader(agent, () => {}, { timeoutMs: 5 });
    previous.enqueue({ runId: 'previous', round: 1 }); previous.enqueue({ runId: 'previous', round: 2 });
    await tick(); previous.close();
    const current = createModelUsageReader(agent, () => {}, { timeoutMs: 5 });
    current.enqueue({ runId: 'current', round: 1 });
    await tick(); assert.equal(calls.length, 2);
    pending[0].resolve({}); await tick();
    assert.equal(calls.length, 3); assert.equal(calls[2].runId, 'current');
    current.close(); pending[1].resolve({}); pending[2].resolve({}); await tick();
});

test('task totals retain unknown fields and identify a known subtotal instead of treating older runs as zero usage', () => {
    const total = sumRunStats([{ modelRequests: 2, modelRounds: 2, retries: 0, inputTokens: 100, outputTokens: 20, cacheReadTokens: 0,
        cacheWriteTokens: null, usageSource: 'provider', usagePartial: false, elapsedMs: 1000 },
    { modelRequests: 1, modelRounds: 1, retries: 0, inputTokens: null, outputTokens: null, cacheReadTokens: null,
        cacheWriteTokens: null, usageSource: 'tt_model_turn', unknownReason: 'metadata_unavailable', usagePartial: true, elapsedMs: 500 }]);
    assert.equal(total.modelRequests, 3); assert.equal(total.inputTokens, 100); assert.equal(total.cacheReadTokens, 0);
    assert.equal(total.cacheWriteTokens, null); assert.equal(total.elapsedMs, 1500); assert.equal(total.usagePartial, true); assert.equal(total.usageSource, 'mixed');
    assert.equal(sumRunStats([]).inputTokens, null); assert.equal(sumRunStats([null]).usagePartial, true);
});

test('usage from a failed stream remains a partial subtotal even when input and output counters were present', () => {
    const telemetry = createRunTelemetry({ sourceId: 'own' });
    telemetry.emit({ type: 'model_started', round: 1, attempt: 1 });
    telemetry.emit({ type: 'model_failed', round: 1, attempt: 1,
        usage: normalizeUsage({ prompt_tokens: 100, completion_tokens: 5 }, { incomplete: true }) });
    const stats = telemetry.snapshot();
    assert.equal(stats.modelRequests, 1); assert.equal(stats.inputTokens, 100); assert.equal(stats.outputTokens, 5);
    assert.equal(stats.usagePartial, true); assert.equal(stats.usageKnownRequests, 0); telemetry.close();
});
