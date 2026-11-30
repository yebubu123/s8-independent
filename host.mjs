// Host-side persistence for a single active chat. readSlot() is intentionally usable
// in read-only mode for historical panels. Every write verifies the activation.
export const KEY = 's8_independent_v1';
export const RUNNER_ID = '9e3ac9f7-e9a8-447a-b384-aa62f43b75f5';
export function createHost(context, storage, assets, report = () => {}, onSlotChange = () => {}) {
    const suspended = new Set();
    let scheduled = null;
    const card = (c = context()) => c.characters?.[c.characterId]?.avatar;
    const identity = (c = context()) => JSON.stringify([card(c), c.chatId]);
    const assertHere = token => {
        if (identity() !== token) throw Error('聊天已切换，请重新打开接续预览。');
    };
    function settings(c = context()) {
        return c.extensionSettings[KEY] ??= { cards: {} };
    }
    function config(c = context()) { return settings(c).cards[card(c)]; }
    function bindBranch(c) {
        const meta=c.chatMetadata?.[KEY];
        if(!meta?.ready || !meta.sourceChat || meta.sourceChat===c.chatId || !c.chatMetadata.main_chat || !c.chatId || !c.chat?.length)return;
        const retained=Object.fromEntries(Object.entries(meta.legacySlots||{}).filter(([k])=>Number(k.split('.')[0])<c.chat.length));
        meta.legacySlots=retained;
        meta.sourceChat=c.chatId;
        meta.cutoverFloor=Math.min(meta.cutoverFloor??c.chat.length-1,c.chat.length-1);
        if(Object.hasOwn(meta,'chatVariables')){
            meta.chatVariables={};
            for(let i=c.chat.length-1;i>=0;i--){
                const slot=readSlot(i);
                if(slot.stat_data && slot.schema!==undefined){meta.chatVariables=structuredClone(slot);break;}
            }
        }
        saveSoon();
    }
    function active() {
        const c = context();
        bindBranch(c);
        return !!(!suspended.has(identity(c)) && !c.groupId && c.chatId && config(c)?.enabled && c.chatMetadata?.[KEY]?.ready);
    }
    function select(id, swipe, c = context()) {
        const parsed = id == null || id === 'latest' ? -1 : Number(id);
        if (!Number.isInteger(parsed)) throw Error('无效的楼层编号');
        const i = parsed < 0 ? c.chat.length + parsed : parsed;
        const m = c.chat[i];
        return {i, m, swipe: swipe ?? m?.swipe_id ?? 0};
    }
    function saveSoon() {
        const token = identity();
        if (scheduled?.token === token) return;
        const job = {token};
        scheduled = job;
        queueMicrotask(() => {
            if (scheduled === job) scheduled = null;
            if (identity() !== token) return;
            Promise.resolve(context().saveChat()).catch(e => report('保存待核对：' + e.message));
        });
    }
    function readSlot(id, sw) {
        const c=context(),{m, i, swipe} = select(id, sw, c);
        bindBranch(c);
        if(!m)return {};
        if(storage.has(m,swipe))return storage.readSlot(m,swipe);
        const marker=c.chatMetadata?.[KEY];
        if(marker?.legacySlots){
            const expected=marker.legacySlots[i+'.'+swipe];
            if(!expected)return {};
            const view=storage.preview(m,swipe);
            return storage.ownedDigest(view)===expected ? view : {};
        }
        return storage.readSlot(m, swipe);
    }
    function patchMessage(m, replacement, id) {
        if (m === replacement) return;
        m.extra = replacement.extra;
        if (replacement.swipe_info) m.swipe_info = replacement.swipe_info;
        onSlotChange(id);
    }
    function replaceSlot(id, slot, sw) {
        if (!active()) throw Error('这个聊天尚未接续，S8 写入已停止。');
        const {m, i, swipe} = select(id, sw);
        if (!m || (m.swipe_id ?? 0) !== swipe) throw Error('目标回复已经切换。');
        patchMessage(m, storage.replaceSlot(m, swipe, slot),i);
        saveSoon();
    }
    function replaceSlots(id, slots) {
        if (!active() || !Array.isArray(slots)) throw Error('无效的候选回复更新');
        const {m,i} = select(id);
        if (!m || slots.length > Math.max(1, m.swipes?.length || 0, m.variables?.length || 0)) throw Error('候选回复已改变');
        let result = m;
        slots.forEach((value, i) => {
            if (value != null && storage.digest(readSlot(id, i)) !== storage.digest(value))
                result = storage.replaceSlot(result, i, value);
        });
        if (result !== m) { patchMessage(m, result,i); saveSoon(); }
    }
    function scope(option = {}, writing = false) {
        const c = context(), type = option.type || 'message';
        if (type === 'message') return null;
        if (type === 'chat') return [c.chatMetadata[KEY] ?? {}, 'chatVariables'];
        if (!['character','script','preset','global'].includes(type)) throw Error('未知的 S8 变量范围 ' + type);
        const conf = config(c);
        if (!conf && writing) throw Error('当前角色卡未启用 S8。');
        return [conf || {}, type + 'Variables'];
    }
    function getVariables(o = {}) {
        const target = scope(o);
        return target ? structuredClone(target[0][target[1]] || {}) : readSlot(o.message_id, o.swipe_id);
    }
    function replaceVariables(data, o = {}) {
        if (!active()) throw Error('当前聊天未启用 S8。');
        const target = scope(o, true);
        if (!target) return replaceSlot(o.message_id, data, o.swipe_id);
        // On boot MVU can write the empty value it just read. Absence and {}
        // represent the same empty chat-variable scope; keep the saved form.
        if (o.type==='chat' && data && typeof data==='object' && !Array.isArray(data) && !Object.keys(data).length) {
            const previous=target[0][target[1]];
            if (previous===undefined || (previous && typeof previous==='object' && !Array.isArray(previous) && !Object.keys(previous).length)) return;
        }
        target[0][target[1]] = structuredClone(data);
        if (o.type === 'chat') saveSoon(); else context().saveSettingsDebounced();
    }
    return {active, identity, assertHere, card, settings, config, select, readSlot, replaceSlot, replaceSlots,
        getVariables, replaceVariables, getContext: context, getMvuData: getVariables,
        worldEntries() {
            return Object.values(assets.worldbook.entries).map(e => {
                const entry = structuredClone(e);
                if (config()?.summary === false && /摘要/.test(entry.comment)) entry.disable = true;
                return entry;
            });
        },
        patchMessage, suspend(value,key=identity()) {if(value)suspended.add(key);else suspended.delete(key);}
    };
}
