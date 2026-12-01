// Host-side persistence for a single active chat. readSlot() is intentionally usable
// in read-only mode for historical panels. Every write verifies the activation.
import {createSaveQueue} from './persistence.mjs';
export const KEY = 's8_independent_v1';
export const RUNNER_ID = '9e3ac9f7-e9a8-447a-b384-aa62f43b75f5';
export function createHost(context, storage, assets, report = () => {}, onSlotChange = () => {}, readSaved) {
    const suspended = new Set();
    const card = (c = context()) => c.characters?.[c.characterId]?.avatar;
    const identity = (c = context()) => JSON.stringify([card(c), c.chatId]);
    const saves=createSaveQueue({context,identity,storage,readSaved,
        notify:(text,failed)=>report(text,{save:true,failed})});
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
        saves.enqueue([],true);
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
    function refreshSlot(id) {
        try { onSlotChange(id); } catch (e) { report('界面刷新失败：'+e.message); }
    }
    function patchMessage(m, replacement, id) {
        if (m === replacement) return;
        m.extra = replacement.extra;
        if (replacement.swipe_info) m.swipe_info = replacement.swipe_info;
        refreshSlot(id);
    }
    function replaceSlot(id, slot, sw) {
        if (!active()) throw Error('这个聊天尚未接续，S8 写入已停止。');
        const {m, i, swipe} = select(id, sw);
        if (!m || (m.swipe_id ?? 0) !== swipe) throw Error('目标回复已经切换。');
        const next=storage.replaceSlot(m, swipe, slot);
        if (next!==m) {
            patchMessage(m,next,i);
            saves.enqueue([[i,swipe]]);
        }
    }
    function replaceSlots(id, slots) {
        if (!active() || !Array.isArray(slots)) throw Error('无效的候选回复更新');
        const {m,i} = select(id);
        if (!m || slots.length > Math.max(1, m.swipes?.length || 0, m.variables?.length || 0)) throw Error('候选回复已改变');
        let result = m;
        const changed=[];
        slots.forEach((value, sw) => {
            if (value != null && storage.digest(readSlot(id, sw)) !== storage.digest(value)) {
                result = storage.replaceSlot(result, sw, value);
                changed.push([i,sw]);
            }
        });
        if (result !== m) { patchMessage(m, result,i); saves.enqueue(changed); }
    }
    function commitReply(update) {
        if (!active()) throw Error('当前聊天的 S8 已停用。');
        const {messageId,swipe,text,slot}=update, c=context(), m=c.chat[messageId];
        if (!Number.isSafeInteger(messageId) || messageId<0 || !m || (m.swipe_id??0)!==swipe ||
            typeof text!=='string') throw Error('提交前目标回复已改变。');
        // Produce and validate every replacement before changing the live row.
        const texts=m.swipes?.slice();
        if (texts) texts[swipe]=text;
        const candidate={...m,mes:text,...(texts?{swipes:texts}:{})};
        const replacement=storage.replaceSlot(candidate,swipe,slot);
        const header=Object.hasOwn(update,'chatVariables');
        const data=header ? structuredClone(update.chatVariables) : undefined;
        if (header) storage.digest({...c.chatMetadata[KEY],chatVariables:data});
        m.mes=text;
        if (texts) m.swipes=texts;
        m.extra=replacement.extra;
        if (replacement.swipe_info) m.swipe_info=replacement.swipe_info;
        if (header) c.chatMetadata[KEY].chatVariables=data;
        const saved=saves.enqueue([[messageId,swipe,true]],header);
        try { c.updateMessageBlock?.(messageId,m); }
        catch (e) { report('回复已提交，界面刷新失败：'+e.message); }
        refreshSlot(messageId);
        return saved;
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
        if (o.type === 'chat') saves.enqueue([],true); else context().saveSettingsDebounced();
    }
    return {active, identity, assertHere, card, settings, config, select, readSlot, replaceSlot, replaceSlots,
        commitReply, hasUnconfirmedSave:saves.pending, retrySave:saves.retry,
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
