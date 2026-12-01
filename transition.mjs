import {KEY, RUNNER_ID} from './host.mjs';
import {hasLegacyFields, hasSavedS8, isOldWriter, sameReply} from './startup.mjs';
import * as legacyText from './legacy-content.mjs';

const clone = structuredClone;
export const flatten = tree => tree.flatMap(x => x.type === 'folder' ? x.scripts : [x]);
const enabledScripts = tree => flatten(tree.filter(x=>x.enabled)).filter(x=>x.enabled);
function legacyIndex(chat,store) {
    const slots={};
    chat.forEach((m,id)=>{
        for(const k of Object.keys(m.variables||{})){
            if(!/^\d+$/.test(k))continue;
            const sw=Number(k),slice=store.preview(m,sw);
            if(Object.keys(slice).length)slots[id+'.'+sw]=store.ownedDigest(slice);
        }
    });
    return slots;
}
const walk = (tree, apply) => tree.map(x => x.type === 'folder' ? {...x, scripts:x.scripts.map(apply)} : apply(x));
const bytesHash = async value => Array.from(new Uint8Array(await crypto.subtle.digest('SHA-256',new TextEncoder().encode(value))), b=>b.toString(16).padStart(2,'0')).join('');
function privateFilters(assets) {
    const result=assets.filters.map(x=>({id:x.id,script_name:x.scriptName,enabled:true,
        find_regex:x.findRegex,replace_string:'',trim_strings:[],source:{user_input:false,ai_output:true,slash_command:false,world_info:false,reasoning:false},
        destination:{prompt:!!x.promptOnly,display:!!x.markdownOnly},run_on_edit:true,min_depth:null,max_depth:null}));
    result.push({...result[0],id:'5d803916-bde7-438b-9b08-96744ac2845b',script_name:'S8 · 隐藏面板占位符',destination:{prompt:false,display:true}});
    return result;
}
export function describe(c, store) {
    const message=c.chat.at(-1);
    let source='empty', floor=-1, swipe=0, slot={}, issue='';
    const variables=c.chatMetadata?.variables;
    const chatSlot=hasLegacyFields(variables)?store.projectLegacySlot(variables):{};
    for (let i=c.chat.length-1;i>=0;i--) {
        const m=c.chat[i], selected=m.swipe_id??0, data=store.readSlot(m,selected);
        if(!Object.keys(data).length)continue;
        source='message';floor=i;swipe=selected;slot=data;
        break;
    }
    if(source==='empty' && hasSavedS8(c.chat)){
        issue='当前选中的回复没有 S8 档案，但其他候选留有资料。请切回有档案的候选后重新预览。';
    }else if(source==='empty' && Object.keys(chatSlot).length){
        source='chat';floor=c.chat.length-1;swipe=message?.swipe_id??0;slot=chatSlot;
        if(!message)issue='当前没有可绑定的末楼，请先打开需要接续的聊天。';
    }
    if(source!=='empty' && !issue){
        const missing=[];
        if(!slot.stat_data?.adult_status_v1)missing.push('stat_data.adult_status_v1');
        if(slot.schema===undefined)missing.push('schema');
        if(missing.length){
            const label=source==='chat'?'聊天级档案':'第 '+floor+' 楼第 '+(swipe+1)+' 个候选';
            issue=label+' 缺少 '+missing.join('、')+'。请先备份，从已确认对应的原始快照恢复缺项后重新预览；若要从较早的完整快照继续，可在那一楼开分支。';
        }
    }
    const records=slot.stat_data?.adult_status_v1?.records||{};
    return {source,issue,floor,swipe,records:Object.keys(records).length,
        pending:Object.keys(slot.stat_data?.adult_status_v1?.pendingRecords||{}).length,
        ledgers:Object.values(records).filter(x=>x?.medicationLedger!=null).length,
        sidecars:Object.keys(slot).filter(k=>k.startsWith('_adult_status_')),
        digest:store.digest(slot), chatDigest:store.digest(chatSlot), last:message,lastText:message?.mes,
        lastSwipe:message?.swipe_id??0,count:c.chat.length,latestOwned:source==='message'?floor:-1};
}
export function exportOldChat(rows, store) {
    return globalThis.S8Export.exportOldChat(rows, store, legacyText);
}
export function transitionService({host,store,assets,helper,common,access,readSaved,refreshBooks}) {
    let busy=false;
    const checkIdle=()=>{
        const c=host.getContext();
        if(c.groupId || !host.card() || !c.chatId) throw Error('请先进入单角色聊天。');
        if(c.streamingProcessor && !c.streamingProcessor.isFinished && !c.streamingProcessor.isStopped ||
            window.Mvu?.isDuringExtraAnalysis?.() || document.querySelector('#mes_stop')?.offsetParent)
            throw Error('请等本轮生成和额外解析结束后再切换。');
    };
    function verifyStart(p, token) {
        host.assertHere(token); checkIdle();
        const now=describe(host.getContext(),store);
        if(now.issue)throw Error(now.issue);
        if (p.last!==now.last || p.lastText!==now.lastText || p.count!==now.count || p.lastSwipe!==now.lastSwipe || p.floor!==now.floor || p.swipe!==now.swipe || p.digest!==now.digest || p.source!==now.source || p.chatDigest!==now.chatDigest)
            throw Error('预览后的消息或快照已改变，请重新预览。');
    }
    async function configure(verify, journal, freshOnly) {
        const h=helper(),c=host.getContext(),avatar=host.card(c);
        const trees=h.getScriptTrees({type:'character'}),items=flatten(trees);
        const olds=enabledScripts(trees).filter(isOldWriter);
        if(freshOnly && (olds.length || (!host.config(c)?.installed && items.some(isOldWriter))))
            throw Error('本卡带有旧 S8。请先下载聊天备份，再预览接续。');
        if(olds.length>1) throw Error('这张卡启用了多个旧 S8，请先选定当前写入版本。');
        for(const type of ['global','preset']) {
            if(enabledScripts(h.getScriptTrees({type})).some(isOldWriter)) throw Error('全局或预设中有旧 S8 写入器，需先在该范围停用它。');
        }
        const old=olds[0];
        if(old && ![assets.manifest.base.runtime.sha256,assets.compat.runtimeHash].includes(await bytesHash(old.content)))
            throw Error('检测到其他版本的 S8。请保留原件并先核对脚本差异。');
        const installed=items.find(x=>x.id===RUNNER_ID);
        if(installed && !installed.content?.includes('S8_INDEPENDENT_LOADER_V1')) throw Error('安装标识已被其他脚本占用。');
        const cfg=host.config(c);
        if(freshOnly && cfg?.installed) {
            if(!cfg.enabled || !installed?.enabled) throw Error('本卡的 S8 运行器已暂停或缺失。请先核对本卡设置。');
            return;
        }
        const names=h.getCharWorldbookNames('current'), replacements=new Map();
        let nativeOverride=null;
        const oldEntries=new Map(assets.manifest.entries.map(e=>[e.title,e]));
        for(const name of new Set([names.primary,...names.additional].filter(Boolean))) {
            const book=await access('/api/worldinfo/get',{name});
            verify();
            if(old && name===names.primary){
                const entries=Object.values(book.entries||{}).filter(e=>e.comment?.trim().toLowerCase()==='[config_override]');
                if(entries.length===1){
                    const e=entries[0];
                    nativeOverride={uid:e.uid,name:'[config_override]',enabled:false,content:e.content};
                }
            }
            const remove=[];
            for(const [id,entry] of Object.entries(book.entries||{})){
                const known=oldEntries.get(entry.comment);
                if(!known)continue;
                if(freshOnly) throw Object.assign(Error('本卡世界书含旧 S8 条目。请下载聊天备份，再预览接续：'+entry.comment),{code:'S8_OLD_BOOK'});
                const contentHash=await bytesHash(entry.content||'');
                if(![known.oldHash,...(assets.compat?.entryHashes?.[entry.comment]||[])].includes(contentHash)){
                    if(!old && !cfg?.installed) continue;
                    throw Error('旧规则已有本地改写，请先核对并导出：'+entry.comment);
                }
                remove.push(id);
            }
            if(!remove.length)continue;
            const fork=name+' · S8独立 '+crypto.randomUUID().slice(0,8);
            const next=clone(book); for(const id of remove)delete next.entries[id];
            // Register the new name before writing the lossless raw clone.
            if(!await h.createWorldbook(fork,[]))throw Error('无法建立角色专用世界书副本。');
            await access('/api/worldinfo/edit',{name:fork,data:next});
            if(store.digest(await access('/api/worldinfo/get',{name:fork}))!==store.digest(next)) throw Error('世界书副本回读不一致。');
            replacements.set(name,fork);
        }
        verify();
        if(replacements.size){
            await refreshBooks();
            const after={primary:replacements.get(names.primary)||names.primary,additional:names.additional.map(n=>replacements.get(n)||n)};
            journal.push(async()=>{if(host.card()!==avatar)throw Error('切回原卡后恢复世界书绑定。');await h.rebindCharWorldbooks('current',names);});
            verify();await h.rebindCharWorldbooks('current',after);
        }
        verify();
        const before=h.getTavernRegexes({type:'character',name:avatar});
        const known=[...assets.manifest.regex,...assets.compat.regex];
        const disabled=before.filter(x=>old && x.enabled && known.some(k=>k.id===x.id && k.title===x.script_name && k.oldMatch===x.find_regex));
        const privateRules=privateFilters(assets), privateIds=new Set(privateRules.map(x=>x.id));
        {
            const ids=new Set(disabled.map(x=>x.id));
            const prior=before.filter(x=>privateIds.has(x.id));
            journal.push(async()=>h.updateTavernRegexesWith(xs=>xs.filter(x=>!privateIds.has(x.id)).concat(prior).map(x=>ids.has(x.id)?{...x,enabled:true}:x),{type:'character',name:avatar}));
            await h.updateTavernRegexesWith(xs=>xs.filter(x=>!privateIds.has(x.id)).map(x=>ids.has(x.id)?{...x,enabled:false}:x).concat(privateRules),{type:'character',name:avatar});
        }
        verify();
        const rc=host.settings(c).cards[avatar]??={};
        if(!rc.installed) {
            rc.original={books:names,oldScripts:olds.map(x=>x.id),disabledRegex:disabled.map(x=>x.id),privateRegex:[...privateIds],copies:Object.fromEntries(replacements)};
            rc.summary=assets.worldbook.entries[Object.keys(assets.worldbook.entries).find(k=>assets.worldbook.entries[k].comment.includes('摘要'))]?.disable!==true;
            if(nativeOverride)rc.nativeWorldOverride=nativeOverride;
        }
        common.migrateSettings(c,old);
        const runner={type:'script',id:RUNNER_ID,name:'S8 独立 MVU',enabled:true,info:'S8 独立实例',button:clone(common.buttons),data:clone(old?.data||installed?.data||{}),content:common.loader(),export_with:{button:false,data:false}};
        journal.push(async()=>{
            if(host.card()!==avatar)throw Error('角色已切换，请返回原卡恢复脚本。');
            h.updateScriptTreesWith(xs=>walk(xs.filter(x=>x.id!==RUNNER_ID),x=>olds.some(o=>o.id===x.id)?{...x,enabled:true}:x).concat(installed?[installed]:[]),{type:'character'});
        });
        h.updateScriptTreesWith(xs=>walk(xs.filter(x=>x.id!==RUNNER_ID),x=>olds.some(o=>o.id===x.id)?{...x,enabled:false}:x).concat(runner),{type:'character'});
        rc.enabled=true; rc.installed=true;
    }
    async function activate(p,{freshOnly=false,acceptChatSource=false}={}) {
        if(busy)throw Error('接续正在进行。');busy=true;
        const c=host.getContext(),token=host.identity(c),avatar=host.card(c),journal=[];
        const prevCfg=clone(host.config(c)||null),prevMeta=clone(c.chatMetadata[KEY]||null);
        let attemptedSave=false,started=false;
        try{
            const verify=()=>{
                verifyStart(p,token);
                if(freshOnly && hasSavedS8(c.chat,c.chatMetadata)) throw Error('发现已有 S8 数据，请下载聊天备份并预览接续。');
            };
            verify();
            if(p.source==='chat' && !acceptChatSource)
                throw Error('请核对聊天级档案并明确确认以当前末楼及选中候选作为新接续起点。');
            host.suspend(true);started=true;
            // Verify the selected slot on disk first. No need to regenerate model output.
            const inspect=freshOnly||p.source==='chat'?(row,i)=>{
                if((i===0 && freshOnly && hasSavedS8([],row.chat_metadata)) || (i>0 && hasSavedS8([row])))
                    throw Error('已保存的聊天中有 S8 数据。请重新打开聊天后预览接续。');
                if(i>0 && !sameReply(row,c.chat[i-1]))
                    throw Error('已保存的回复与当前页面不一致，请重新打开此聊天再启动。');
            }:undefined;
            const rows=await readSaved(c,[0,p.floor+1],inspect);verify();
            const legacyChat=rows[0]?.chat_metadata?.variables??{};
            const chatSlot=hasLegacyFields(legacyChat)?store.projectLegacySlot(legacyChat):{};
            if(rows.length!==c.chat.length+1 || store.digest(chatSlot)!==p.chatDigest ||
                (p.source==='message' && (!sameReply(rows[p.floor+1],c.chat[p.floor]) || store.digest(store.readSlot(rows[p.floor+1],p.swipe))!==p.digest)))
                throw Error('磁盘档案与预览不同。请先保存聊天并重新预览。');
            await configure(verify,journal,freshOnly);
            verify();
            const current=host.select(p.floor>=0?p.floor:-1,undefined,c);
            if(current.m){
                const m=current.m, i=current.i, sw=current.swipe;
                const ns={stat_data:{adult_status_v1:{records:{},pendingRecords:{}}},schema:{type:'object',properties:{adult_status_v1:{type:'object'}}},initialized_lorebooks:{'S8-Independent-v1':[]}};
                const scope={chatId:c.chatId,messageId:i};
                let updated;
                if(p.source==='message')updated=store.migrate(m,sw,scope);
                else if(p.source==='chat')updated=store.initialize(m,sw,chatSlot,{...scope,origin:'chatVariables'});
                else updated=store.initialize(m,sw,ns,scope);
                const oldExtra=m.extra,oldInfo=m.swipe_info;
                journal.push(async()=>{m.extra=oldExtra;m.swipe_info=oldInfo;});
                host.patchMessage(m,updated);
            }
            c.chatMetadata[KEY]={...prevMeta,ready:false,phase:'verifying',version:1,sourceChat:c.chatId,cutoverFloor:current.i,
                legacySlots:prevMeta?.legacySlots??legacyIndex(c.chat,store),
                legacyChatDigest:prevMeta?.legacyChatDigest??store.ownedDigest(chatSlot)};
            if(!Object.hasOwn(c.chatMetadata[KEY],'chatVariables') && Object.keys(chatSlot).length)c.chatMetadata[KEY].chatVariables=chatSlot;
            c.saveSettingsDebounced();attemptedSave=true;await c.saveChat();
            host.assertHere(token);
            const disk=await readSaved(c,[0,current.i+1]);
            const diskMeta=disk[0]?.chat_metadata?.[KEY];
            if(diskMeta?.phase!=='verifying' || store.digest(diskMeta.chatVariables??{})!==store.digest(c.chatMetadata[KEY].chatVariables??{}) || current.m &&
                (!store.has(disk[current.i+1],current.swipe) || store.digest(store.readSlot(disk[current.i+1],current.swipe))!==store.digest(store.readSlot(current.m,current.swipe))))
                throw Error('接续保存回读未通过。');
            host.assertHere(token);
            Object.assign(c.chatMetadata[KEY],{ready:true,phase:'active'});
            await c.saveChat();host.assertHere(token);
            if(!(await readSaved(c,[0]))[0]?.chat_metadata?.[KEY]?.ready) throw Error('启用标记尚未写入。');
            host.assertHere(token);
            host.suspend(false,token);return true;
        }catch(e){
            if(!started)throw e;
            if(attemptedSave){host.suspend(true,token);throw Error('接续结果待确认，请重新打开本聊天并核对快照。'+e.message);}
            for(const undo of journal.reverse()){try{await undo();}catch(error){console.error('S8 恢复配置失败',error);}}
            if(prevCfg)host.settings(c).cards[avatar]=prevCfg;else delete host.settings(c).cards[avatar];
            if(prevMeta)c.chatMetadata[KEY]=prevMeta;else delete c.chatMetadata[KEY];
            c.saveSettingsDebounced();host.suspend(false,token);throw e;
        }finally{busy=false;}
    }
    return {activate,describe:()=>describe(host.getContext(),store)};
}
