/* S8's message variables. All public writes return a new message. */
(function exposeStorage(root, build) {
    'use strict';
    const api = build();
    if (typeof module === 'object' && module.exports) module.exports = api;
    else root.S8Storage = api;
})(globalThis, function buildStorage() {
    'use strict';
    const KEY = 's8_mvu_v1';
    const NS = 'adult_status_v1';
    const BOOK = 'S8-Independent-v1';
    const SCHEMA_MARKER = '没有用别管这个';
    const META = Object.freeze(['archive', 'archive_edits', 'archive_status', 'manual',
        'manual_pending', 'manual_reparse', 'personas', 'recovery', 'settlement']
        .map(part => `_adult_status_${part}_v1`));
    const DATA = ['stat_data', 'display_data', 'delta_data'];
    const own = (obj, key) => Object.prototype.hasOwnProperty.call(obj, key);
    const object = value => value !== null && typeof value === 'object' && !Array.isArray(value);
    function check(ok, why) { if (!ok) throw Error(`[S8Storage] ${why}`); }
    function index(i) { check(Number.isSafeInteger(i) && i >= 0 && i < 4294967295, 'Invalid swipe index'); }

    function canonical(v, seen = new Set()) {
        if (v === null || typeof v === 'string' || typeof v === 'boolean' || Number.isFinite(v)) return JSON.stringify(v);
        check(v && typeof v === 'object' && !seen.has(v) && Object.prototype.toString.call(v) === (Array.isArray(v) ? '[object Array]' : '[object Object]'), 'Expected acyclic JSON data');
        seen.add(v);
        let result;
        if (Array.isArray(v)) result = '[' + Array.from(v, item => canonical(item, seen)).join(',') + ']';
        else result = '{' + Object.keys(v).sort().map(k => JSON.stringify(k) + ':' + canonical(v[k], seen)).join(',') + '}';
        seen.delete(v);
        return result;
    }
    const copy = v => JSON.parse(canonical(v));

    // Synchronous SHA-256 permits verification inside the legacy runtime's synchronous getters.
    const round = [0x428a2f98,0x71374491,0xb5c0fbcf,0xe9b5dba5,0x3956c25b,0x59f111f1,0x923f82a4,0xab1c5ed5,
        0xd807aa98,0x12835b01,0x243185be,0x550c7dc3,0x72be5d74,0x80deb1fe,0x9bdc06a7,0xc19bf174,
        0xe49b69c1,0xefbe4786,0x0fc19dc6,0x240ca1cc,0x2de92c6f,0x4a7484aa,0x5cb0a9dc,0x76f988da,
        0x983e5152,0xa831c66d,0xb00327c8,0xbf597fc7,0xc6e00bf3,0xd5a79147,0x06ca6351,0x14292967,
        0x27b70a85,0x2e1b2138,0x4d2c6dfc,0x53380d13,0x650a7354,0x766a0abb,0x81c2c92e,0x92722c85,
        0xa2bfe8a1,0xa81a664b,0xc24b8b70,0xc76c51a3,0xd192e819,0xd6990624,0xf40e3585,0x106aa070,
        0x19a4c116,0x1e376c08,0x2748774c,0x34b0bcb5,0x391c0cb3,0x4ed8aa4a,0x5b9cca4f,0x682e6ff3,
        0x748f82ee,0x78a5636f,0x84c87814,0x8cc70208,0x90befffa,0xa4506ceb,0xbef9a3f7,0xc67178f2];
    const rotate = (x, n) => x >>> n | x << (32 - n);
    function digest(value) {
        const input = new TextEncoder().encode(canonical(value));
        const bytes = new Uint8Array(Math.ceil((input.length + 9) / 64) * 64);
        bytes.set(input); bytes[input.length] = 128;
        const view = new DataView(bytes.buffer);
        view.setUint32(bytes.length - 8, Math.floor(input.length / 0x20000000));
        view.setUint32(bytes.length - 4, input.length * 8);
        const state = [0x6a09e667,0xbb67ae85,0x3c6ef372,0xa54ff53a,0x510e527f,0x9b05688c,0x1f83d9ab,0x5be0cd19];
        const w = new Uint32Array(64);
        for (let start = 0; start < bytes.length; start += 64) {
            for (let t = 0; t < 16; t++) w[t] = view.getUint32(start + t * 4);
            for (let t = 16; t < 64; t++) {
                const x = w[t - 15], y = w[t - 2];
                w[t] = (rotate(x,7) ^ rotate(x,18) ^ x >>> 3) + w[t-16] + (rotate(y,17) ^ rotate(y,19) ^ y >>> 10) + w[t-7];
            }
            let [a,b,c,d,e,f,g,h] = state;
            for (let t = 0; t < 64; t++) {
                const step = h + (rotate(e,6) ^ rotate(e,11) ^ rotate(e,25)) + ((e & f) ^ (~e & g)) + round[t] + w[t];
                const next = (rotate(a,2) ^ rotate(a,13) ^ rotate(a,22)) + ((a & b) ^ (a & c) ^ (b & c));
                h=g; g=f; f=e; e=(d+step)|0; d=c; c=b; b=a; a=(step+next)|0;
            }
            [a,b,c,d,e,f,g,h].forEach((word,t) => { state[t] = (state[t] + word) >>> 0; });
        }
        return state.map(word => word.toString(16).padStart(8, '0')).join('');
    }

    function legacySlot(msg, i) {
        index(i); check(object(msg), 'Invalid message');
        const vars = msg.variables;
        if (vars == null) return {};
        check(Array.isArray(vars) || object(vars), 'Invalid message.variables');
        const slot = own(vars, i) ? vars[i] : null;
        check(slot == null || object(slot), 'Invalid legacy swipe slot');
        return slot || {};
    }
    function sliceSchema(schema) {
        if (schema === SCHEMA_MARKER) return schema;
        if (!object(schema)) return undefined;
        const fields = schema.properties;
        if (!object(fields) || !own(fields, NS)) return undefined;
        const out = {properties: {[NS]: copy(fields[NS])}};
        if (schema.type === 'object') out.type = 'object';
        if (typeof schema.extensible === 'boolean') out.extensible = schema.extensible;
        if (Array.isArray(schema.required) && schema.required.includes(NS)) out.required = [NS];
        return out;
    }
    function project(slot, privateSlot = false) {
        check(object(slot), 'Expected a variable slot');
        const out = {};
        for (const key of Object.keys(slot)) if (key.startsWith('_adult_status_')) {
            check(META.includes(key), 'Unknown S8 metadata version');
            check(object(slot[key]) && (!own(slot[key],'version') || slot[key].version === 1), 'Invalid S8 metadata');
            out[key] = copy(slot[key]);
        }
        for (const name of DATA) {
            if (!own(slot, name)) continue;
            check(object(slot[name]), `Invalid ${name}`);
            const fields = slot[name];
            if (own(fields, NS)) {
                if (name === 'stat_data') {
                    check(object(fields[NS]), 'Invalid S8 namespace');
                    for (const group of ['records','pendingRecords'])
                        if (own(fields[NS], group)) check(object(fields[NS][group]), `Invalid S8 ${group}`);
                }
                out[name] = {[NS]: copy(fields[NS])};
            } else if (privateSlot) out[name] = {};
            if (name === 'stat_data' && object(fields.$internal)) {
                for (const detail of ['display_data','delta_data']) {
                    if (!object(fields.$internal[detail]) || !own(fields.$internal[detail],NS)) continue;
                    out.stat_data ??= {};
                    out.stat_data.$internal ??= {};
                    out.stat_data.$internal[detail] = {[NS]:copy(fields.$internal[detail][NS])};
                }
            }
        }
        const schema = sliceSchema(slot.schema);
        if (object(schema) || (privateSlot && schema !== undefined)) out.schema = schema;
        const book = slot.initialized_lorebooks;
        const registered = (object(book) && own(book, BOOK)) || (Array.isArray(book) && book.includes(BOOK));
        if (registered) out.initialized_lorebooks = {[BOOK]: object(book) ? copy(book[BOOK]) : []};
        if (!privateSlot && Object.keys(out).length === 0) return out;
        if (schema === SCHEMA_MARKER) out.schema = schema;
        if (own(slot, 'snapshot')) { check(typeof slot.snapshot === 'boolean', 'Invalid MVU snapshot flag'); out.snapshot = slot.snapshot; }
        if (out.stat_data && own(out.stat_data, NS)) out.initialized_lorebooks ??= {[BOOK]: []};
        else if (privateSlot && own(slot, 'initialized_lorebooks')) out.initialized_lorebooks ??= {};
        if (privateSlot && object(slot.schema) && !out.schema) {
            out.schema = {type:'object',properties:{}};
            if (typeof slot.schema.extensible === 'boolean') out.schema.extensible = slot.schema.extensible;
        }
        return out;
    }
    function preview(msg, i) { return project(legacySlot(msg, i)); }
    function container(extra) {
        if (extra == null) return null;
        check(object(extra), 'Invalid message extra');
        if (!own(extra, KEY)) return null;
        const box = extra[KEY];
        check(object(box) && box.version === 1 && object(box.swipes), 'Invalid S8 store');
        return box;
    }
    function validate(entry, i) {
        check(object(entry) && object(entry.source) && object(entry.slot) && entry.source.swipe === i &&
            Number.isSafeInteger(entry.revision) && entry.revision >= 1 && typeof entry.hostDigest === 'string', 'Invalid S8 record');
        const {checksum, ...body} = entry;
        check(checksum === digest(body), 'S8 content checksum mismatch');
        return entry;
    }
    function find(msg, i) {
        index(i); check(object(msg), 'Invalid message');
        const mirror = container(msg.swipe_info?.[i]?.extra);
        // ST moves swipe_info with its text when deleting a swipe. Ordinal-bound S8 receipts
        // cannot be automatically reassigned after such a move.
        const box = container(msg.extra);
        if (mirror && mirror.owner === i && own(mirror.swipes, i)) {
            const entry = validate(mirror.swipes[i], i);
            if (box?.owner === i && own(box.swipes,i) && box.swipes[i] !== entry) {
                const active = validate(box.swipes[i],i);
                if (active.revision === entry.revision) check(active.checksum === entry.checksum, 'Conflicting S8 swipe copies');
                if (active.revision > entry.revision) return active;
            }
            return entry;
        }
        if (mirror && mirror.owner !== i && own(mirror.swipes, mirror.owner) &&
            mirror.identity && mirror.identity === identity(msg,i)) {
            const error=Error('[S8Storage] Swipe was reindexed; original binding required');
            error.code='S8_SWIPE_REINDEXED';
            throw error;
        }
        if (!box || !own(box.swipes,i)) return null;
        const record = validate(box.swipes[i],i);
        if (box.owner !== i && record.source.identity && identity(msg,i) !== record.source.identity)
            throw Error('[S8Storage] No matching swipe for this S8 record');
        return record;
    }
    function generationTime(value) {
        // ST supplies Date objects in memory, including from another iframe, and ISO strings after reload.
        if (Object.prototype.toString.call(value) !== '[object Date]') return value;
        check(Number.isFinite(Date.prototype.getTime.call(value)), 'Invalid swipe generation time');
        return Date.prototype.toISOString.call(value);
    }
    function identity(msg, i) {
        const info = msg.swipe_info?.[i];
        if (info?.gen_started && info?.gen_finished) return digest([generationTime(info.gen_started),generationTime(info.gen_finished)]);
        return typeof msg.swipes?.[i] === 'string' ? digest(msg.swipes[i]) : null;
    }
    function persist(msg, i, record) {
        const box = container(msg.extra);
        const selected = msg.swipe_id ?? 0;
        const swipes = {...box?.swipes, [i]:record};
        const extra = {...msg.extra, [KEY]:{version:1, owner:selected, identity:identity(msg,selected), swipes}};
        const next = {...msg, extra};
        if (msg.swipe_info?.[i] != null || typeof msg.swipes?.[i] === 'string') {
            check(msg.swipe_info == null || Array.isArray(msg.swipe_info), 'Invalid swipe info collection');
            const old = msg.swipe_info?.[i] ?? (i === selected ? {send_date:msg.send_date, gen_started:msg.gen_started, gen_finished:msg.gen_finished, extra:msg.extra} : {});
            check(object(old), 'Invalid swipe info');
            next.swipe_info = msg.swipe_info?.slice() ?? [];
            next.swipe_info[i] = {...old, extra:{...old.extra, [KEY]:{version:1, owner:i, identity:identity(msg,i), swipes:{[i]:record}}}};
        }
        return next;
    }
    function sourceFor(msg, i, scope) {
        const old = preview(msg,i);
        const source = {kind:Object.keys(old).length ? 'legacy' : 'new', swipe:i, identity:identity(msg,i), digest:digest(old)};
        if (scope !== undefined) { check(object(scope), 'Invalid migration scope'); source.scope = copy(scope); }
        return source;
    }
    function recordFor(slot, source, hostDigest, revision) {
        const body = {slot,source,hostDigest,revision};
        return {...body,checksum:digest(body)};
    }
    function has(msg, i) { return !!find(msg, i); }
    function readSlot(msg, i) { const entry=find(msg,i); return entry ? copy(entry.slot) : preview(msg,i); }
    function read(msg, i, options = {}) {
        const entry = find(msg,i); return entry ? copy(entry.slot) : options.legacy ? preview(msg,i) : undefined;
    }
    function replaceSlot(msg, i, slot, scope) {
        const data = project(slot,true);
        const entry = find(msg,i);
        if (entry && canonical(data) === canonical(entry.slot)) return msg;
        const source = entry?.source ?? sourceFor(msg,i,scope);
        return persist(msg,i,recordFor(data,source,entry?.hostDigest ?? ownedDigest(legacySlot(msg,i)),(entry?.revision ?? 0)+1));
    }
    function initialize(msg, i, slot, scope) {
        if (has(msg,i)) return msg;
        const old = preview(msg,i);
        return replaceSlot(msg,i,Object.keys(old).length ? old : (slot ?? {}),scope);
    }
    function migrate(msg, i, scope) {
        if (has(msg,i)) return msg;
        const old = preview(msg,i);
        check(Object.keys(old).length, 'No legacy S8 fields on this swipe');
        return replaceSlot(msg,i,old,scope);
    }
    function mergeSchema(host, state) {
        if (!object(host)) {
            if (host === undefined && object(state)) return copy(state);
            return host; // Legacy schema placeholder and host-wide settings belong to the host.
        }
        if (!object(host.properties) && !state?.properties?.[NS]) return host;
        const out = {...host, properties:{...host.properties}};
        if (object(state?.properties) && own(state.properties,NS)) out.properties[NS] = copy(state.properties[NS]);
        else delete out.properties[NS];
        if (Array.isArray(host.required) || state?.required?.includes(NS)) {
            const required = (host.required || []).filter(k => k !== NS);
            if (state?.required?.includes(NS)) required.splice(host.required?.indexOf(NS) >= 0 ? host.required.indexOf(NS) : required.length,0,NS);
            out.required = required;
        }
        return out;
    }
    function mergeOwned(host, state) {
        const out = {...host};
        for (const key of META) { if (own(state,key)) out[key]=copy(state[key]); else delete out[key]; }
        for (const name of DATA) {
            if (!own(host[name] ?? {},NS) && !own(state[name] ?? {},NS)) continue;
            const fields = {...host[name]};
            if (own(state[name] ?? {},NS)) fields[NS]=copy(state[name][NS]); else delete fields[NS];
            out[name]=fields;
        }
        for (const detail of ['display_data','delta_data']) {
            const old = host.stat_data?.$internal?.[detail];
            const next = state.stat_data?.$internal?.[detail];
            if (!own(old ?? {},NS) && !own(next ?? {},NS)) continue;
            const field = {...old};
            if (own(next ?? {},NS)) field[NS]=copy(next[NS]); else delete field[NS];
            out.stat_data = {...out.stat_data,$internal:{...out.stat_data?.$internal,[detail]:field}};
        }
        const schema = mergeSchema(host.schema,state.schema);
        if (schema !== undefined) out.schema = schema;
        return out;
    }
    function ownedDigest(host) {
        const owned = project(host);
        delete owned.snapshot; delete owned.initialized_lorebooks;
        if (object(owned.schema)) { delete owned.schema.type; delete owned.schema.extensible; }
        else delete owned.schema;
        return digest(owned);
    }
    function rollback(msg, i) {
        const entry = find(msg,i); check(entry, 'No private record to export');
        const host = legacySlot(msg,i);
        const merged = mergeOwned(host,entry.slot);
        const mergedDigest = ownedDigest(merged);
        if (ownedDigest(host) === mergedDigest) return msg;
        check(ownedDigest(host) === entry.hostDigest, 'Legacy S8 changed after migration');
        const vars = Array.isArray(msg.variables) ? msg.variables.slice() : msg.variables ? {...msg.variables} : [];
        vars[i] = merged;
        return persist({...msg,variables:vars},i,recordFor(entry.slot,entry.source,mergedDigest,entry.revision + 1));
    }
    const info = (msg,i) => { const entry=find(msg,i); return entry ? copy({source:entry.source,revision:entry.revision,checksum:entry.checksum}) : null; };
    return Object.freeze({KEY, NS, BOOK, META, preview, projectLegacySlot:slot=>project(slot), mergeOwned, read, readSlot, replaceSlot, initialize, migrate,
        write:replaceSlot, rollback, has, info, digest, ownedDigest});
});
