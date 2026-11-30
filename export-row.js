(function(root,factory){
    const api=factory();
    if(typeof module==='object' && module.exports)module.exports=api;else root.S8Export=api;
})(globalThis,function(){
    'use strict';
    function withoutPrivate(extra,key){
        if(!extra || !Object.hasOwn(extra,key))return extra;
        const clean={...extra};delete clean[key];return clean;
    }
    function exportRow(input,index,store){
        if(!index){
            const chat_metadata=withoutPrivate(input.chat_metadata,'s8_independent_v1');
            return {row:chat_metadata===input.chat_metadata?input:{...input,chat_metadata},converted:0};
        }
        let m=input,converted=0;
        const slots=Math.max(1,input.swipes?.length||0,input.swipe_info?.length||0,input.variables?.length||0);
        const containers=[input.extra,...(input.swipe_info||[]).map(item=>item?.extra)];
        for(const extra of containers){
            if(!extra || !Object.hasOwn(extra,store.KEY))continue;
            const keys=Object.keys(extra[store.KEY]?.swipes||{});
            if(!keys.length || keys.some(key=>!/^\d+$/.test(key)||String(Number(key))!==key||Number(key)>=slots||!store.has(input,Number(key))))
                throw Error('第 '+(index-1)+' 楼有独立记录无法对应现有候选回复，已停止导出。');
        }
        for(let i=0;i<slots;i++){
            if(!store.has(input,i))continue;
            const expected=store.readSlot(input,i);
            m=store.rollback(m,i);
            const original=m.variables?.[i]||{};
            let out=original;
            if(expected.stat_data?.adult_status_v1 && out.schema===undefined && expected.schema!==undefined)
                out={...out,schema:structuredClone(expected.schema)};
            if(expected.stat_data?.adult_status_v1 && out.schema===undefined)throw Error('第 '+(index-1)+' 楼候选 '+i+' 缺少可导出的 schema');
            if(out!==original){const vars=[...m.variables];vars[i]=out;m={...m,variables:vars};}
            if(store.ownedDigest(expected)!==store.ownedDigest(out))throw Error('第 '+(index-1)+' 楼候选 '+i+' 回读不一致。');
            converted++;
        }
        if(m.extra?.[store.KEY] && !converted)throw Error('独立区记录无法对应现有候选回复。');
        if(converted){
            m={...m,extra:withoutPrivate(m.extra,store.KEY)};
            if(m.swipe_info)m.swipe_info=m.swipe_info.map(s=>s?.extra?.[store.KEY]?{...s,extra:withoutPrivate(s.extra,store.KEY)}:s);
        }
        return {row:m,converted};
    }
    function exportOldChat(rows,store){
        let converted=0;
        const result=rows.map((m,i)=>{const res=exportRow(m,i,store);converted+=res.converted;return res.row;});
        return {rows:result,converted};
    }
    return {exportRow,exportOldChat};
});
