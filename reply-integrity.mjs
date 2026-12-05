import {updateBlockRanges} from './legacy-content.mjs';

// Only fresh extra-model responses use these checks. Historical replays retain
// their original parser. Never repair missing quotes, values or closing brackets.
export function incomplete(reason) {
    return Object.assign(new Error(reason), {s8ReplyFailure: reason});
}

function unwrap(value) {
    const text = value.trim();
    const fence = /^(\x60{3,}|~{3,})[ \t]*(?:json5?|xml|text|txt|markdown|md)?[ \t]*\r?\n([\s\S]*?)\r?\n\1[ \t]*$/i.exec(text);
    return fence ? fence[2].trim() : text;
}

function parse(value, parse5) {
    if (typeof value !== 'string') return value;
    const text = unwrap(value);
    try { return JSON.parse(text); } catch {
        // JSON5 can accept comments and trailing commas, but cannot close an
        // unfinished string, array or object. Never invoke jsonrepair or YAML.
        if (parse5) try { return parse5(text); } catch {}
        throw incomplete('副模型返回的 JSON 不完整或格式错误，可能已截断。');
    }
}

function instructions(value, parse5) {
    if (typeof value === 'string') {
        let text = unwrap(value);
        const strip = (str, re) => re.exec(str)?.[1]?.trim() ?? str;
        text = strip(text, /^<S8UpdateVariable>([\s\S]*)<\/S8UpdateVariable>$/i);
        text = text.replace(/^<S8(Analysis|Analyze)>[\s\S]*?<\/S8\1>\s*/i, '');
        value = parse(strip(text, /^<S8JSON_?Patch>([\s\S]*)<\/S8JSON_?Patch>$/i),parse5);
    }
    checkOperations(value);
    return value;
}

function checkOperations(ops) {
    if (!Array.isArray(ops) || !ops.every(op => op && typeof op.path === 'string' &&
        (op.op === 'remove' || (['replace','add'].includes(op.op) && Object.hasOwn(op,'value'))))) {
        throw incomplete('副模型更新指令缺少路径、操作或必填值。');
    }
    // JSON.stringify silently turns non-finite numbers into null, even deep
    // inside a record. Reject them before serialising the update for replay.
    const stack = [...ops];
    while (stack.length) {
        const item = stack.pop();
        if (typeof item === 'number' && !Number.isFinite(item))
            throw incomplete('副模型更新包含超出范围的数字。');
        if (item && typeof item === 'object') for (const child of Object.values(item)) stack.push(child);
    }
}

function wrap(data,parse5) {
    const ops = instructions(Array.isArray(data) ? data :
        data?.json_patch ?? data?.jsonPatch ?? data?.patch ?? data?.delta, parse5);
    const analysis = data?.analysis ?? data?.analyze;
    return ['<S8UpdateVariable>','<S8Analyze>',typeof analysis === 'string' ? analysis : '',
        '</S8Analyze>','<S8JSONPatch>',JSON.stringify(ops,null,2),'</S8JSONPatch>','</S8UpdateVariable>'].join('\n');
}

export function decodeExtra(result,format,toolName,parse5) {
    const choice = result?.choices?.[0];
    const reason = choice?.finish_reason ?? result?.finish_reason ?? result?.finishReason ?? result?.stopReason;
    if (/^(length|max_tokens|max_output_tokens|max_completion_tokens)$/i.test(String(reason))) {
        throw incomplete('副模型达到输出上限，回复被截断。');
    }
    const msg = choice?.message ?? result;
    const tools = (msg?.tool_calls ?? []).flat().filter(x=>x?.function?.name===toolName);
    if (tools.length > 1) throw incomplete('副模型返回多组 S8 工具指令，无法确定应应用哪一组。');
    if (tools.length) return wrap(parse(tools[0].function.arguments,parse5),parse5);
    const text = typeof msg === 'string' ? msg : msg?.content;
    if (typeof text !== 'string' || !text.trim()) throw incomplete('副模型未返回更新内容。');
    const body = unwrap(text);
    if (format === '格式化输出' || format === '格式化输出(v4兼容)') {
        // Some compatible endpoints return a complete tagged answer instead.
        // A broken JSON envelope must never fall back to an embedded example.
        if (!/^<S8UpdateVariable>/i.test(body)) return wrap(parse(body,parse5),parse5);
    }
    return text;
}

export function checkEnvelope(raw,block) {
    const fail = () => { throw incomplete('副模型更新块不完整或不唯一，可能已截断。'); };
    if (!block) fail();
    // Use the same Markdown-aware ownership rules as replay. Quoted examples
    // are allowed. An unclosed second update invalidates the entire response.
    const ranges = updateBlockRanges(unwrap(raw),true);
    if (ranges?.length !== 1 || ranges[0].text !== block) fail();
    const patches = [...block.matchAll(/<S8JSONPatch>([\s\S]*?)<\/S8JSONPatch>/g)];
    if (patches.length !== 1 || (block.match(/<\/?S8JSONPatch\b/gi) ?? []).length !== 2) fail();
    checkOperations(parse(patches[0][1]));
}
