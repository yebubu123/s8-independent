// Hide legacy S8 updates only in derived views. Replay and rollback read the
// original, unchanged message and swipe text.
const opening = /<UpdateVariable\s*>/i;

function validPatch(ops) {
    if (!Array.isArray(ops) || !ops.length) return false;
    const paths = [];
    for (const op of ops) {
        if (!op || !['add','replace','remove'].includes(op.op) || typeof op.path !== 'string' ||
            Object.keys(op).some(k => !['op','path','value'].includes(k)) ||
            Object.hasOwn(op,'value') !== (op.op !== 'remove')) return false;
        if (!op.path.startsWith('/') || /~(?![01])/.test(op.path)) return false;
        const parts = op.path.slice(1).split('/').map(s => s.replace(/~1/g,'/').replace(/~0/g,'~'));
        if (parts.length < 3 || parts.length > 4 || parts[0] !== 'adult_status_v1' ||
            !['records','pendingRecords'].includes(parts[1]) ||
            parts.some(s => !s || ['constructor','prototype','__proto__'].includes(s))) return false;
        if (paths.some(prev => prev.slice(0,Math.min(prev.length,parts.length)).every((s,i) => parts[i] === s))) return false;
        paths.push(parts);
    }
    return true;
}

function ownedBody(body) {
    // A wrapper containing other instructions or a second JSONPatch cannot be
    // attributed to S8 in its entirety. Leave it for the card to process.
    const match = /^\s*(?:<(Analyze|Analysis)\s*>((?:(?!<\/?(?:Analyze|Analysis|JSONPatch|UpdateVariable)\b)[\s\S])*)<\/\1\s*>\s*)?<JSONPatch\s*>([\s\S]*?)<\/JSONPatch\s*>\s*$/i.exec(body);
    if (!match) return false;
    try { return validPatch(JSON.parse(match[3])); } catch { return false; }
}

function candidate(raw) {
    const tokens = /(?:^ {0,3}(`{3,}|~{3,})[^\n]*$)|(<\/?UpdateVariable\s*>)/gim;
    let fence = '', start = -1, bodyStart = -1, literal = false, found;
    for (const token of raw.matchAll(tokens)) {
        if (token[1]) {
            if (!fence) fence = token[1];
            else if (token[1][0] === fence[0] && token[1].length >= fence.length &&
                token[0].trim() === token[1]) fence = '';
            continue;
        }
        if (fence) continue;
        if (token[2][1] !== '/') {
            if (start !== -1) return null;
            start = token.index;
            bodyStart = start + token[0].length;
            const prefix = raw.slice(raw.lastIndexOf('\n',start-1)+1,start);
            literal = /^\s*>/.test(prefix) || prefix.includes('`');
        } else {
            if (start === -1) return null;
            if (!literal && ownedBody(raw.slice(bodyStart,token.index))) {
                if (found) return null;
                found = raw.slice(start,token.index + token[0].length);
            }
            start = -1;
        }
    }
    if (start !== -1 || !found || raw.indexOf(found) !== raw.lastIndexOf(found)) return null;
    return found;
}

export function createLegacyFilter(context, storage, active) {
    const parsed = new WeakMap();
    function clean(id, swipe, text) {
        if (typeof text !== 'string' || !opening.test(text) || !Number.isSafeInteger(id) ||
            id < 0 || !Number.isSafeInteger(swipe) || swipe < 0 || !active()) return text;
        const c = context(), row = c.chat[id], meta = c.chatMetadata?.s8_independent_v1;
        const expected = meta?.legacySlots?.[id+'.'+swipe];
        if (!row || row.is_user || row.is_system || (row.swipe_id ?? 0) !== swipe ||
            !meta?.ready || meta.sourceChat !== c.chatId || !expected || !row.variables?.[swipe]) return text;
        const raw = row.mes;
        if (typeof raw !== 'string' || (row.swipes?.length && row.swipes[swipe] !== raw)) return text;
        let memo = parsed.get(row);
        if (!memo || memo.raw !== raw) {
            memo = {raw, block:candidate(raw)};
            parsed.set(row,memo);
        }
        const block = memo.block;
        if (!block || !text.includes(block) || text.indexOf(block) !== text.lastIndexOf(block)) return text;
        try {
            // Legacy plugins may mutate a slot in place. An object-identity cache
            // of successful checks would keep stripping a subsequently changed slot.
            if (storage.ownedDigest(storage.preview(row,swipe)) !== expected) return text;
        } catch { return text; }
        return text.replace(block,'');
    }

    function forGeneration(rows) {
        const c = context();
        if (!Array.isArray(rows) || rows === c.chat || !active() ||
            !rows.some(r => typeof r?.mes === 'string' && opening.test(r.mes))) return;
        // ST shallow-copies messages, filters system rows and may append tool /
        // reasoning text. Its 'index' is not a chat message id. Require the
        // references retained by that copy to identify one unambiguous source.
        const owner = new WeakMap();
        function refs(row) { return [row,row.swipes,row.variables,row.extra]; }
        c.chat.forEach((row,id) => {
            for (const ref of refs(row)) {
                if (!ref || typeof ref !== 'object') continue;
                owner.set(ref, owner.has(ref) && owner.get(ref) !== id ? -1 : id);
            }
        });
        rows.forEach((row,i) => {
            if (!row || row.is_user || row.is_system || typeof row.mes !== 'string' || !opening.test(row.mes)) return;
            const ids = new Set(refs(row).map(ref => owner.get(ref)).filter(id => id !== undefined && id !== -1));
            if (ids.size !== 1) return;
            const [id] = ids, swipe = row.swipe_id ?? 0;
            const mes = clean(id,swipe,row.mes);
            if (mes !== row.mes) rows[i] = {...row,mes};
        });
    }
    return {clean,forGeneration};
}
