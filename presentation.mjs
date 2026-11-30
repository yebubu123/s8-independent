const slotClass='s8-independent-slot';
const storeKey='s8_independent_v1';
const protectedNodes='button,input,select,textarea,iframe,canvas,audio,video,script,style,[contenteditable="true"]';

function nativeFragment(c,m,id,source) {
    // ST special-cases the greeting: formatting its exact raw string can mutate
    // chat[0].mes during macro expansion. A trailing blank line avoids this write.
    if(id===0 && source===m.mes)source+='\n\n';
    const template=document.createElement('template');
    template.innerHTML=c.messageFormatting(source,m.name,m.is_system,m.is_user,id,
        m.extra?.uses_system_ui?{MESSAGE_ALLOW_SYSTEM_UI:true}:{},false);
    return template.content;
}
function protectedTree(node) {
    return node.nodeType===1 && (node.matches(protectedNodes)||node.querySelector(protectedNodes));
}
function textNodes(root) {
    const walker=document.createTreeWalker(root,NodeFilter.SHOW_TEXT);
    const nodes=[];
    for(let n=walker.nextNode();n;n=walker.nextNode())
        if(!n.parentElement?.closest(protectedNodes+',.'+slotClass))nodes.push(n);
    return nodes;
}

// Compare the host's formatted alternatives, then surgically replace the one
// changed region. Another extension may already have mounted live controls in
// the unchanged story. Never re-render the whole .mes_text to clean one block.
function projectDisplay(box,before,after) {
    const a=[...before.childNodes],b=[...after.childNodes];
    let start=0,na=a.length,nb=b.length;
    while(start<na&&start<nb&&a[start].isEqualNode(b[start]))start++;
    while(na>start&&nb>start&&a[na-1].isEqualNode(b[nb-1])){na--;nb--;}
    const remove=a.slice(start,na),add=b.slice(start,nb);
    if (remove.length && ![...remove,...add].some(protectedTree)) {
        const live=[...box.childNodes];
        const matches=live.filter((_,i)=>remove.every((n,j)=>live[i+j]?.isEqualNode(n)));
        if(matches.length===1){
            const old=live.slice(live.indexOf(matches[0]),live.indexOf(matches[0])+remove.length);
            const mark=document.createComment('S8 display'), replacements=add.map(n=>n.cloneNode(true));
            old[0].before(mark,...replacements);
            old.forEach(n=>n.remove());
            return {present:()=>mark.parentNode===box,undo(){
                if(mark.parentNode!==box)return;
                replacements.forEach(n=>{if(n.parentNode===box)n.remove();});
                mark.replaceWith(...old);
            }};
        }
    }
    // A renderer may wrap a paragraph after ST formats it. Preserve those
    // wrappers and their event handlers; change only the unique differing text.
    const join=nodes=>nodes.map(n=>n.data).join('');
    const raw=join(textNodes(before)),filtered=join(textNodes(after));
    let left=0,end=raw.length,cleanEnd=filtered.length;
    while(left<end&&left<cleanEnd&&raw[left]===filtered[left])left++;
    while(end>left&&cleanEnd>left&&raw[end-1]===filtered[cleanEnd-1]){end--;cleanEnd--;}
    const part=raw.slice(left,end),insert=filtered.slice(left,cleanEnd);
    if(!part.trim())return null;
    const nodes=textNodes(box),visible=join(nodes),where=visible.indexOf(part);
    if(where===-1||visible.indexOf(part,where+1)!==-1)return null;
    let cursor=0;
    const edits=[];
    for(const node of nodes){
        const prev=node.data,until=cursor+prev.length;
        if(until>where&&cursor<where+part.length){
            const next=prev.slice(0,Math.max(0,where-cursor))+(edits.length?'':insert)
                +prev.slice(Math.max(0,where+part.length-cursor));
            edits.push({node,prev,next});node.data=next;
        }
        cursor=until;
    }
    return {present:()=>edits.every(e=>box.contains(e.node)&&e.node.data===e.next),undo(){
        for(const e of edits)if(box.contains(e.node)&&e.node.data===e.next)e.node.data=e.prev;
    }};
}

