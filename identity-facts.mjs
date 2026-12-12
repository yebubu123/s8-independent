// Read only explicit, non-sensitive identity fields from the card's own worldbook.
// Identity facts are kept only for people whose worldbook entry states this age or older.
const MIN_AGE = 16;
const humanName = value => typeof value === 'string' &&
    value.length >= 2 && value.length <= 40 &&
    /^[\p{L}][\p{L}\p{M}\p{N} .'·’\-]*$/u.test(value);

function explicitAge(value) {
    // Ages often carry a trailing qualifier such as "十七岁，县一中高二". Only an age token that
    // ends at a separator is accepted, and hedged wording is refused rather than guessed.
    if (/左右|上下|大约|大概|将近|未满|不到|出头|多岁|余岁/.test(value)) return null;
    const lead = /^(\d{1,4}(?:\s*(?:周?岁|years? old))?|[零一二两三四五六七八九十]{1,3}(?:周?岁)?)(?=$|[\s，,、。．.；;：:·\-—()（）])/i.exec(value);
    if (!lead) return null;
    value = lead[1].trim();
    const numeric = /^(\d{1,4})(?:\s*(?:周?岁|years? old))?$/i.exec(value);
    if (numeric) return Number(numeric[1]);
    const chinese = /^([零一二两三四五六七八九十]{1,3})(?:周?岁)?$/.exec(value);
    if (!chinese) return null;
    const digits = '零一二三四五六七八九';
    const word = chinese[1].replaceAll('两', '二');
    const parts = word.split('十');
    if (parts.length === 1) return word.length === 1 ? digits.indexOf(word) : null;
    if (parts.length !== 2 || parts.some(part => part.length > 1)) return null;
    const tens = parts[0] ? digits.indexOf(parts[0]) : 1;
    const ones = parts[1] ? digits.indexOf(parts[1]) : 0;
    return tens > 0 && ones >= 0 ? tens * 10 + ones : null;
}

function fields(content) {
    const result = {name: [], age: [], gender: []};
    for (const line of content.split(/\r?\n/)) {
        const match = /^(?:[-*]\s+)?\s*(姓名|年龄|性别|name|age|gender)\s*[:：]\s*(.*?)\s*,?\s*$/i.exec(line.trim().replaceAll('**', ''));
        if (!match) continue;
        const key = ({姓名: 'name', 年龄: 'age', 性别: 'gender'})[match[1]] ?? match[1].toLowerCase();
        const value = match[2];
        if (key === 'age') result.age.push(explicitAge(value));
        else if (key === 'gender') result.gender.push(
            /^(女|女性|female)$/i.test(value) ? '女' : /^(男|男性|male)$/i.test(value) ? '男' : null);
        else result.name.push(value);
    }
    return result;
}

function unique(values) {
    const set = new Set(values);
    return set.size === 1 ? values[0] : null;
}

export function projectAdultIdentities(entries, scene) {
    if (!Array.isArray(entries) || typeof scene !== 'string' || !scene) return [];
    const profiles = new Map(), aliases = new Map();
    for (const entry of entries) {
        if (!entry || entry.disable || entry.enabled === false || typeof entry.content !== 'string') continue;
        const names = Array.isArray(entry.key) ? entry.key.filter(humanName) : [];
        const data = fields(entry.content);
        if (!data.age.length && !data.gender.length) continue;
        const name = data.name.length ? unique(data.name) : entry.comment?.trim();
        // Only dedicated person entries, whose title or key identifies that person.
        if (!humanName(name) || (!names.includes(name) && entry.comment?.trim() !== name)) continue;
        if (!data.name.length && !names.includes(name)) continue;
        const profile = profiles.get(name) ?? {ages: [], genders: [], aliases: new Set()};
        profile.ages.push(...data.age);
        profile.genders.push(...data.gender);
        for (const alias of [name, ...names]) {
            profile.aliases.add(alias);
            const owners = aliases.get(alias) ?? new Set();
            owners.add(name);
            aliases.set(alias, owners);
        }
        profiles.set(name, profile);
    }
    const result = [];
    for (const [name, profile] of profiles) {
        const age = unique(profile.ages), gender = unique(profile.genders);
        if (!Number.isInteger(age) || age < MIN_AGE || !gender) continue;
        const mentioned = [...profile.aliases].filter(alias => aliases.get(alias).size === 1 && scene.includes(alias));
        if (!mentioned.length) continue;
        result.push({name, age, gender, ...(mentioned.includes(name) ? {} : {mentionedAs: mentioned})});
    }
    return result.slice(0, 32);
}

function withoutUpdates(text) {
    return text.replace(/<(S8UpdateVariable|UpdateVariable|think(?:_nya)?)(?:\s[^>]*)?>[\s\S]*?<\/\1\s*>/gi, '')
        .replace(/<(?:S8UpdateVariable|UpdateVariable|think(?:_nya)?)(?:\s[^>]*)?>[\s\S]*$/i, '')
        .replace(/<S8StatusPlaceHolderImpl\s*\/>/gi, '');
}

export function createExtraIdentity(context, cleanLegacy) {
    const primaryBook = ctx => ctx.characters?.[ctx.characterId]?.data?.extensions?.world;
    return async function extraIdentity(options) {
        const ctx = context(), chat = ctx.chat, chatId = ctx.chatId, card = ctx.characters?.[ctx.characterId]?.avatar;
        const book = primaryBook(ctx);
        if (!book || !Array.isArray(chat) || ctx.groupId || typeof ctx.loadWorldInfo !== 'function' ||
            options?.max_chat_history === 0) return '';
        const length = chat.length;
        let end = length - 1;
        while (end >= 0 && chat[end].is_system) end--;
        if (end < 0 || chat[end].is_user || typeof chat[end].mes !== 'string') return '';
        const indices = [end];
        let previous = end - 1;
        while (previous >= 0 && chat[previous].is_system) previous--;
        if (options?.max_chat_history !== 1 && previous >= 0 && chat[previous].is_user) indices.unshift(previous);
        const rows = indices.map(i => ({i, row: chat[i], swipe: chat[i].swipe_id ?? 0, text: chat[i].mes}));
        const scene = rows.map(({i, row, swipe, text}) => withoutUpdates(
            String(row.is_user ? text ?? '' : cleanLegacy(i, swipe, text)))).join('\n');
        let data;
        try {
            data = await ctx.loadWorldInfo(book);
        } catch {
            // Missing worldbook metadata must not break the existing update request.
            data = null;
        }
        const current = context();
        if (current.chat !== chat || current.chatId !== chatId || current.groupId ||
            current.characters?.[current.characterId]?.avatar !== card || primaryBook(current) !== book ||
            chat.length !== length || rows.some(({i, row, swipe, text}) =>
                chat[i] !== row || (row.swipe_id ?? 0) !== swipe || row.mes !== text)) {
            throw Error('准备 S8 人物身份资料时聊天或候选回复已改变。');
        }
        const facts = projectAdultIdentities(Object.values(data?.entries ?? {}), scene);
        if (!facts.length) return '';
        return '\n<related_identity_facts>\n来自当前角色卡绑定世界书的明确人物身份资料，仅用于身份识别。出场、事件及其他状态仍以本轮实际依据为准。\n' +
            JSON.stringify(facts) + '\n</related_identity_facts>\n';
    };
}
