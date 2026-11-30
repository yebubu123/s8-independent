import './storage.js';
import {createHost, KEY, RUNNER_ID} from './host.mjs';
import {transitionService, exportOldChat} from './transition.mjs';
import {readSelected} from './readback.mjs';

const base=new URL('.',import.meta.url), store=globalThis.S8Storage;
const ctx=()=>SillyTavern.getContext();
const resource=async name=>{
    const response=await fetch(new URL(name,base));
    if(!response.ok)throw Error('缺少安装文件 '+name);
    return response.json();
};
const [assets, buttons]=await Promise.all([resource('assets.json'),resource('buttons.json')]);
let status='',preview=null,busy=false,paused=false;
function report(text){status=text; const label=document.querySelector('#s8-standalone-status');if(label)label.textContent=text;}
const host=createHost(ctx,store,assets,report);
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
const readSaved=async(c,indices)=>readSelected(await fetch('/api/chats/get',{method:'POST',headers:c.getRequestHeaders(),
    body:JSON.stringify({ch_name:c.characters[c.characterId].name,avatar_url:host.card(c),file_name:c.chatId})}),indices);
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
host.runtimeUrl=new URL('runtime.js',base).href;
const frames=new Map();
host.waitForActivation=async win=>{
    while(!host.active()){
        if(!win.frameElement?.isConnected)throw Error('S8 运行页已关闭');
        await new Promise(resolve=>win.setTimeout(resolve,180));
    }
    frames.set(win,host.identity());
    win.addEventListener('pagehide',()=>frames.delete(win),{once:true});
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
    return base+'\n正式档案 '+p.records+'　待核查 '+p.pending+'　账本 '+p.ledgers+'\n附属记录 '+p.sidecars.length+' 类';
}
async function action(which){
    if(busy)return;busy=true;
    try{
        const c=ctx();if(!c.chatId||!host.card(c)||c.groupId)throw Error('请打开单角色聊天。');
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
            if(!confirm('启用独立 S8 并切换本卡旧 S8 写入器？建议先下载聊天备份。'))return;
            report('正在复制并回读存档…');await service.activate(preview.data);preview=null;paused=false;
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
    }catch(e){report(e.message||String(e));}finally{busy=false;refresh();}
}
function refresh(){
    const box=document.querySelector('#s8-standalone');if(!box)return;
    box.querySelector('.s8-scope').textContent=title();
    box.querySelector('[data-op=pause]').textContent=host.config()?.installed&&!host.config()?.enabled?'重新启用 S8':'暂停 S8';
    box.querySelector('input').checked=host.config()?.summary??Object.values(assets.worldbook.entries).some(e=>e.comment.includes('摘要')&&!e.disable);
    box.querySelectorAll('button').forEach(b=>b.disabled=busy);
}
function mount(){
    const target=document.querySelector('#extensions_settings2')||document.querySelector('#extensions_settings');
    if(!target||document.querySelector('#s8-standalone'))return;
    const box=document.createElement('div');box.id='s8-standalone';box.className='inline-drawer';
    box.innerHTML='<div class="inline-drawer-toggle inline-drawer-header"><b>S8 独立 MVU · 接续</b><div class="inline-drawer-icon fa-solid fa-circle-chevron-down down"></div></div><div class="inline-drawer-content"><p class="s8-scope"></p><div class="s8-actions"></div><label><input type="checkbox"> 发送当前角色状态摘要</label><p id="s8-standalone-status" role="status"></p></div>';
    for(const [key,label] of Object.entries({backup:'下载聊天备份',preview:'预览接续',activate:'确认接续',native:'打开 MVU 内设',pause:'暂停 S8',rollback:'导出旧格式副本',restore:'恢复旧卡配置'})){
        const b=document.createElement('button');b.type='button';b.dataset.op=key;b.textContent=label;b.className='menu_button';b.onclick=()=>action(key);box.querySelector('.s8-actions').append(b);
    }
    box.querySelector('input').onchange=e=>{const cfg=host.config();if(!cfg){report('请先完成本卡接续。');refresh();return;}cfg.summary=e.target.checked;ctx().saveSettingsDebounced();};
    target.append(box);report(status);refresh();
}
let queued=false;
function schedulePanels(){if(queued)return;queued=true;requestAnimationFrame(()=>{queued=false;panels();});}
const observer=new IntersectionObserver(items=>{for(const item of items){if(item.isIntersecting)mountFrame(item.target);}});
function mountFrame(slot){
    if(!slot.isConnected||!host.active())return;
    const id=Number(slot.dataset.id),m=ctx().chat[id];if(!m)return;
    const swipe=m.swipe_id??0;
    const bind=host.identity()+'|'+id+'|'+swipe;
    if(slot.firstChild && slot.dataset.bind===bind)return;
    const frame=document.createElement('iframe');frame.title='S8 生理状态面板';frame.loading='lazy';frame.src=new URL('panel.html',base).href;
    Object.assign(frame.dataset,{s8MessageId:String(id),s8ChatId:String(ctx().chatId),s8SwipeId:String(swipe)});
    frame.onload=()=>{try{const doc=frame.contentDocument;const resize=()=>{frame.style.height=Math.max(90,Math.ceil(doc.body.getBoundingClientRect().height)+12)+'px';};new frame.contentWindow.ResizeObserver(resize).observe(doc.body);resize();}catch{}};
    slot.dataset.bind=bind;slot.replaceChildren(frame);
}
function panels(){
    mount();const enabled=host.active();
    for(const el of document.querySelectorAll('#chat .mes[mesid]')){
        const id=Number(el.getAttribute('mesid')),m=ctx().chat[id],sw=m?.swipe_id??0;
        let slot=el.querySelector('.s8-independent-slot');
        const hasData=m && !m.is_user && (m.extra?.s8_mvu_v1 || m.swipe_info?.[sw]?.extra?.s8_mvu_v1 ||
            (m.variables?.[sw]?.stat_data?.adult_status_v1 && (!ctx().chatMetadata?.[KEY]?.legacySlots || ctx().chatMetadata[KEY].legacySlots[id+'.'+sw])));
        if(!enabled||!hasData){if(slot){observer.unobserve(slot);slot.remove();}continue;}
        if(!slot){slot=document.createElement('section');slot.className='s8-independent-slot';slot.dataset.id=id;el.querySelector('.mes_text')?.after(slot);observer.observe(slot);}
        else if(slot.firstChild && slot.dataset.bind!==host.identity()+'|'+id+'|'+sw)mountFrame(slot);
    }
}
mount();
const c=ctx();
for(const type of ['APP_READY','CHAT_CHANGED','MESSAGE_SWIPED','MESSAGE_UPDATED','MESSAGE_RECEIVED','CHARACTER_MESSAGE_RENDERED']){
    if(c.eventTypes[type])c.eventSource.on(c.eventTypes[type],()=>{if(type==='CHAT_CHANGED'){preview=null;report('');remountChangedFrames();}if(type==='CHAT_CHANGED'||type==='APP_READY'){setTimeout(reconcileRunner,300);}refresh();schedulePanels();});
}
const chat=document.querySelector('#chat');
if(chat)new MutationObserver(events=>{if(events.some(e=>[...e.addedNodes].some(n=>n.nodeType===1&&(n.matches('.mes')||n.querySelector('.mes')))))schedulePanels();}).observe(chat,{childList:true,subtree:true});
schedulePanels();
setTimeout(reconcileRunner,600);
