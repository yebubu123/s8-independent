(function(root,factory){
    if(typeof module==='object' && module.exports)module.exports=factory(()=>require('./legacy-content.mjs'));
    else root.S8Export=factory();
})(globalThis,function(defaultText){
    'use strict';
    const marker='<StatusPlaceHolderImpl/>';
    function withoutPrivate(extra,key){
        if(!extra || !Object.hasOwn(extra,key))return extra;
        const clean={...extra};delete clean[key];return clean;
    }
    function exportHeader(input,store){
        const raw=input.chat_metadata;
        const meta=raw?.s8_independent_v1;
        if(!meta)return input;
        const output=withoutPrivate(raw,'s8_independent_v1');
        if(Object.hasOwn(meta,'chatVariables')){
            const old=raw.variables??{},data=meta.chatVariables;
            const expected=store.ownedDigest(data);
            const original=store.ownedDigest(old);
            if(meta.legacyChatDigest && original!==meta.legacyChatDigest && original!==expected)
                throw Error('聊天级旧 S8 变量在接续后已被另行修改，已停止导出。');
            if(!meta.legacyChatDigest && original!==store.ownedDigest({}) && original!==expected)
                throw Error('旧版接续没有登记聊天级对照值，当前两个聊天级 S8 档案不同。请导出完整聊天，再使用离线回退工具 --before 指定切换前备份核对。');
            if(original!==expected || (data.schema!==undefined && old.schema===undefined)){
                const merged=store.mergeOwned(old,data);
                if(merged.schema===undefined && data.schema!==undefined)merged.schema=structuredClone(data.schema);
                if(store.ownedDigest(merged)!==expected)throw Error('旧格式聊天级 S8 变量核对不一致，已停止导出。');
                if(data.stat_data?.adult_status_v1 && data.schema!==undefined && store.projectLegacySlot(merged).schema===undefined)
                    throw Error('聊天级另一个系统的 schema 无法与 S8 起点一并导出，请核对原始备份。');
                output.variables=merged;
            }
        }
        return {...input,chat_metadata:output};
    }
    function convertBlock(raw,tools){
        const m=/^<S8UpdateVariable\s*>(\s*)(?:<S8(Analysis|Analyze)\s*>([\s\S]*?)<\/S8\2\s*>(\s*))?<S8JSONPatch\s*>([\s\S]*?)<\/S8JSONPatch\s*>(\s*)<\/S8UpdateVariable\s*>$/i.exec(raw);
        if(!m)throw Error('独立更新块不完整，无法转换。');
        const ops=JSON.parse(m[5]);
        if(!Array.isArray(ops) || (ops.length && !tools.validPatch(ops)))
            throw Error('独立更新块未能核对为 S8 指令。');
        const analysis=m[2]?'<'+m[2]+'>'+m[3]+'</'+m[2]+'>'+m[4]:'';
        return '<UpdateVariable>'+m[1]+analysis+'<JSONPatch>'+m[5]+'</JSONPatch>'+m[6]+'</UpdateVariable>';
    }
    function exportText(raw,{verifiedLegacy,showPanel},tools){
        if(typeof raw!=='string')return raw;
        const priv=tools.privateUpdateRanges(raw);
        if(priv.length>1)throw Error('同一候选含多个独立更新块，请先核对。');
        const visible=priv.reduceRight((text,block)=>text.slice(0,block.start)+
            block.text.replace(/[^\r\n]/g,' ')+text.slice(block.end),raw);
        const old=tools.updateBlockRanges(visible);
        if(old===null && priv.length)throw Error('原有旧格式更新块有歧义，已停止导出。');
        const edits=[];
        if(priv.length){
            if(old?.length){
                if(!verifiedLegacy || old.length!==1 || tools.legacyUpdateBlock(visible)!==old[0].text)
                    throw Error('该候选还包含其他或无法确认归属的旧格式更新，转换后旧 MVU 会同时读取两块。');
                edits.push({...old[0],value:''});
            }
            edits.push({...priv[0],value:convertBlock(priv[0].text,tools)});
        }
        const marks=tools.placeholderRanges(raw,[...priv,...(old??[])].sort((a,b)=>a.start-b.start));
        let hasMarker=marks.some(m=>!m.private);
        for(const m of marks){
            if(!m.private)continue;
            edits.push({...m,value:hasMarker?'':marker});
            hasMarker=true;
        }
        let result=raw;
        for(const edit of edits.sort((a,b)=>b.start-a.start))
            result=result.slice(0,edit.start)+edit.value+result.slice(edit.end);
        if(!hasMarker && (showPanel||priv.length))result+='\n\n'+marker;
        return result;
    }
    function exportRow(input,index,store,legacySlots={},tools){
        if(!index)return {row:exportHeader(input,store),converted:0};
        let m=input,converted=0;
        const slots=Math.max(1,input.swipes?.length||0,input.swipe_info?.length||0,input.variables?.length||0);
        const containers=[input.extra,...(input.swipe_info||[]).map(item=>item?.extra)];
        for(const extra of containers){
            if(!extra || !Object.hasOwn(extra,store.KEY))continue;
            const keys=Object.keys(extra[store.KEY]?.swipes||{});
            if(!keys.length || keys.some(key=>!/^\d+$/.test(key)||String(Number(key))!==key||Number(key)>=slots||!store.has(input,Number(key))))
                throw Error('第 '+(index-1)+' 楼有独立记录无法对应现有候选回复，已停止导出。');
        }
        const texts=new Map();
        for(let i=0;i<slots;i++){
            if(!store.has(input,i))continue;
            const expected=store.readSlot(input,i);
            m=store.rollback(m,i);
            const original=m.variables?.[i]||{};
            let out=original;
            if(expected.stat_data?.adult_status_v1 && out.schema===undefined && expected.schema!==undefined)
                out={...out,schema:structuredClone(expected.schema)};
            if(expected.stat_data?.adult_status_v1 && store.projectLegacySlot(out).schema===undefined)throw Error('第 '+(index-1)+' 楼第 '+(i+1)+' 个候选缺少可往返核对的 S8 schema。请核对切换前备份。');
            if(out!==original){const vars=Array.isArray(m.variables)?m.variables.slice():{...m.variables};vars[i]=out;m={...m,variables:vars};}
            if(store.ownedDigest(expected)!==store.ownedDigest(out))throw Error('第 '+(index-1)+' 楼候选 '+i+' 回读不一致。');
            if(!input.is_user&&!input.is_system){
                tools??=defaultText();
                const source=store.info(input,i).source;
                const verifiedLegacy=!!legacySlots[(index-1)+'.'+i] && legacySlots[(index-1)+'.'+i]===store.ownedDigest(store.preview(input,i));
                const options={verifiedLegacy,showPanel:source.kind==='new' && !!expected.stat_data?.adult_status_v1};
                const convert=value=>{try{return exportText(value,options,tools);}catch(e){throw Error('第 '+(index-1)+' 楼第 '+(i+1)+' 个候选：'+e.message);}};
                texts.set(i,convert);
            }
            converted++;
        }
        if(m.extra?.[store.KEY] && !converted)throw Error('独立区记录无法对应现有候选回复。');
        if(converted){
            const selected=m.swipe_id??0;
            const cleanExtra=(extra,sw)=>{
                const cleaned=withoutPrivate(extra,store.KEY),convert=texts.get(sw);
                return convert && typeof cleaned?.display_text==='string'?{...cleaned,display_text:convert(cleaned.display_text)}:cleaned;
            };
            m={...m,extra:cleanExtra(m.extra,selected)};
            if(m.swipe_info)m.swipe_info=m.swipe_info.map((s,i)=>s?.extra?{...s,extra:cleanExtra(s.extra,i)}:s);
            if(m.swipes)m.swipes=m.swipes.map((text,i)=>texts.has(i)?texts.get(i)(text):text);
            if(texts.has(selected) && typeof m.mes==='string')m.mes=texts.get(selected)(m.mes);
        }
        return {row:m,converted};
    }
    function exportOldChat(rows,store,tools){
        let converted=0;
        const legacySlots=rows[0]?.chat_metadata?.s8_independent_v1?.legacySlots;
        const result=rows.map((m,i)=>{const res=exportRow(m,i,store,legacySlots,tools);converted+=res.converted;return res.row;});
        return {rows:result,converted};
    }
    return {exportRow,exportOldChat};
});

