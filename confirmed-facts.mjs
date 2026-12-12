// Only an explicit editor confirmation writes this chat-private register.
// Values from model variables, including apparent manual marker IDs, are never imported.
const KEY = 's8_independent_v1';
const DAY = 86400000;
const deny = message => { throw Error(message); };
const equal = (a, b) => JSON.stringify(a) === JSON.stringify(b);
const validId = id => typeof id === 'string' && id.trim() && id.length <= 500 &&
    !['__proto__', 'constructor', 'prototype'].includes(id);
const rates = [0, 15, 30], coefficients = [0.05, 0.1, 0.5, 1];

function time(value) {
    const parts = typeof value === 'string' && /^(\d{4}-\d\d-\d\d)T(?:[01]\d|2[0-3]):[0-5]\d(?::[0-5]\d(?:\.\d{1,3})?)?(Z|[+-](?:[01]\d|2[0-3]):[0-5]\d)$/.exec(value);
    if (!parts) deny('需要含时区的明确剧情时刻。');
    const day = Date.parse(parts[1] + 'T00:00:00Z'), t = Date.parse(value);
    if (!Number.isFinite(day) || !Number.isFinite(t) || new Date(day).toISOString().slice(0,10) !== parts[1]) deny('剧情日期无效。');
    return {t, day:day/DAY, zone:parts[2]==='Z'?'+00:00':parts[2]};
}
function firstEvidence(r) {
    const f = r?.firstEvent;
    if (!Number.isInteger(r?.age) || r.age<18) deny('这个起点确认入口用于年龄明确至少18岁的正式档案。');
    if (!validId(f?.eventId) || f.confirmed !== true ||
        !Number.isInteger(f.cycleDayAtEvent) || f.cycleDayAtEvent < 1 || f.cycleDayAtEvent > 28 ||
        f.cycleBasisMissing === true || !['narrative','simulated'].includes(f.cycleBasisSource))
        deny('首个事件的确认、ID、事件时刻或周期依据不完整。');
    time(f.at);
    return {id:f.eventId, at:f.at, day:f.cycleDayAtEvent, source:f.cycleBasisSource,
        partner:f.partnerId ?? f.partner ?? null, protection:f.protection ?? null, internal:f.isInternal ?? null};
}
function eventList(r, cp, end, first) {
    if (r.medicationLedger != null && (!Array.isArray(r.medicationLedger.events) ||
        (r.medicationLedger.checkpoint && (r.medicationLedger.checkpoint.at !== cp.at ||
        r.medicationLedger.checkpoint.cycleDay !== cp.cycleDay || r.medicationLedger.checkpoint.risk !== 0 ||
        r.medicationLedger.checkpoint.lastHighRiskAt != null || r.medicationLedger.checkpoint.openWindow != null ||
        r.medicationLedger.checkpoint.decayAppliedDays !== 0 ||
        (r.medicationLedger.checkpoint.lastSettlementDate??null)!==cp.lastSettlementDate ||
        (r.medicationLedger.checkpoint.cycleStartDate??null)!==cp.cycleStartDate)))) deny('已有账本的起点或内容不同，请核对原账本。');
    const entries = new Map(), begin = time(cp.at);
    function add(id, at, baseRate, coefficient, already) {
        if (!validId(id) || !rates.includes(baseRate) || !coefficients.includes(coefficient)) deny('事件缺少稳定 ID、阶段基础率或原始防护系数。');
        const clock = time(at);
        if (clock.zone !== begin.zone || clock.t <= begin.t || clock.t > end.t) deny('事件不在已确认的起点与截止时刻之间。');
        const ed = (cp.cycleDay - 1 + clock.day - begin.day) % 28 + 1;
        if (baseRate !== (ed <= 5 || ed >= 17 ? 0 : ed <= 12 ? 15 : 30)) deny('事件阶段与起点推算的周期位置不一致。');
        const item = {id, at, confirmed:true, baseRate, coefficient};
        if (already.has(id) || (entries.has(id) && !equal(entries.get(id), item))) deny('同一事件 ID 重复或两处依据冲突。');
        already.add(id); entries.set(id, item);
    }
    const seenLedger = new Set(), seenActs = new Set();
    for (const e of r.medicationLedger?.events || []) {
        if (e.confirmed !== true) deny('账本含未确认的事件。');
        add(e.id, e.at, e.baseRate, e.coefficient, seenLedger);
    }
    for (const a of r.recentSexActs || []) {
        const match = entries.get(a.eventId);
        add(a.eventId, a.date, a.baseRateAtEvent ?? match?.baseRate,
            a.protectionCoefficientAtEvent ?? match?.coefficient, seenActs);
    }
    if (entries.get(first.id)?.at !== first.at) deny('找不到与首个事件同 ID、同时刻的计算依据。');
    return [...entries.values()].sort((a,b) => time(a.at).t - time(b.at).t || a.id.localeCompare(b.id));
}
function doseList(r, begin, end) {
    const ids = new Set();
    return (r.medicationDoses || []).map(d => {
        const at = time(d.at);
        if (!validId(d.id) || ids.has(d.id) || d.confirmed !== true || at.zone!==begin.zone || at.t<begin.t || at.t>end.t)
            deny('存在起点之外、时间未知、重复或待核对的用药。');
        ids.add(d.id);
        return {id:d.id, at:d.at, eventIds:[...(d.eventIds || [])].sort()};
    }).sort((a,b)=>a.id.localeCompare(b.id));
}
function epoch(r) {
    return [r.lastSettlementDate ?? null, r.cycleStartDate ?? null];
}
function evidence(r, checkpoint, first) {
    const start = time(checkpoint.at), end = time(r.narrativeDatetime);
    if (['已孕','产后'].includes(r.pregnancyStatus) || r.manualRiskBaseline ||
        start.zone !== end.zone || start.t >= end.t || !equal(epoch(r),[checkpoint.lastSettlementDate,checkpoint.cycleStartDate]))
        deny('当前阶段、周期起点或结算边界与这份确认不一致。');
    return {events:eventList(r,checkpoint,end,first), doses:doseList(r,start,end)};
}
function timelineWithin(known, current, through) {
    return ['events','doses'].every(k=>equal(known[k].filter(e=>time(e.at).t<=through),
        current[k].filter(e=>time(e.at).t<=through)));
}