export function createPresentation({context,host,clean,panelUrl}) {
    const views=new WeakMap(),slots=new Set(),observed=new WeakSet();
    let queued=false,full=false;
    const pendingIds=new Set();
    const watch=new IntersectionObserver(items=>{
        for(const item of items)if(item.isIntersecting)mountFrame(item.target);
    });
    function mountFrame(slot){
        if(!slot.isConnected||!host.active())return;
        const c=context(),id=Number(slot.dataset.id),m=c.chat[id];
        if(!m||m.is_user)return;
        const swipe=m.swipe_id??0,bind=host.identity()+'|'+id+'|'+swipe;
        if(slot.firstChild&&slot.dataset.bind===bind)return;
        const frame=document.createElement('iframe');
        frame.title='S8 生理状态面板';frame.loading='lazy';frame.src=panelUrl;
        Object.assign(frame.dataset,{s8MessageId:String(id),s8ChatId:String(c.chatId),s8SwipeId:String(swipe),s8Card:host.card()});
        frame.onload=()=>{
            if(!frame.isConnected)return;
            const win=frame.contentWindow,body=frame.contentDocument?.body;
            if(!body)return;
            const resize=()=>{
                const height=Math.ceil(body.getBoundingClientRect().height);
                if(height>0 && frame.style.height!==height+'px')frame.style.height=height+'px';
            };
            const observer=new win.ResizeObserver(resize);observer.observe(body);
            win.addEventListener('pagehide',()=>observer.disconnect(),{once:true});resize();
        };
        slot.dataset.bind=bind;slot.replaceChildren(frame);
    }
    function removeSlot(slot){watch.unobserve(slot);slots.delete(slot);slot.remove();}
    function sync(){
        const chatBox=document.getElementById('chat');if(!chatBox)return;
        if(!observed.has(chatBox)){
            observed.add(chatBox);
            new MutationObserver(changes=>{
                for(const x of changes){
                    if(x.target.closest?.('.'+slotClass))continue;
                    const row=x.target.closest?.('.mes[mesid]');
                    if(row && (x.type==='attributes'||x.target.closest('.mes_text')||
                        [...x.addedNodes,...x.removedNodes].some(n=>n.nodeType===1&&(n.matches('.mes_text')||n.querySelector('.mes_text'))))){
                        schedule(Number(row.getAttribute('mesid')));continue;
                    }
                    for(const n of x.addedNodes){
                        if(n.nodeType!==1)continue;
                        if(n.matches('.mes[mesid]'))schedule(Number(n.getAttribute('mesid')));
                        else for(const m of n.querySelectorAll('.mes[mesid]'))schedule(Number(m.getAttribute('mesid')));
                    }
                    // Detached virtualized rows must release their observed slots even
                    // when the only mutation is removal. Avoid rehashing other rows.
                    for(const n of x.removedNodes)if(n.nodeType===1 && !n.isConnected &&
                        (n.matches('.mes[mesid]')||n.querySelector('.mes[mesid]')))schedule(-1);
                }
            }).observe(chatBox,{childList:true,subtree:true,attributes:true,attributeFilter:['mesid','swipeid']});
        }
        for(const slot of slots)if(!chatBox.contains(slot))removeSlot(slot);
        const c=context(),enabled=host.active();
        const rows=full?chatBox.querySelectorAll('.mes[mesid]'):[...pendingIds].flatMap(id=>[...chatBox.querySelectorAll('.mes[mesid="'+id+'"]')]);
        pendingIds.clear();full=false;
        for(const el of rows){
            const box=el.querySelector('.mes_text'),id=Number(el.getAttribute('mesid')),m=c.chat[id];
            if(!box)continue;
            let slot=[...box.children].find(n=>slots.has(n));
            const swipe=m?.swipe_id??0,bind=host.identity()+'|'+id+'|'+swipe;
            if(!m||m.is_user||box.querySelector('#curEditTextarea,textarea.edit_textarea')){
                if(slot)removeSlot(slot);
                views.delete(box);continue;
            }
            const source=m.extra?.display_text??m.mes;
            if(typeof source==='string'){
                const projected=enabled?clean(id,swipe,source):source;
                const last=views.get(box);
                if(!(last?.bind===bind&&last.source===source&&last.result===projected&&last.view.present())){
                    if(last?.bind===bind&&last.source===source&&last.view.present())last.view.undo();
                    views.delete(box);
                    if(projected!==source){
                        const view=projectDisplay(box,nativeFragment(c,m,id,source),nativeFragment(c,m,id,projected));
                        if(view)views.set(box,{bind,source,result:projected,view});
                    }
                }
            }
            const known=c.chatMetadata?.[storeKey]?.legacySlots;
            const hasData=m.extra?.s8_mvu_v1?.swipes?.[swipe]||m.swipe_info?.[swipe]?.extra?.s8_mvu_v1?.swipes?.[swipe]
                ||(m.variables?.[swipe]?.stat_data?.adult_status_v1&&(!known||known[id+'.'+swipe]));
            if(!enabled||!hasData){if(slot)removeSlot(slot);continue;}
            if(!slot){
                slot=document.createElement('section');slot.className=slotClass;slots.add(slot);
                slot.dataset.id=String(id);box.append(slot);watch.observe(slot);
            } else {
                if(slot!==box.lastElementChild){
                    if(box.moveBefore)box.moveBefore(slot,null);else box.append(slot);
                }
                if(slot.dataset.id!==String(id)||slot.firstChild&&slot.dataset.bind!==bind){
                    slot.dataset.id=String(id);mountFrame(slot);
                }
            }
        }
    }
    function schedule(id){
        if(!Number.isSafeInteger(id))full=true;
        else if(id>=0)pendingIds.add(id);
        if(!queued){queued=true;requestAnimationFrame(()=>{queued=false;sync();});}
    }
    return {schedule};
}
