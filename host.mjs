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
        const prior=c.chatMetadata?.[KEY];
        if(!prior?.ready || !prior.sourceChat || prior.sourceChat===c.chatId || !c.chatMetadata.main_chat || !c.chatId || !c.chat?.length)return;
        const retained=Object.fromEntries(Object.entries(prior.legacySlots||{}).filter(([k])=>Number(k.split('.')[0])<c.chat.length));
        const meta={...prior,sourceChat:c.chatId,legacySlots:retained,
            cutoverFloor:Math.min(prior.cutoverFloor??c.chat.length-1,c.chat.length-1)};
        // A new chat starts its own registry. Per-reply snapshots retained by ST already
        // contain the results the user saw on this branch, up to its actual cut point.
        delete meta.confirmedFacts;
        c.chatMetadata[KEY]=meta;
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
            return saves.enqueue([[i,swipe]]);
        }
    }
    const editPreviews = new WeakMap();
    const personasKey = '_adult_status_personas_v1';
    const map = value => value !== null && typeof value === 'object' && !Array.isArray(value);
    const complete = slot => slot.schema !== undefined && map(slot.stat_data?.adult_status_v1?.records);
    function editTarget(id, swipe, key) {
        const c = context(), row = c.chat?.[id];
        if (key !== identity(c) || !active() || c.chatMetadata[KEY].sourceChat && c.chatMetadata[KEY].sourceChat !== c.chatId)
            throw Error('S8 编辑所属聊天已切换或停用，请重新打开。');
        if (!Number.isSafeInteger(id) || id < 0 || id !== c.chat.length - 1 || !row || row.is_user || row.is_system ||
            !Number.isSafeInteger(swipe) || swipe < 0 || swipe !== (row.swipe_id ?? 0))
            throw Error('仅能编辑当前聊天最后一条 AI 回复的选中候选，请重新打开。');
        if (c.isGenerating === true || c.isSendPress === true || c.streamingProcessor &&
            !c.streamingProcessor.isFinished && !c.streamingProcessor.isStopped) throw Error('请等当前回复生成完毕后再编辑。');
        return c;
    }
    function selectedEntry(c, id) {
        const row = c.chat[id], swipe = row.swipe_id ?? 0, slot = readSlot(id,swipe);
        return {id, swipe, row, text:row.mes, slot};
    }
    function preceding(c, id) {
        const cutover = c.chatMetadata[KEY].cutoverFloor;
        for (let i = id - 1; i >= 0; i--) {
            const entry = selectedEntry(c,i);
            if (complete(entry.slot)) return entry;
            // An incomplete migration origin cannot be skipped to revive older progress.
            if (i === cutover && entry.slot.stat_data?.adult_status_v1) break;
        }
    }
    function personaPlan(c, target, data, previous) {
        const registry = data[personasKey];
        if (registry === undefined) return {};
        const binding = registry?.binding;
        const error = {personaError:'无法核实此人设登记的来源楼层和选中候选，请到原回复核对。'};
        if (registry?.version !== 1 || registry.s8UnverifiedSource || !map(registry.profiles) ||
            Object.values(registry.profiles).some(p => !map(p)) || !binding ||
            binding.chatId !== c.chatId || binding.avatar !== card(c)) return error;
        if (binding.messageId === target.id && binding.swipe === target.swipe && data === target.slot) return {};
        if (!Number.isSafeInteger(binding.messageId) || binding.messageId < 0 || binding.messageId >= target.id ||
            !Number.isSafeInteger(binding.swipe) || binding.swipe < 0) return error;
        const original = c.chat[binding.messageId];
        if (!original || original.is_user || original.is_system || (original.swipe_id ?? 0) !== binding.swipe) return error;
        try {
            const source = previous?.id === binding.messageId ? previous : selectedEntry(c,binding.messageId);
            const latest = previous ?? preceding(c,target.id);
            // Both the declared origin and the selected predecessor must still carry this registry.
            if (!latest || !source.slot[personasKey] || !latest.slot[personasKey] ||
                storage.digest(source.slot[personasKey]) !== storage.digest(registry) ||
                storage.digest(latest.slot[personasKey]) !== storage.digest(registry)) return error;
            return {rebind:true, source, previous:latest};
        } catch { return error; }
    }
    function editPlan(id, swipe, key) {
        const c = editTarget(id,swipe,key), target = selectedEntry(c,id);
        const status = complete(target.slot) ? 'ready' : Object.keys(target.slot).length ? 'partial' : 'empty';
        const previous = status === 'empty' ? preceding(c,id) : undefined;
        const data = previous?.slot ?? target.slot;
        const persona = status === 'partial' ? {} : personaPlan(c,target,data,previous);
        return {key,chat:c.chat,target,status,previous:previous ?? persona.previous,source:persona.source,
            data,rebind:persona.rebind,personaError:persona.personaError};
    }
    function sameEntry(a,b) {
        if (!a || !b) return a === b;
        return a.row === b.row && a.id === b.id && a.swipe === b.swipe && a.text === b.text &&
            storage.digest(a.slot) === storage.digest(b.slot);
    }
    function inspectCurrentEdit(id, swipe, key = identity()) {
        const plan = editPlan(id,swipe,key);
        const view = {status:plan.status, canInherit:plan.status === 'empty' && !!plan.previous};
        if (view.canInherit) view.sourceMessageId = plan.previous.id;
        if (plan.status === 'partial') view.reason = '本楼已有部分 S8 资料，已保留本楼快照。';
        if (plan.status === 'empty' && !plan.previous) view.reason = '缺少当前分支上可继承的前置快照。';
        if (plan.personaError) view.personaError = plan.personaError;
        editPreviews.set(view,plan);
        return view;
    }
    async function prepareEditableSnapshot(id, swipe, key = identity(), inspected) {
        const plan = editPlan(id,swipe,key);
        if (inspected !== undefined) {
            const old = editPreviews.get(inspected);
            if (!old || old.key !== key || old.chat !== plan.chat || old.status !== plan.status ||
                old.rebind !== plan.rebind || old.personaError !== plan.personaError ||
                !sameEntry(old.target,plan.target) || !sameEntry(old.previous,plan.previous) || !sameEntry(old.source,plan.source))
                throw Error('预览后目标回复或前置快照已改变，请重新打开。');
        }
        const result = {messageId:id,swipe,status:'already-stored'};
        if (plan.personaError) result.personaError = plan.personaError;
        if (plan.status === 'partial') return {...result,status:'partial-snapshot'};
        if (plan.status === 'empty' && !plan.previous) return {...result,status:'no-baseline'};
        if (plan.status === 'ready' && !plan.rebind) return result;
        const data = structuredClone(plan.data);
        if (plan.rebind) Object.assign(data[personasKey].binding,{messageId:id,swipe});
        // A preceding registry can wrongly claim a future floor. Copying it there would
        // accidentally validate that claim. Keep its original contents and record where it came from.
        else if (plan.status === 'empty' && plan.personaError &&
            data[personasKey]?.binding?.messageId === id && data[personasKey]?.binding?.swipe === swipe)
            data[personasKey].s8UnverifiedSource ??= {messageId:plan.previous.id,swipe:plan.previous.swipe};
        await replaceSlot(id,data,swipe);
        const c = editTarget(id,swipe,key);
        if (c.chat !== plan.chat || c.chat[id] !== plan.target.row || c.chat[id].mes !== plan.target.text ||
            storage.digest(readSlot(id,swipe)) !== storage.digest(data))
            throw Error('准备快照期间目标回复已改变，请重新打开。');
        for (const entry of [plan.previous,plan.source]) {
            if (entry && !sameEntry(entry,selectedEntry(c,entry.id))) throw Error('准备快照期间来源回复已改变，请重新核对。');
        }
        return {...result,status:plan.status === 'empty' ? 'inherited' : 'persona-rebound'};
    }
    function saveEditedSlot(id,swipe,key,next) {
        editTarget(id,swipe,key);
        // Even a deliberately unchanged edit can follow an unconfirmed disk write.
        // Reuse the current receipt/revision and verify it before reporting success.
        return replaceSlot(id,next,swipe) ?? saves.enqueue([[id,swipe]]);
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
        const fields={};
        for (const name of ['chatVariables','confirmedFacts']) {
            if (Object.hasOwn(update,name)) fields[name]=structuredClone(update[name]);
        }
        const header=Object.keys(fields).length>0;
        if (header) storage.digest({...c.chatMetadata[KEY],...fields});
        m.mes=text;
        if (texts) m.swipes=texts;
        m.extra=replacement.extra;
        if (replacement.swipe_info) m.swipe_info=replacement.swipe_info;
        if (header) Object.assign(c.chatMetadata[KEY],fields);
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
        commitReply, inspectCurrentEdit, prepareEditableSnapshot, saveEditedSlot, hasUnconfirmedSave:saves.pending, retrySave:saves.retry,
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
