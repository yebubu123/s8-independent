// TavernHelper's generate/generateRaw read ST's chat directly. For an S8
// request that contains legacy data, give them a scoped history override.
// Their API expects chronological prompts; setOpenAIMessages returns reversed.
export function createExtraHistory(context, cleanLegacy, loadFormatters) {
    return async function extraHistory(options) {
        if (options.overrides?.chat_history?.prompts !== undefined) return undefined;
        const ctx = context(), chat = ctx.chat, length = chat.length, chatId = ctx.chatId;
        const limit = Number.isInteger(options.max_chat_history) ? options.max_chat_history : chat.length;
        const selected = [];
        let changed = false;
        for (let i = chat.length - 1; i >= 0 && selected.length < limit; i--) {
            const row = chat[i];
            if (row.is_system) continue;
            const original = row.mes, swipe = row.swipe_id ?? 0;
            const text = row.is_user ? original : cleanLegacy(i, swipe, original);
            selected.push({row, i, swipe, original, text});
            if (text !== original) changed = true;
        }
        if (!changed) return undefined;

        const [regex, completion] = await loadFormatters();
        if (chat !== context().chat || context().chatId !== chatId || chat.length !== length || selected.some(({row,i,swipe,original}) =>
            row !== chat[i] || swipe !== (row.swipe_id ?? 0) || row.mes !== original)) {
            throw Error('准备 S8 副模型历史时聊天或候选回复已改变。');
        }
        // Match TavernHelper's normal processing: prompt regex with actual
        // non-system depth first, then ST roles, names, media and tool metadata.
        // ST leaves a hole at each ignored message's position. Tool and empty
        // messages keep their slots. Apply the limit before removing holes.
        const textByRow = new Map(selected.map(({row,text}) => [row,text]));
        const source = chat.filter(row=>!row.is_system);
        const rows = source.map((row,index) => ({
            ...row, index, mes: regex.getRegexedString(textByRow.has(row) ? textByRow.get(row) : row.mes,
                row.is_user ? regex.regex_placement.USER_INPUT : regex.regex_placement.AI_OUTPUT,
                {isPrompt:true, depth:source.length-index-1}),
        }));
        const window = completion.setOpenAIMessages(rows).slice(0,limit);
        if (!window.some((entry,index)=>entry && selected[index].text !== selected[index].original)) return undefined;
        // The helper spreads custom prompts, which would turn holes into explicit
        // undefined messages and break its later world-book scan.
        return window.filter(Boolean).reverse();
    };
}
