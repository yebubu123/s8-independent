import {updateBlockRanges} from './legacy-content.mjs';
// SillyTavern's saveChat may resolve after an HTTP error or a save-lock timeout.
// Coalesce writes from one chat and verify the affected candidates in one disk read.
export function createSaveQueue({context, identity, storage, readSaved, notify}) {
    const queues = new WeakMap();
    const headerKey = 'header';

    function expected(c, targets, header) {
        const checks = new Map();
        for (const [id, swipe, includeText] of targets) {
            const row = c.chat[id];
            const checksum = storage.info(row, swipe)?.checksum;
            if (!checksum) throw Error('当前候选缺少可核对的 S8 快照。');
            const text = includeText ? candidateText(row,swipe) : undefined;
            checks.set(id+'.'+swipe, {id, swipe, row, checksum, text});
        }
        if (header) checks.set(headerKey, {metadata:storage.digest(c.chatMetadata.s8_independent_v1)});
        return checks;
    }
    function candidateText(row,swipe) {
        return (row.swipe_id ?? 0) === swipe ? row.mes : row.swipes?.[swipe];
    }
    function foreignAppend(original, current) {
        if (!current.startsWith(original)) return false;
        const tail=current.slice(original.length);
        if (!/^\s*</.test(tail) || /S8UpdateVariable|adult_status_v1/i.test(tail)) return false;
        const ranges=updateBlockRanges(tail);
        if (!ranges) return false;
        let rest=tail;
        for (const {start,end} of ranges.slice().reverse()) rest=rest.slice(0,start)+rest.slice(end);
        return (ranges.length>0 || /<StatusPlaceHolderImpl\s*\/>/i.test(tail)) &&
            !rest.replace(/<StatusPlaceHolderImpl\s*\/>/gi,'').trim();
    }
    function matches(row, check) {
        if (!row || storage.info(row, check.swipe)?.checksum !== check.checksum) return false;
        if (check.text === undefined) return true;
        const text = candidateText(row, check.swipe);
        return typeof text === 'string' && (text===check.text ||
            (text===candidateText(check.row,check.swipe) && foreignAppend(check.text,text))) &&
            (!Array.isArray(row.swipes) || row.swipes[check.swipe] === text);
    }
    function merge(into, checks) {
        for (const [key, check] of checks) {
            const prior = into.get(key);
            // A later variable-only write must still confirm the submitted reply text.
            into.set(key, prior?.text !== undefined && check.text === undefined && prior.row === check.row ?
                {...check, text:prior.text} : check);
        }
    }
    function here(q) {
        return identity() === q.key && context().chat === q.chat;
    }
    function inMemory(c, key, check) {
        if (key===headerKey) return !!c.chatMetadata.s8_independent_v1 &&
            storage.digest(c.chatMetadata.s8_independent_v1)===check.metadata;
        return c.chat[check.id]===check.row && matches(check.row,check);
    }
    function location(check) {
        return check?.id===undefined ? '聊天级变量' : '第 '+check.id+' 楼第 '+(check.swipe+1)+' 个候选';
    }
    async function pump(q) {
        if (q.running || !q.pending) return;
        const batch=q.pending, checks=new Map();
        q.pending=null; q.running=true;
        try {
            if (!here(q)) throw Error('聊天已切换，请返回原聊天核对已保存的进度。');
            const c=context();
            // An obsolete receipt must never hold a different floor's save hostage.
            // Keep it visible for review without restoring an edited/deleted reply.
            for (const [key, prior] of q.failed) {
                try { if (inMemory(c,key,prior)) checks.set(key,prior); }
                catch { /* A moved or damaged slot keeps its own unresolved receipt. */ }
            }
            merge(checks,batch.checks);
            if (!checks.size) throw Error('待确认的回复已经变动，请查看'+location(q.failed.values().next().value)+'。');
            for (const [key,check] of checks) {
                if (!inMemory(c,key,check)) throw Error(location(check)+'已改变，请核对后再保存。');
            }
            await c.saveChat();
            if (readSaved) {
                const rows=await readSaved(c,[...new Set([...checks].map(([k,v])=>k===headerKey?0:v.id+1))]);
                for (const [k,v] of checks) {
                    if (k===headerKey ? !rows[0]?.chat_metadata?.s8_independent_v1 ||
                        storage.digest(rows[0].chat_metadata.s8_independent_v1)!==v.metadata : !matches(rows[v.id+1],v)) {
                        throw Error(location(v)+'的磁盘记录与本次提交不一致。');
                    }
                }
            }
            const recovered=q.failed.size>0;
            for (const key of checks.keys()) q.failed.delete(key);
            if (recovered && here(q)) {
                if (q.failed.size) notify('本次进度已保存。另有已编辑或移除的旧回复无法核对。',true);
                else notify('当前进度已保存并核对。',false);
            }
            for (const waiter of batch.waiters) {
                const superseded=[...waiter.checks].some(([key, expected])=>{
                    const final=checks.get(key);
                    return key===headerKey ? expected.metadata!==final.metadata : expected.row!==final.row ||
                        expected.checksum!==final.checksum || (expected.text!==undefined && expected.text!==final.text);
                });
                if (superseded) waiter.reject(Error('此项提交已被同一回复上较新的提交取代。'));
                else waiter.resolve();
            }
        } catch (cause) {
            merge(q.failed,checks);
            merge(q.failed,batch.checks);
            const err=Error('保存待确认。'+(cause?.message||String(cause)));
            if (here(q)) notify(err.message+' 可点「重试保存当前进度」。',true);
            for (const waiter of batch.waiters) waiter.reject(err);
        } finally {
            q.running=false;
            if (q.pending) queueMicrotask(()=>pump(q));
            else if (!q.failed.size && queues.get(q.chat)===q) queues.delete(q.chat);
        }
    }
    function enqueue(targets=[],header=false) {
        const c=context(),key=identity(c);
        let q=queues.get(c.chat);
        if (!q || q.key!==key) {
            q={key,chat:c.chat,failed:new Map(),running:false,pending:null};
            queues.set(c.chat,q);
        }
        const checks=expected(c,targets,header);
        if (!q.pending) {
            q.pending={checks:new Map(),waiters:[]};
        }
        merge(q.pending.checks,checks);
        const promise=new Promise((resolve,reject)=>q.pending.waiters.push({checks,resolve,reject}));
        // Legacy variable setters are synchronous. Errors also go to the UI.
        promise.catch(()=>{});
        if (!q.running) queueMicrotask(()=>pump(q));
        return promise;
    }
    function pending() {
        const q=queues.get(context().chat);
        return !!(q && here(q) && q.failed.size);
    }
    function retry() {
        if (!pending()) throw Error('当前聊天没有待重试的保存。');
        return enqueue();
    }
    return {enqueue,pending,retry};
}