export function makeStart(record, at, noPriorRiskConfirmed, checkpointId) {
    if (noPriorRiskConfirmed!==true) deny('请明确确认起点累计为零、没有需要承接的历史资料，且本回复的事件与用药齐全。');
    return startCandidate(record, at, checkpointId);
}

// A candidate validates times and evidence only. It does not register consent.
function startCandidate(record, at, checkpointId) {
    const first = firstEvidence(record), start = time(at), event = time(first.at);
    if (start.zone!==event.zone || start.t >= event.t) deny('起点必须在首个事件前，且与事件使用相同时区。');
    const cycleDay = ((first.day - 1 - (event.day-start.day)) % 28 + 28) % 28 + 1;
    for (const date of epoch(record)) {
        if (date == null) continue;
        if (/^\d{4}-\d\d-\d\d$/.test(date) ? date >= at.slice(0,10) : time(date).t > start.t)
            deny('结算或周期重置发生在所选起点之后，或当天的先后无法确定。');
    }
    const checkpoint = {id:record.medicationLedger?.checkpoint?.id || checkpointId, at, cycleDay, risk:0,
        lastHighRiskAt:null, decayAppliedDays:0, openWindow:null,
        lastSettlementDate:record.lastSettlementDate ?? null, cycleStartDate:record.cycleStartDate ?? null};
    const timeline = evidence(record,checkpoint,first);
    return {first, checkpoint, timeline, through:record.narrativeDatetime};
}

// Build a candidate ledger only. The native S8 replay and schema decide its result.
export function ledgerFor(record, fact) {
    if (!equal(firstEvidence(record),fact.first)) deny('候选回复的首个事件不同。');
    const timeline = evidence(record,fact.checkpoint,fact.first);
    const through = time(record.narrativeDatetime).t, knownThrough = time(fact.through).t;
    if (!timelineWithin(fact.timeline,timeline,Math.min(through,knownThrough))) deny('候选的事件或用药与确认资料冲突。');
    if (through > knownThrough && !(record.medicationLedger?.complete===true &&
        time(record.medicationLedger.through).t===through)) deny('确认截止时刻之后的资料尚未有完整账本。');
    return {complete:true, checkpoint:structuredClone(fact.checkpoint), events:timeline.events, through:record.narrativeDatetime};
}

