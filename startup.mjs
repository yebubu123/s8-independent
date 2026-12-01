import {KEY, RUNNER_ID} from './host.mjs';

const owns = (value, key) => value != null && Object.hasOwn(value, key);
const namespace = 'adult_status_v1';

// Include unselected candidates and metadata-only records. An ordinary card MVU
// with its own schema and variables can still start S8 for the first time.
export function hasLegacyFields(slot) {
    if (!slot || typeof slot !== 'object') return false;
    const internal = slot.stat_data?.$internal;
    const book = slot.initialized_lorebooks;
    return [slot.stat_data, slot.display_data, slot.delta_data, internal?.display_data,
        internal?.delta_data, slot.schema?.properties].some(data => owns(data, namespace))
        || Object.keys(slot).some(k => k.startsWith('_adult_status_'))
        || owns(book, 'S8-Independent-v1') || (Array.isArray(book) && book.includes('S8-Independent-v1'));
}

export function hasSavedS8(messages, metadata) {
    if (owns(metadata, KEY) || hasLegacyFields(metadata?.variables)) return true;
    return messages.some(m => owns(m?.extra, 's8_mvu_v1')
        || m?.swipe_info?.some(s => owns(s?.extra, 's8_mvu_v1'))
        || Object.values(m?.variables ?? {}).some(hasLegacyFields));
}

export const isOldWriter = script => script.id !== RUNNER_ID &&
    script.content?.includes('__MVU_STAGE3_BASELINE_V1__') && script.content.includes('adult_status_v1');

export function sameReply(saved, current) {
    if(!saved || !current || saved.mes!==current.mes || saved.is_user!==current.is_user ||
        (saved.swipe_id??0)!==(current.swipe_id??0))return false;
    // ST may add [mes] in memory to a saved greeting with no swipe fields.
    const a=saved.swipes?.length?saved.swipes:[saved.mes];
    const b=current.swipes?.length?current.swipes:[current.mes];
    return a.length===b.length && a.every((s,k)=>s===b[k]);
}

// The helper owns this checkbox and persists its Vue model. Locate it by its
// character-list container rather than a translated label or a global switch.
export function characterScriptControl(root = document) {
    const lists = root.querySelectorAll('#tavern_helper [data-container-type="character"]');
    if (lists.length !== 1) return null;
    const list = lists[0];
    const input = list.parentElement?.previousElementSibling?.querySelector('input[type="checkbox"][id$="-script-enable-toggle"]');
    return input && !input.disabled ? {list, input} : null;
}
