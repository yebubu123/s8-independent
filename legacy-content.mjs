// Hide legacy S8 updates only in derived views. Replay and rollback read the
// original, unchanged message and swipe text.
const opening = /<UpdateVariable\s*>/i;

export function validPatch(ops) {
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

// Offsets refer to the source message, so a quoted example identical to a real
// block can be preserved when replacing a private update.
export function updateBlockRanges(raw, privateTags = false) {
    const tokens = privateTags==='host'
        ? /(?:^ {0,3}(`{3,}|~{3,})[^\n]*$)|(<\/?(?:UpdateVariable|VariableUpdate|Update)\s*>)/gim
        : privateTags
        ? /(?:^ {0,3}(`{3,}|~{3,})[^\n]*$)|(<\/?S8UpdateVariable\s*>)/gim
        : /(?:^ {0,3}(`{3,}|~{3,})[^\n]*$)|(<\/?UpdateVariable\s*>)/gim;
    let fence = '', start = -1, literal = false, opened='';
    const ranges = [];
    for (const token of raw.matchAll(tokens)) {
        if (token[1]) {
            if (!fence) fence = token[1];
            else if (token[1][0] === fence[0] && token[1].length >= fence.length &&
                token[0].trim() === token[1]) fence = '';
            continue;
        }
        if (fence) continue;
        const prefix = raw.slice(raw.lastIndexOf('\n',token.index-1)+1,token.index);
        let backticks = 0;
        for (const tick of prefix.matchAll(/`+/g)) {
            if (!backticks) backticks=tick[0].length;
            else if (backticks===tick[0].length) backticks=0;
        }
        const example = /^\s*>/.test(prefix) || backticks!==0;
        if (token[2][1] !== '/') {
            // A quoted opening tag can be a stand-alone example. It cannot
            // claim a later, unquoted update in the actual narrative.
            if (start !== -1 && !literal) {
                if (example) continue;
                return null;
            }
            start = token.index;
            literal = example;
            opened=token[2].slice(1,-1).trim().toLowerCase();
        } else {
            if (start === -1) {
                if (example) continue;
                return null;
            }
            if (!literal) {
                if (example) continue;
                if(token[2].slice(2,-1).trim().toLowerCase()!==opened)return null;
                const end = token.index + token[0].length;
                ranges.push({start,end,text:raw.slice(start,end)});
            }
            start = -1;
        }
    }
    return start !== -1 && !literal ? null : ranges;
}

// The original MVU may append its block and marker during an S8 request.
// Require unchanged surrounding text, including documentation and examples.
export function sameHostNarrative(a,b) {
    if(a===b)return true;
    function strip(raw) {
        if(typeof raw!=='string')return null;
        const blocks=updateBlockRanges(raw,'host');
        if(!blocks)return null;
        const marks=placeholderRanges(raw,blocks).filter(r=>!r.private);
        let text=raw;
        for(const r of [...blocks,...marks].sort((a,b)=>b.start-a.start)){
            const lead=/(?:\r?\n){1,2}$/.exec(raw.slice(Math.max(0,r.start-4),r.start))?.[0].length??0;
            text=text.slice(0,r.start-lead)+text.slice(r.end);
        }
        return text;
    }
    const left=strip(a);return left!==null&&left===strip(b);
}

export function privateUpdateRanges(raw) {
    if (typeof raw!=='string' || !/<\/?S8UpdateVariable\s*>/i.test(raw)) return [];
    const ranges = updateBlockRanges(raw,true);
    if (!ranges) throw Error('[S8] 专属更新块不完整或嵌套，请检查当前回复。');
    return ranges;
}

export function placeholderRanges(raw,updates){
    const matches=[];
    const tokens=/^ {0,3}(`{3,}|~{3,})[^\n]*$|(`+)|\n|<(S8)?StatusPlaceHolderImpl\s*\/>/gim;
    let fence='',ticks=0,line=0,update=0;
    for(const t of raw.matchAll(tokens)){
        while(update<updates.length && t.index>=updates[update].end)update++;
        if(t[0]==='\n'){line=t.index+1;ticks=0;continue;}
        if(update<updates.length && t.index>=updates[update].start)continue;
        if(t[1]){
            if(!fence)fence=t[1];
            else if(t[1][0]===fence[0] && t[1].length>=fence.length && t[0].trim()===t[1])fence='';
        }else if(!fence){
            if(t[2]){if(!ticks)ticks=t[2].length;else if(t[2].length===ticks)ticks=0;}
            else if(!ticks && !/^\s*>/.test(raw.slice(line,t.index)))
                matches.push({start:t.index,end:t.index+t[0].length,private:!!t[3]});
        }
    }
    return matches;
}

export function legacyUpdateBlock(raw) {
    const ranges = updateBlockRanges(raw);
    if (!ranges) return null;
    const matches = ranges.filter(block => ownedBody(block.text.replace(/^<UpdateVariable\s*>|<\/UpdateVariable\s*>$/gi,'')));
    if (matches.length !== 1) return null;
    const found = matches[0].text;
    if (raw.indexOf(found)!==raw.lastIndexOf(found)) return null;
    return found;
}

