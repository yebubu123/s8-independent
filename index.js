import './storage.js';
import {createCompletionWatch} from './completion-watch.mjs';
import * as replyIntegrity from './reply-integrity.mjs';
import {createHost, KEY, RUNNER_ID} from './host.mjs';
import {installConfirmedFacts} from './confirmed-facts.mjs?v=restart16';
import {transitionService, exportOldChat, flatten} from './transition.mjs';
import {readSelected} from './readback.mjs';
import {characterScriptControl, hasSavedS8, isOldWriter} from './startup.mjs';
import {createLegacyFilter,sameHostNarrative} from './legacy-content.mjs';
import {createPresentation} from './presentation.mjs';
import {createExtraHistory} from './extra-history.mjs';
import {createExtraIdentity} from './identity-facts.mjs?v=identity16';

const base=new URL('.',import.meta.url), store=globalThis.S8Storage;
const ctx=()=>SillyTavern.getContext();
const resource=async name=>{
    const response=await fetch(new URL(name,base));
    if(!response.ok)throw Error('缺少安装文件 '+name);
    return response.json();
};
const [assets, buttons]=await Promise.all([resource('assets.json?v=restart16'),resource('buttons.json')]);
let status='',preview=null,busy=false,paused=false;
let legacyBookChat=null;
function report(text,saveState){
    status=text;
    const label=document.querySelector('#s8-standalone-status');if(label)label.textContent=text;
    if(saveState?.save){
        const retry=document.querySelector('#s8-standalone [data-op=resave]');
        if(retry)retry.hidden=!saveState.failed;
        if(saveState.failed)globalThis.toastr?.warning(text,'S8');
    }
}
const host=createHost(ctx,store,assets,report,schedulePanels,readSaved);
host.completionWatch=createCompletionWatch(window);
host.replyIntegrity=replyIntegrity;
installConfirmedFacts(host,store);
const legacy=createLegacyFilter(ctx,store,()=>host.active() && host.config()?.hideLegacyUpdates!==false,()=>{
    const c=ctx(),meta=c.chatMetadata?.[KEY],cfg=host.config();
    return !c.groupId && !!cfg?.installed && meta?.ready && meta.sourceChat===c.chatId;
});
host.cleanLegacy=legacy.clean;
host.replayLegacy=legacy.replay;
host.privateUpdateRanges=legacy.privateUpdateRanges;
host.sameHostNarrative=sameHostNarrative;
host.extraHistory=createExtraHistory(ctx,host.cleanLegacy,()=>Promise.all([import('/scripts/extensions/regex/engine.js'),import('/scripts/openai.js')]));
host.extraIdentity=createExtraIdentity(ctx,host.cleanLegacy);
globalThis.s8IndependentFilterLegacyHistory=rows=>{legacy.forGeneration(rows);};
const helper=()=>{
    const api=globalThis.TavernHelper;
    if(!api?.getScriptTrees)throw Error('请先启用酒馆助手和当前角色卡的脚本权限。');
    return api;
};
async function access(route,payload){
    const response=await fetch(route,{method:'POST',headers:ctx().getRequestHeaders(),body:JSON.stringify(payload)});
    if(!response.ok)throw Error('酒馆保存接口 '+response.status+' '+route);
    return response.json();
}
async function readSaved(c,indices,inspect){
    return readSelected(await fetch('/api/chats/get',{method:'POST',headers:c.getRequestHeaders(),
        body:JSON.stringify({ch_name:c.characters[c.characterId].name,avatar_url:host.card(c),file_name:c.chatId})}),indices,inspect);
}
const common={
    buttons,
    loader:()=>`// S8_INDEPENDENT_LOADER_V1
const bridge = parent.S8Independent;
if (!bridge) throw Error('请启用 S8 独立 MVU 扩展并刷新');
await bridge.waitForActivation(window);
await import(bridge.runtimeUrl);`,
    migrateSettings(c,old){
        if(c.extensionSettings.s8_independent_mvu_settings)return;
        const oldSettings=old ? structuredClone(c.extensionSettings.mvu_settings||{}) : {};
        oldSettings.更新方式??='额外模型解析';
        c.extensionSettings.s8_independent_mvu_settings=oldSettings;
    }
};
const service=transitionService({host,store,assets,helper,common,access,readSaved,
    refreshBooks:async()=>{const wi=await import('/scripts/world-info.js');await wi.updateWorldInfoList();}});
