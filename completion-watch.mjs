// TavernHelper returns only the generated text/tool calls. Observe the provider's
// stop reason on a copy of this specific response before the helper drops it.
const watches = new WeakMap();
const key = '__s8_local_completion_watch';
const route = '/api/backends/chat-completions/generate';
const limits = new Set(['length', 'max_tokens', 'max_output_tokens', 'max_completion_tokens',
    'max_new_tokens', 'token_limit', 'model_context_window_exceeded', 'context_length_exceeded']);

function first(list) {
    if (!Array.isArray(list)) return;
    return list.find(item => item?.index === 0) ?? (list[0]?.index == null ? list[0] : undefined);
}

function limited(data) {
    const choice = first(data?.choices), candidate = first(data?.candidates);
    return [choice?.finish_reason, choice?.finishReason, candidate?.finishReason, candidate?.finish_reason,
        data?.finish_reason, data?.finishReason, data?.stop_reason, data?.delta?.stop_reason,
        data?.incomplete_details?.reason, data?.response?.incomplete_details?.reason]
        .some(r => typeof r === 'string' && limits.has(r.trim().toLowerCase()));
}

function inspectJSON(text) {
    try { return limited(JSON.parse(text)); } catch { return false; }
}

// Return true on a length limit, false on [DONE], undefined while waiting.
function eventParser() {
    let partial = '', fields = [];
    function flush() {
        const data = fields.join('\n').trim();
        fields = [];
        if (data === '[DONE]') return false;
        if (data && inspectJSON(data)) return true;
    }
    return (text, end) => {
        partial += text;
        // Hold a trailing CR for the next chunk so split CRLF is one newline.
        const hold = !end && partial.endsWith('\r');
        const lines = (hold ? partial.slice(0, -1) : partial).split(/\r\n|\n|\r/);
        partial = end ? '' : lines.pop() + (hold ? '\r' : '');
        for (const line of lines) {
            if (!line) {
                const result = flush();
                if (result !== undefined) return result;
            } else if (line.startsWith('data:')) {
                fields.push(line.slice(5).replace(/^ /, ''));
            }
        }
        if (end) return flush() ?? false;
    };
}

async function inspect(response, signal) {
    if (signal.aborted || !response?.body) return false;
    const reader = response.clone().body.getReader();
    const decoder = new TextDecoder();
    const cancel = () => { reader.cancel().catch(() => {}); };
    signal.addEventListener('abort', cancel, {once:true});
    let buffer = '', events = null, json = false;
    try {
        while (!signal.aborted) {
            const {done, value} = await reader.read();
            buffer += decoder.decode(value, {stream:!done});
            // Some proxies send SSE with a JSON content type or the reverse.
            if (!events && !json && /\S/.test(buffer)) {
                json = /^\s*[\[{]/.test(buffer);
                if (!json) events = eventParser();
            }
            if (events) {
                const result = events(buffer, done);
                buffer = '';
                if (result !== undefined) return result;
            }
            if (done) return json && inspectJSON(buffer);
        }
        return false;
    } finally {
        signal.removeEventListener('abort', cancel);
        // Cancelling a tee can wait for its other reader. Never wait on the host.
        cancel();
        reader.releaseLock();
    }
}

function match(win, input, init, pending) {
    // The helper serializes CHAT_COMPLETION_SETTINGS_READY as init.body.
    // Never consume an unrelated Request stream or guess from URL/order alone.
    if (!pending.size || !init) return;
    const text = Object.getOwnPropertyDescriptor(init, 'body')?.value;
    if (typeof text !== 'string' || !text.includes(key)) return;
    let payload;
    try {
        const url = new URL(input?.url ?? input, win.location.href);
        if (url.origin !== win.location.origin || url.pathname !== route ||
            String(init.method ?? input?.method).toUpperCase() !== 'POST') return;
        payload = JSON.parse(text);
    } catch { return; }
    const id = payload?.[key], owner = pending.get(id);
    if (!owner) return;
    // Remove only the generated property. Re-serializing the entire request
    // could alter number literals, escaping, or formatting supplied by the host.
    const field = '"' + key + '"\\s*:\\s*"' + id + '"';
    const body = text.replace(new RegExp('(?:,\\s*' + field + '|' + field + '(?:\\s*,)?)'), '');
    if (body === text || Object.hasOwn(JSON.parse(body), key)) throw Error('S8 无法移除本地请求标记，已停止发送。');
    return {owner, body};
}

function hook(win) {
    let current = watches.get(win);
    if (current) return current;
    const pending = new Map(), previous = win.fetch;
    function wrapped(input, init) {
        const found = match(win, input, init, pending);
        if (!found) return Reflect.apply(previous, this, arguments);
        const response = Reflect.apply(previous, this, [input, {...init, body:found.body}]);
        // Attach before the caller can consume the body. The host still gets
        // its original response, cancellation behavior, and transport errors.
        const {owner} = found;
        owner.tasks.push(Promise.resolve(response)
            .then(value => inspect(value, owner.signal)).catch(() => false)
            .then(result => { if (result) owner.limited = true; }));
        return response;
    }
    win.fetch = wrapped;
    current = {pending, installed:() => win.fetch === wrapped, release(id) {
        pending.delete(id);
        if (pending.size) return;
        if (win.fetch === wrapped) win.fetch = previous;
        watches.delete(win);
    }};
    watches.set(win, current);
    return current;
}

function nonce(win) {
    const bytes = new Uint8Array(16);
    (win.crypto ?? globalThis.crypto).getRandomValues(bytes);
    return Array.from(bytes, n => n.toString(16).padStart(2, '0')).join('');
}

export function createCompletionWatch(win) {
    return {begin() {
        const controller = new AbortController();
        const owner = {tasks:[], signal:controller.signal, limited:false}, payloads = new Map();
        let id, active;
        return {
            tag(payload) {
                if (owner.signal.aborted || !payload || typeof payload !== 'object') return;
                if (Object.hasOwn(payload, key)) {
                    if (payloads.has(payload) && Object.getOwnPropertyDescriptor(payload,key).get === payloads.get(payload)) return;
                    throw Error('S8 请求标记冲突，已停止发送。');
                }
                id ??= nonce(win);
                active ??= hook(win);
                active.pending.set(id, owner);
                // If another extension replaces fetch before serialization, do
                // not put a local marker on the wire. Syntax checks still apply.
                const get = () => !owner.signal.aborted && active.installed() ? id : undefined;
                Object.defineProperty(payload, key, {configurable:true, enumerable:true, get});
                payloads.set(payload,get);
            },
            async truncated() {
                if (!owner.tasks.length || owner.signal.aborted) return false;
                // Called after the helper returns, so normal slow generation has
                // no deadline here. Bound only the wait for the observer to drain.
                let timer, resolveStop;
                const stopped = new Promise(resolve => { resolveStop = () => resolve(false); });
                owner.signal.addEventListener('abort', resolveStop, {once:true});
                try {
                    timer = setTimeout(resolveStop, 1500);
                    await Promise.race([stopped, Promise.all(owner.tasks)]);
                    return owner.limited;
                } finally {
                    clearTimeout(timer);
                    owner.signal.removeEventListener('abort', resolveStop);
                }
            },
            close() {
                if (owner.signal.aborted) return;
                controller.abort();
                try {
                    for (const [payload,get] of payloads) {
                        // A subsequently frozen payload still omits the inactive getter.
                        if (Object.getOwnPropertyDescriptor(payload,key)?.get === get) Reflect.deleteProperty(payload, key);
                    }
                } finally {
                    payloads.clear();
                    active?.release(id);
                }
            }
        };
    }};
}