function filteredPrivateHistory(raw,derived) {
    function machineRanges(text) {
        const blocks=updateBlockRanges(text,true);
        if(!blocks)return [];
        const owned=blocks.filter(b=>{
            const m=/^<S8UpdateVariable\s*>\s*(?:<S8(Analysis|Analyze)\s*>(?:(?!<\/?(?:S8)?(?:Analyze|Analysis|JSONPatch|UpdateVariable)\b)[\s\S])*?<\/S8\1\s*>\s*)?<S8JSONPatch\s*>([\s\S]*?)<\/S8JSONPatch\s*>\s*<\/S8UpdateVariable\s*>$/i.exec(b.text);
            if(!m)return false;
            try{
                const ops=JSON.parse(m[2]);
                const ownedPath=p=>typeof p==='string'&&(p==='/adult_status_v1'||p.startsWith('/adult_status_v1/'));
                return Array.isArray(ops)&&ops.every(op=>op&&['replace','add','remove','insert','move'].includes(op.op)&&ownedPath(op.path)&&(!Object.hasOwn(op,'from')||ownedPath(op.from)));
            }catch{return false;}
        });
        return [...owned,...placeholderRanges(text,blocks).filter(m=>m.private)].sort((a,b)=>a.start-b.start);
    }
    const original=machineRanges(raw);
    if(!original.length)return derived;
    const current=derived===raw?original:machineRanges(derived);
    const counts=(ranges,text)=>{
        const byText=new Map();
        for(const r of ranges){const key=text.slice(r.start,r.end);byText.set(key,(byText.get(key)||0)+1);}
        return byText;
    };
    const before=counts(original,raw),after=counts(current,derived);
    let output=derived;
    for(const r of current.slice().reverse()){
        const token=derived.slice(r.start,r.end);
        if(before.get(token)!==after.get(token))continue;
        const lead=/(?:\r?\n){1,2}$/.exec(derived.slice(Math.max(0,r.start-4),r.start))?.[0].length??0;
        output=output.slice(0,r.start-lead)+output.slice(r.end);
    }
    return output;
}

export function createLegacyFilter(context, storage, active, privateHistory=()=>false) {
    const parsed = new WeakMap();
    function verifiedBlock(id, swipe, text) {
        if (typeof text !== 'string' || !opening.test(text) || !Number.isSafeInteger(id) ||
            id < 0 || !Number.isSafeInteger(swipe) || swipe < 0) return null;
        const c = context(), row = c.chat[id], meta = c.chatMetadata?.s8_independent_v1;
        const expected = meta?.legacySlots?.[id+'.'+swipe];
        if (!row || row.is_user || row.is_system || (row.swipe_id ?? 0) !== swipe ||
            !meta?.ready || meta.sourceChat !== c.chatId || !expected || !row.variables?.[swipe]) return null;
        const raw = row.mes;
        if (typeof raw !== 'string' || (row.swipes?.length && row.swipes[swipe] !== raw)) return null;
        let memo = parsed.get(row);
        if (!memo || memo.raw !== raw) {
            memo = {raw, block:legacyUpdateBlock(raw)};
            parsed.set(row,memo);
        }
        const block = memo.block;
        if (!block || !text.includes(block) || text.indexOf(block) !== text.lastIndexOf(block)) return null;
        try {
            // Legacy plugins may mutate a slot in place. An object-identity cache
            // of successful checks would keep stripping a subsequently changed slot.
            if (storage.ownedDigest(storage.preview(row,swipe)) !== expected) return null;
        } catch { return null; }
        return block;
    }
    function clean(id,swipe,text) {
        const block=active() && verifiedBlock(id,swipe,text);
        return block ? text.replace(block,'') : text;
    }
    function replay(id,swipe,text) {
        // Replay is independent of the display preference. The proof must cover
        // the unmodified, selected message, not an arbitrary derived string.
        if (context().chat[id]?.mes!==text) return '';
        const block=verifiedBlock(id,swipe,text);
        if (!block) return '';
        const patch=/<JSONPatch\s*>([\s\S]*?)<\/JSONPatch\s*>/i.exec(block);
        return '<S8UpdateVariable><S8JSONPatch>'+patch[1]+'</S8JSONPatch></S8UpdateVariable>';
    }

    function forGeneration(rows) {
        const c = context(),privateEnabled=privateHistory(),legacyEnabled=active();
        const privateTag=/<S8(?:UpdateVariable\s*>|StatusPlaceHolderImpl\s*\/>)/i;
        const needs=text=>typeof text==='string'&&((legacyEnabled&&opening.test(text))||(privateEnabled&&privateTag.test(text)));
        if (!Array.isArray(rows) || rows === c.chat || !rows.some(r=>needs(r?.mes))) return;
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
            if (!row || row.is_user || row.is_system || !needs(row.mes)) return;
            const ids = new Set(refs(row).map(ref => owner.get(ref)).filter(id => id !== undefined && id !== -1));
            if (ids.size !== 1) return;
            const [id] = ids, swipe = row.swipe_id ?? 0;
            let mes=legacyEnabled?clean(id,swipe,row.mes):row.mes;
            const original=c.chat[id];
            if(privateEnabled&&privateTag.test(mes)&&original&&!original.is_user&&!original.is_system&&
                (original.swipe_id??0)===swipe && (!original.swipes?.length || original.swipes[swipe]===original.mes)) {
                // A matched object reference identifies the source message; the
                // receipt independently verifies this specific candidate.
                let owned=false;
                try{owned=storage.has(original,swipe);}catch{}
                if(owned)mes=filteredPrivateHistory(original.mes,mes);
            }
            if (mes !== row.mes) rows[i] = {...row,mes};
        });
    }
    return {clean,forGeneration,replay,privateUpdateRanges};
}