host.runtimeUrl=new URL('runtime.js?v=restart16',base).href;
const frames=new Map();
host.waitForActivation=async win=>{
    while(!host.active()){
        if(!win.frameElement?.isConnected)throw Error('S8 运行页已关闭');
        await new Promise(resolve=>win.setTimeout(resolve,180));
    }
    const key=host.identity();
    frames.set(win,key);
    let checks=0;
    const checkReady=()=>{
        if(frames.get(win)!==key||!win.frameElement?.isConnected)return;
        if(runnerReady()){refresh();return;}
        if(++checks<60)win.setTimeout(checkReady,500);
    };
    win.setTimeout(checkReady,0);
    win.addEventListener('pagehide',()=>{frames.delete(win);refresh();},{once:true});
};
function remountChangedFrames(){
    for(const [win,key] of frames){
        const el=win.frameElement;
        if(!el?.isConnected){frames.delete(win);continue;}
        if(key===host.identity())continue;
        frames.delete(win);
        if(el.hasAttribute('srcdoc'))el.srcdoc=el.srcdoc;else win.location.reload();
    }
}
function reconcileRunner(){
    const cfg=host.config();
    if(!cfg?.installed || !globalThis.TavernHelper?.getScriptTrees)return;
    const h=helper(),r=h.getScriptTrees({type:'character'}).find(x=>x.id===RUNNER_ID);
    if(r && r.enabled!==!!cfg.enabled){
        h.updateScriptTreesWith(xs=>xs.map(x=>x.id===RUNNER_ID?{...x,enabled:!!cfg.enabled}:x),{type:'character'});
    }
}
Object.defineProperty(window,'S8Independent',{configurable:true,value:host});
function downloadRows(name,rows){
    const url=URL.createObjectURL(new Blob(rows.map(x=>JSON.stringify(x)+'\n'),{type:'application/x-ndjson;charset=utf-8'}));
    const a=document.createElement('a');a.href=url;a.download=name.replace(/[\\/:*?"<>|]/g,'_')+'.jsonl';a.click();
    setTimeout(()=>URL.revokeObjectURL(url),60000);
}
function title(){
    const c=ctx(), configured=host.config(c);
    return !host.card(c)||!c.chatId?'请打开一张角色卡。':host.active()?'已接续 · '+c.chatId:configured?.installed?'已安装 · 此聊天尚未启用':'当前聊天可预览接续';
}
function textMetric(p){
    const base=p.floor>=0?'第 '+p.floor+' 楼 · 第 '+(p.swipe+1)+' 个候选回复':'从当前楼建立新的 S8 起点';
    const origin=p.source==='chat'?'只有聊天级档案。确认后从此回复接着计算，更早楼层没有可恢复的快照。\n':'';
    return origin+base+'\n正式档案 '+p.records+'　待核查 '+p.pending+'　账本 '+p.ledgers+'\n附属记录 '+p.sidecars.length+' 类'+(p.issue?'\n'+p.issue:'');
}
function runnerReady(){
    const key=host.identity();
    return !!window.S8Mvu && !!document.querySelector('#s8-independent-native-panel') &&
        [...frames].some(([win,bound])=>bound===key && win.frameElement?.isConnected);
}
function startMode(c){
    if(!host.card(c)||!c.chatId||c.groupId||!c.chat.length)return '';
    const cfg=host.config(c),meta=c.chatMetadata?.[KEY];
    if(cfg?.installed&&!cfg.enabled)return 'paused';
    if(meta?.ready && cfg?.installed && host.active() && meta.sourceChat===c.chatId)
        return runnerReady()?'running':'resume';
    const cardScripts=c.characters?.[c.characterId]?.data?.extensions?.tavern_helper?.scripts;
    if(legacyBookChat===host.identity(c) || hasSavedS8(c.chat,c.chatMetadata) ||
        (!cfg?.installed && Array.isArray(cardScripts) && flatten(cardScripts).some(isOldWriter)))return 'legacy';
    return cfg?.installed?'newChat':'first';
}
const permissionPath='酒馆助手 → 脚本库 → 角色脚本';
const delay=ms=>new Promise(resolve=>setTimeout(resolve,ms));
async function saveCardPermission(c,guard){
    const {saveSettings}=await import('/script.js');
    guard();
    const allowed=c.extensionSettings.tavern_helper?.script?.enabled?.characters;
    if(Array.isArray(allowed) && !allowed.includes(host.card(c)))throw Error('这张卡的脚本授权尚未确认，请核对「'+permissionPath+'」。');
    const event=c.eventTypes.SETTINGS_UPDATED;
    let saved=false;
    const onSaved=()=>{saved=true;};
    c.eventSource.on(event,onSaved);
    try{
        if(typeof saveSettings==='function')await saveSettings();else c.saveSettingsDebounced();
        const until=Date.now()+6000;
        while(!saved && Date.now()<until){await delay(100);guard();}
        if(!saved)throw Error('当前页面已允许角色脚本，酒馆尚未确认保存设置。请保持页面打开并检查保存提示。');
    }finally{c.eventSource.removeListener(event,onSaved);}
}
function otherScripts(tree){
    return flatten(tree.filter(x=>x.enabled)).filter(x=>x.enabled && x.id!==RUNNER_ID);
}
async function startCard(){
    const c=ctx(),key=host.identity(c),mode=startMode(c),last=c.chat.at(-1),swipe=last?.swipe_id??0,text=last?.mes;
    const guard=()=>{
        host.assertHere(key);
        if(ctx().chat.at(-1)!==last || (last?.swipe_id??0)!==swipe || last?.mes!==text)
            throw Error('目标回复已改变，请在当前聊天重新操作。');
        if(c.streamingProcessor && !c.streamingProcessor.isFinished && !c.streamingProcessor.isStopped ||
            window.Mvu?.isDuringExtraAnalysis?.() || window.S8Mvu?.isDuringExtraAnalysis?.() || document.querySelector('#mes_stop')?.offsetParent)
            throw Error('请等当前生成和解析结束后再启动。');
    };
    guard();
    if(mode==='legacy')throw Error('已有 S8 资料，请下载聊天备份，再预览接续。');
    if(mode==='running'){report('本卡 S8 已在运行。');return;}
    if(!['first','newChat','resume'].includes(mode))throw Error('请先打开要启用的聊天；已暂停的角色卡请点「重新启用 S8」。');
    const h=helper(),tree=()=>h.getScriptTrees({type:'character'});
    if(otherScripts(tree()).some(isOldWriter) || (!host.config(c)?.installed && flatten(tree()).some(isOldWriter)))
        throw Error('本卡带有旧 S8，请下载聊天备份，再预览接续。');
    const currentControl=characterScriptControl();
    if(!currentControl)throw Error('未找到当前卡的酒馆助手角色脚本开关。请在「'+permissionPath+'」授权；首次接入也可使用「预览接续 → 确认接续」。');
    const approved=new Set();
    if(!currentControl.input.checked){
        const others=otherScripts(tree());
        if(others.length && !confirm('开启这张卡的角色脚本权限，也会运行本卡已勾选的 '+others.length+' 个其他脚本。\n'+
            others.map(x=>x.name).join('、')+'\n要继续启动吗？')){report('已取消启动。');return;}
        others.forEach(s=>approved.add(s.id));
    }
    if(mode!=='resume'){
        report('正在建立当前聊天的 S8 起点…');
        await service.activate(service.describe(),{freshOnly:true});
        preview=null;
    }
    guard();
    const scripts=tree(),runner=flatten(scripts).find(s=>s.id===RUNNER_ID);
    if(!runner?.enabled || !runner.content?.includes('S8_INDEPENDENT_LOADER_V1'))
        throw Error('未找到已启用的 S8 独立运行器，请核对本卡脚本。');
    const control=characterScriptControl();
    if(!control)throw Error('聊天已接续。请在「'+permissionPath+'」启用本卡。');
    if(!control.input.checked){
        if(otherScripts(scripts).some(s=>!approved.has(s.id)))throw Error('本卡启用的脚本已改变，请重新点启动并核对。');
        // Use the helper's own card control after the user's explicit start action.
        // Its live store grants only this avatar and mounts the runner immediately.
        guard();
        control.input.click();
        await delay(0);guard();
        if(!characterScriptControl()?.input.checked)throw Error('本卡角色脚本权限尚未开启，请检查「'+permissionPath+'」。');
        await saveCardPermission(c,guard);guard();
    }
    report('本卡已接续，正在等待 S8 内设加载…');
    schedulePanels();
    const until=Date.now()+18000;
    while(!runnerReady() && Date.now()<until){await delay(150);host.assertHere(key);}
    if(!runnerReady())throw Error('本卡已接续。S8 内设仍在加载；稍后点「打开 MVU 内设」，若仍未就绪，请核对酒馆助手运行日志。');
    report('S8 已启动。'+(mode==='resume'?'若末楼只有正文，可在 MVU 内设点「重试额外模型解析」。':'可以继续当前聊天。'));
}
async function action(which){
    if(busy)return;busy=true;const actionKey=host.identity();refresh();
    try{
        const c=ctx();if(!c.chatId||!host.card(c)||c.groupId)throw Error('请打开单角色聊天。');
        if(which==='start')await startCard();
        if(which==='resave')await host.retrySave();
        if(which==='editor')await presentation.openCurrentEditor();
        if(which==='preview'){
            preview={key:host.identity(),data:service.describe()}; report(textMetric(preview.data));}
        if(which==='backup' || which==='rollback'){
            const token=host.identity(),rows=await readSaved(c);host.assertHere(token);
            if(!Array.isArray(rows)||rows.length!==c.chat.length+1)throw Error('聊天尚未完整保存。');
            if(which==='backup'){downloadRows(c.chatId+'-切换前备份',rows);report('已导出当前磁盘聊天备份。');}
            else {await import('./export-row.js');const old=exportOldChat(rows,store);downloadRows(c.chatId+'-旧S8格式副本',old.rows);report('旧格式副本已导出，已核验 '+old.converted+' 个候选回复。');}
        }
        if(which==='activate'){
            if(!preview||preview.key!==host.identity())throw Error('请先点「预览接续」。');
            if(host.active())throw Error('当前聊天已接续，可直接打开 MVU 内设。');
            if(preview.data.issue)throw Error(preview.data.issue);
            if(preview.data.floor<0 && hasSavedS8(c.chat,c.chatMetadata))
                throw Error('当前选中的回复没有接续起点，但此聊天留有 S8 资料。请选回有快照的候选回复，再预览接续。');
            const chatSource=preview.data.source==='chat';
            const prompt=chatSource?textMetric(preview.data)+'\n确认把聊天级档案作为以上回复的起点，并启用独立 S8？':'启用独立 S8 并切换本卡旧 S8 写入器？建议先下载聊天备份。';
            if(!confirm(prompt))return;
            report('正在复制并回读存档…');await service.activate(preview.data,{acceptChatSource:chatSource});preview=null;paused=false;
            report('档案已回读核对。正在启动原生 MVU 设置和面板。');schedulePanels();
        }
        if(which==='native'){
            reconcileRunner();
            const n=document.querySelector('#s8-independent-native-panel');
            if(!n)throw Error('原生设置还未就绪。请核对酒馆助手角色脚本权限及运行器加载日志。');
            n.scrollIntoView({block:'center'}); n.querySelector('.inline-drawer-toggle')?.click();
        }
        if(which==='pause'){
            if(!host.config()?.installed)throw Error('本卡尚未安装 S8。');
            const cfg=host.config();cfg.enabled=!cfg.enabled;paused=!cfg.enabled;
            ctx().saveSettingsDebounced();
            helper().updateScriptTreesWith(tree=>tree.map(x=>x.id===RUNNER_ID?{...x,enabled:cfg.enabled}:x),{type:'character'});
            report(paused?'S8 已暂停，进度已保留。':'S8 已重新启用。');schedulePanels();
        }
        if(which==='restore'){
            const cfg=host.config(),orig=cfg?.original;
            if(!orig)throw Error('未找到本卡切换前的配置记录。');
            if(!confirm('恢复旧 S8 的脚本、世界书和正则配置？新增进度请先导出旧格式副本。'))return;
            const token=host.identity(),h=helper();cfg.enabled=false;c.saveSettingsDebounced();
            h.updateScriptTreesWith(xs=>xs.map(x=>x.id===RUNNER_ID?{...x,enabled:false}:x),{type:'character'});
            await h.rebindCharWorldbooks('current',orig.books);host.assertHere(token);
            await h.updateTavernRegexesWith(xs=>xs.filter(x=>!orig.privateRegex?.includes(x.id)).map(x=>orig.disabledRegex.includes(x.id)?{...x,enabled:true}:x),{type:'character',name:host.card()});host.assertHere(token);
            const enable=x=>orig.oldScripts.includes(x.id)?{...x,enabled:true}:x;
            h.updateScriptTreesWith(xs=>xs.map(x=>x.type==='folder'?{...x,scripts:x.scripts.map(enable)}:enable(x)),{type:'character'});
            cfg.installed=false; c.saveSettingsDebounced(); report('已恢复切换前的卡配置。请从核验过的旧格式聊天副本继续。');schedulePanels();
        }
    }catch(e){
        if(host.identity()===actionKey){
            if(e.code==='S8_OLD_BOOK')legacyBookChat=actionKey;
            report(e.message||String(e));
        }
    }finally{busy=false;refresh();}
}
function refresh(){
    const box=document.querySelector('#s8-standalone');if(!box)return;
    box.querySelector('.s8-scope').textContent=title();
    const mode=startMode(ctx()),quick=box.querySelector('[data-op=start]'),hint=box.querySelector('.s8-start-hint');
    quick.hidden=!['first','newChat','resume'].includes(mode);
    quick.textContent=mode==='resume'?'启动本卡 S8':mode==='newChat'?'一键启动此聊天':'一键启动 S8';
    hint.textContent=mode==='legacy'?'此聊天已有 S8 资料，请先下载聊天备份，再预览接续。':
        quick.hidden?'':mode==='resume'?'已有聊天进度。启动将检查并开启本卡角色脚本权限。':'首次启用会开启本卡角色脚本权限，并从当前聊天建立起点。';
    hint.hidden=!hint.textContent;
    const cfg=host.config();
    box.querySelector('[data-op=activate]').hidden=!preview || preview.key!==host.identity() || !!preview.data.issue || host.active();
    box.querySelector('[data-op=resave]').hidden=!host.hasUnconfirmedSave();
    box.querySelector('[data-op=editor]').hidden=!host.active();
    for(const op of ['native','pause','restore'])box.querySelector('[data-op='+op+']').hidden=!cfg?.installed;
    box.querySelector('[data-op=rollback]').hidden=!cfg?.installed && mode!=='legacy';
    box.querySelector('[data-op=pause]').textContent=cfg?.installed&&!cfg.enabled?'重新启用 S8':'暂停 S8';
    box.querySelector('[data-setting=summary]').checked=cfg?.summary??Object.values(assets.worldbook.entries).some(e=>e.comment.includes('摘要')&&!e.disable);
    const hide=box.querySelector('[data-setting=legacy]');
    hide.checked=cfg?.hideLegacyUpdates!==false;
    hide.parentElement.hidden=!host.active()||!Object.keys(ctx().chatMetadata?.[KEY]?.legacySlots||{}).length;
    box.querySelectorAll('button').forEach(b=>b.disabled=busy);
}
function mount(){
    const target=document.querySelector('#extensions_settings2')||document.querySelector('#extensions_settings');
    if(!target||document.querySelector('#s8-standalone'))return;
    const box=document.createElement('div');box.id='s8-standalone';box.className='inline-drawer';
    box.innerHTML='<div class="inline-drawer-toggle inline-drawer-header"><b>S8 独立 MVU · 接续</b><div class="inline-drawer-icon fa-solid fa-circle-chevron-down down"></div></div><div class="inline-drawer-content"><p class="s8-scope"></p><p class="s8-start-hint"></p><div class="s8-actions"></div><label><input type="checkbox" data-setting="summary"> 发送当前角色状态摘要</label><label class="s8-legacy-choice"><input type="checkbox" data-setting="legacy"> 隐藏本卡已接续的旧 S8 更新块（界面和模型历史）</label><p id="s8-standalone-status" role="status"></p></div>';
    for(const [key,label] of Object.entries({start:'一键启动 S8',backup:'下载聊天备份',preview:'预览接续',activate:'确认接续',native:'打开 MVU 内设',editor:'编辑当前回复',resave:'重试保存当前进度',pause:'暂停 S8',rollback:'导出旧格式副本',restore:'恢复旧卡配置'})){
        const b=document.createElement('button');b.type='button';b.dataset.op=key;b.textContent=label;b.className='menu_button';b.onclick=()=>action(key);box.querySelector('.s8-actions').append(b);
    }
    box.querySelector('[data-setting=summary]').onchange=e=>{const cfg=host.config();if(!cfg){report('请先完成本卡接续。');refresh();return;}cfg.summary=e.target.checked;ctx().saveSettingsDebounced();};
    box.querySelector('[data-setting=legacy]').onchange=e=>{const cfg=host.config();if(!cfg||!host.active())return;cfg.hideLegacyUpdates=e.target.checked;ctx().saveSettingsDebounced();schedulePanels();};
    target.append(box);report(status);refresh();
}
const presentation=createPresentation({context:ctx,host,clean:legacy.clean,panelUrl:new URL('panel.html?v=restart16',base).href});
function schedulePanels(id){mount();presentation.schedule(Number.isSafeInteger(id)&&id>=0?id:undefined);}
mount();
const c=ctx();
for(const type of ['APP_READY','CHAT_CHANGED','MESSAGE_SWIPED','MESSAGE_UPDATED','MESSAGE_RECEIVED','CHARACTER_MESSAGE_RENDERED']){
    if(c.eventTypes[type])c.eventSource.on(c.eventTypes[type],id=>{if(type==='CHAT_CHANGED'){preview=null;legacyBookChat=null;report('');remountChangedFrames();}if(type==='CHAT_CHANGED'||type==='APP_READY'){setTimeout(reconcileRunner,300);refresh();schedulePanels();}else{refresh();schedulePanels(id);}});
}
schedulePanels();
setTimeout(reconcileRunner,600);
