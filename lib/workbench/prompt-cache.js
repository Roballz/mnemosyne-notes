// gproxy marks the whole Claude text block, so only mark complete outgoing
// messages whose stable suffix survives preset assembly. Never edit source text.
export const GPROXY_CACHE_1H = 'GPROXY_MAGIC_STRING_TRIGGER_CACHING_CREATE_1FAS5GV9R5H29T5Y2J9584K6O95M2NBVW52C95CX984FRJY';
const CACHE_5M = 'GPROXY_MAGIC_STRING_TRIGGER_CACHING_CREATE_49VA1S5V19GR4G89W2V695G9W9GV52W95V198WV5W2FC9DF';
const CACHE_AUTO = 'GPROXY_MAGIC_STRING_TRIGGER_CACHING_CREATE_7D9ASD7A98SD7A9S8D79ASC98A7FNKJBVV80SCMSHDSIUCH';
const MAGIC_PREFIX = 'GPROXY_MAGIC_STRING_TRIGGER_CACHING_CREATE_';
const MAX_BREAKPOINTS = 4;

function textParts(message) {
    if (typeof message.content === 'string') return [{ type: 'text', text: message.content }];
    return message.parts ?? message.content ?? [];
}
const marked = part => !!(part.cache_control || part.prompt_cache_breakpoint)
    || typeof part.text === 'string' && part.text.includes(MAGIC_PREFIX);
const isSystem = message => ['system', 'developer'].includes(message.role);
function shortCache(part) {
    if (part.cache_control) return part.cache_control.ttl !== '1h';
    // gproxy maps OpenAI's explicit 12h breakpoint to Claude's 1h TTL.
    if (part.prompt_cache_breakpoint) return part.prompt_cache_breakpoint.ttl !== '12h';
    const text = part.text;
    return typeof text === 'string' && (text.includes(CACHE_5M)
        || text.includes(CACHE_AUTO) && !text.includes(GPROXY_CACHE_1H));
}

function appendMarker(message) {
    const suffix = '\n' + GPROXY_CACHE_1H;
    if (typeof message.content === 'string') return { ...message, content: message.content + suffix };
    const key = Array.isArray(message.parts) ? 'parts' : 'content', parts = message[key];
    // Do not move a breakpoint across an image or another non-text part.
    if (!Array.isArray(parts) || parts.at(-1)?.type !== 'text') return null;
    return { ...message, [key]: [...parts.slice(0, -1), { ...parts.at(-1), text: parts.at(-1).text + suffix }] };
}

export function archiveCacheBreakpoints(snapshot, { mode, header = '', fixedTail = '', taskMessages = [] } = {}) {
    if (mode !== 'archive' || !snapshot?.messages?.length) return snapshot;
    let existing = 0;
    const rows = snapshot.messages.map(message => {
        const parts = textParts(message);
        const points = Number(!!(message.cache_control || message.prompt_cache_breakpoint)) + parts.filter(marked).length;
        existing += points;
        return { message, points, short: shortCache(message) || parts.some(shortCache),
            text: parts.filter(part => part.type === 'text').map(part => part.text).join('\n') };
    });
    let remaining = Math.max(0, MAX_BREAKPOINTS - existing);
    if (!remaining) return snapshot;
    // Older gateways reject 1h after 5m/default. Require safe ordering both
    // before and after a host lifts system messages ahead of the conversation.
    const shortSystem = rows.some(row => isSystem(row.message) && row.short);
    let shortBefore = false;
    for (const row of rows) {
        row.shortBefore = shortBefore || !isSystem(row.message) && shortSystem;
        shortBefore ||= row.short;
    }
    let messages;
    const selected = new Set();
    // Prefer the large fixed source when only one slot remains; callers may
    // already have cache markers in the preset or worldbook header.
    for (const [anchor, role] of [[fixedTail, null], [header, 'system']]) {
        if (!remaining || !anchor) continue;
        const suffix = anchor.trimEnd();
        if (!suffix) continue;
        const index = rows.findIndex(row => {
            if (row.points || row.shortBefore || role && row.message.role !== role || !row.text.trimEnd().endsWith(suffix)) return false;
            // A custom preset may merge or move task text before the anchor.
            // Do not cache that mixed message as a fixed header/source block.
            const before = row.text.trimEnd().slice(0, -suffix.length);
            return !taskMessages.some(task => task.content && before.includes(task.content));
        });
        if (index < 0 || selected.has(index)) continue;
        const message = appendMarker(rows[index].message);
        if (!message) continue;
        messages ??= snapshot.messages.slice();
        messages[index] = message; selected.add(index); remaining--;
    }
    return messages ? { ...snapshot, messages } : snapshot;
}