export function installConfirmedFacts(host, storage) {
    const cache = new WeakMap();
    function scope(messageId, swipe) {
        const c=host.getContext(), row=c.chat?.[messageId];
        if (!host.active() || !row || row.is_user || (row.swipe_id??0)!==swipe || !Number.isSafeInteger(messageId) || messageId<0)
            deny('聊天或选中回复已改变，请重新打开。');
        return {c,row,chat:host.identity(c),messageId,swipe};
    }
    function ancestry(c, stop) {
        const parts=[];
        for (let i=0;i<stop;i++) {
            const m=c.chat[i], sw=m.swipe_id??0, body=String(m.mes??''), date=String(m.send_date??''), cached=cache.get(m);
            if(cached && cached.body===body && cached.sw===sw && cached.date===date && cached.user===m.is_user) {parts.push(cached.hash);continue;}
            const hash=storage.digest([date,!!m.is_user,sw,body]);
            cache.set(m,{body,sw,date,user:m.is_user,hash}); parts.push(hash);
        }
        return storage.digest(parts);
    }
    host.restartScopeKey=(id,sw)=>{
        const {c,chat}=scope(id,sw);
        return storage.digest([chat,id,sw,ancestry(c,id)]);
    };
    function registry(c) {
        const current = c.chatMetadata?.[KEY]?.confirmedFacts;
        if (current===undefined) return {version:1,entries:[]};
        if(current?.version!==1 || !Array.isArray(current.entries)) deny('人工确认登记格式无法识别，请检查备份。');
        return current;
    }
    host.prepareConfirmedStart=(id,sw,recordId,record,request)=>{
        const s=scope(id,sw);
        if(!validId(recordId)) deny('缺少稳定档案 ID。');
        const anchor=makeStart(record,request.at,request.noPriorRiskConfirmed,'confirmed-'+storage.digest([recordId,request.at,record.firstEvent?.eventId]).slice(0,24));
        return {...anchor,chat:s.chat,messageId:id,swipe:sw,ancestry:ancestry(s.c,id),recordId};
    };
    const sameRegistration = (entry, fact) => entry.chat===fact.chat && entry.messageId===fact.messageId &&
        entry.ancestry===fact.ancestry && entry.swipe===fact.swipe && entry.recordId===fact.recordId && equal(entry.first,fact.first);
    host.hasConfirmedStart=fact=>registry(scope(fact.messageId,fact.swipe).c).entries.some(e=>sameRegistration(e,fact) &&
        storage.digest(e)===storage.digest(fact));
    host.saveConfirmedStart=(id,sw,slot,fact)=>{
        const s=scope(id,sw), previous=registry(s.c),record=s.c && slot?.stat_data?.adult_status_v1?.records?.[fact.recordId];
        if(fact.chat!==s.chat || fact.messageId!==id || fact.swipe!==sw || fact.ancestry!==ancestry(s.c,id) ||
            record?.riskLedgerStatus!=='complete' || record?.medicationRecalculation?.status!=='applied') deny('起点预览或重算结果已失效。');
        const match=previous.entries.find(e=>sameRegistration(e,fact));
        if(match && storage.digest(match)!==storage.digest(fact)) deny('这个回复已确认另一份起点或资料；请先核对原确认。');
        const confirmedFacts=match?previous:{version:1,entries:[...previous.entries,fact]};
        return host.commitReply({messageId:id,swipe:sw,text:s.row.mes,slot,confirmedFacts});
    };
    host.confirmedStartsFor=(id,sw)=>{
        let s, known;
        // A user message or an unreadable optional register must not stop the ordinary MVU update.
        try {s=scope(id,sw);known=registry(s.c);} catch {return [];}
        const ancestryAt=new Map();
        return known.entries.filter(f=>{
            if(!f || !validId(f.recordId) || f.chat!==s.chat || !Number.isSafeInteger(f.messageId) || f.messageId<0 || f.messageId>id ||
                f.swipe!==(s.c.chat[f.messageId]?.swipe_id??0))return false;
            if(!ancestryAt.has(f.messageId))ancestryAt.set(f.messageId,ancestry(s.c,f.messageId));
            return f.ancestry===ancestryAt.get(f.messageId);
        });
    };
    host.confirmedStartLedger=ledgerFor;
    // Only the closest previous narrative reply on the current branch. Never
    // search other swipes or jump over a missing or contradictory AI snapshot.
    host.previousRepairSlot=(id,sw)=>{
        try {
            const {c}=scope(id,sw);
            for(let i=id-1;i>=0 && i>=id-8;i--){
                const row=c.chat[i];
                if(!row||row.is_user||row.is_system)continue;
                const swipe=row.swipe_id??0, slot=host.readSlot(i,swipe);
                const records=slot?.stat_data?.adult_status_v1?.records;
                if(!records || Array.isArray(records) || typeof records!=='object')return null;
                const key=storage.digest([host.identity(c),i,swipe,String(row.mes??''),String(row.send_date??''),slot]);
                return {id:i,swipe,key,records,archived:slot._adult_status_archive_v1!=null};
            }
        } catch { /* Unavailable history must never disable manual editing. */ }
        return null;
    };
    host.priorClockFor=(id,sw,recordId,prior=host.previousRepairSlot(id,sw))=>{
        try {
            if(!prior)return null;
            const records=prior.records, own=Object.hasOwn(records,recordId);
            const r=own?records[recordId]:null;
            if(own && (!r || r.pregnancyRisk>0 || r.riskAudit?.trustedRisk>0 || r.carriedRisk>0 || r.lastHighRiskDate ||
                r.firstEvent?.confirmed || r.medicationDoses?.length || r.recentSexActs?.length ||
                r.medicationLedger?.events?.length || r.medicationLedger?.checkpoint?.risk>0 ||
                r.medicationLedger?.checkpoint?.lastHighRiskAt || r.medicationLedger?.checkpoint?.openWindow ||
                r.cycleSettlement?.state==='pending' || r.manualRiskBaseline))return null;
            const clocks=(own?[r]:Object.values(records))
                .filter(v=>Number.isInteger(v?.age)&&v.age>=18).map(v=>v.narrativeDatetime);
            if(!clocks.length || !clocks[0] || new Set(clocks).size!==1)return null;
            time(clocks[0]);
            return {at:clocks[0],source:'第 '+prior.id+' 楼'+(own?'该角色的剧情时间':'档案中一致的剧情时间'),key:prior.key};
        } catch {return null;}
    };
    host.startClockUsable=(record,at)=>{
        try {
            if(record.riskAudit?.trustedRisk>0 || record.pregnancyRisk>0 || record.carriedRisk>0)return false;
            const c=startCandidate(record,at,'clock-check');
            const event=time(c.first.at),end=time(c.through);
            if(record.cycleDay!=null && (c.first.day-1+end.day-event.day)%28+1!==record.cycleDay)return false;
            return c.timeline.events[0]?.at===c.first.at &&
                !c.timeline.doses.some(d=>time(d.at).t<event.t);
        } catch {return false;}
    };
    host.confirmedStartIssue = r => {
        try {
            const f=firstEvidence(r);
            time(r.narrativeDatetime);
            if(['已孕','产后'].includes(r.pregnancyStatus)||r.manualRiskBaseline)deny('已有其他阶段或人工基准，请使用对应的恢复方式。');
            const a=(r.recentSexActs || []).find(x=>x.eventId===f.id && x.date===f.at);
            const e=(r.medicationLedger?.events || []).find(x=>x.confirmed===true && x.id===f.id && x.at===f.at);
            if(!rates.includes(a?.baseRateAtEvent??e?.baseRate) || !coefficients.includes(a?.protectionCoefficientAtEvent??e?.coefficient))
                deny('缺少与首次事件对应的基础率或原始防护系数，可在补充资料中核对。');
            return '';
        } catch(error){return error.message;}
    };
}
