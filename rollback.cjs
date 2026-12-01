'use strict';
const fs=require('node:fs'),path=require('node:path'),readline=require('node:readline'),crypto=require('node:crypto');
const storage=require('./storage.js'),{exportRow}=require('./export-row.js');
const KEY='s8_independent_v1';
async function readEvidence(filename,header){
    const meta=header.chat_metadata?.[KEY],floor=meta?.cutoverFloor;
    if(!meta?.sourceChat || !Number.isSafeInteger(floor) || floor<0)throw Error('当前聊天没有可核对的接续楼层。');
    const source=fs.createReadStream(filename,{encoding:'utf8'}),lines=readline.createInterface({input:source,crlfDelay:Infinity});
    let index=0,baseline;
    try{for await(const line of lines){
        if(!line.trim())continue;
        if(index===0){
            const before=JSON.parse(line.replace(/^\uFEFF/,'')).chat_metadata,current=header.chat_metadata;
            if(!before || Object.hasOwn(before,KEY) || typeof current.integrity!=='string' || !current.integrity.trim() ||
                before.integrity!==current.integrity || (before.main_chat??null)!==(current.main_chat??null))
                throw Error('切换前备份的聊天身份、分支或旧版格式无法核对。');
            baseline=storage.ownedDigest(before.variables??{});
            if(baseline!==storage.ownedDigest(current.variables??{}))throw Error('当前聊天级旧 S8 数据与切换前备份不同，已停止导出。');
        }else if(index===floor+1){
            const row=JSON.parse(line),swipe=row.swipe_id??0;
            if(!Number.isSafeInteger(swipe)||swipe<0||storage.has(row,swipe))throw Error('原始候选无法核对。');
            const slot=storage.preview(row,swipe);
            if(!slot.stat_data?.adult_status_v1 || meta.legacySlots?.[floor+'.'+swipe]!==storage.ownedDigest(slot))
                throw Error('原备份的选中候选不符合接续时登记的快照。');
            const receipt=storage.info(storage.migrate(row,swipe),swipe).source;
            return {floor,swipe,baseline,receipt,sendDate:row.send_date,isUser:row.is_user,confirmed:false};
        }
        index++;
    }}finally{lines.close();source.destroy();}
    throw Error('切换前备份中缺少已登记的接续楼层。');
}
function verifyEvidence(row,proof,meta){
    const {floor,swipe,receipt}=proof,entry=storage.info(row,swipe)?.source;
    if(!entry || entry.kind!=='legacy' || entry.scope?.chatId!==meta.sourceChat || entry.scope?.messageId!==floor ||
        entry.swipe!==swipe || entry.digest!==receipt.digest || entry.identity!==receipt.identity ||
        row.is_user!==proof.isUser || row.send_date!==proof.sendDate ||
        (!entry.identity && !proof.sendDate))throw Error('切换前备份与当前接续楼层的原始候选身份不符，已停止导出。');
    proof.confirmed=true;
}
async function convert(input,output,before){
    if(!input||!output)throw Error('用法：node rollback.cjs 输入.jsonl 输出.jsonl [--before 切换前备份.jsonl]');
    input=path.resolve(input);output=path.resolve(output);
    if(fs.existsSync(output))throw Error('目标文件已经存在，请另选新文件。');
    const tags=await import('./legacy-content.mjs');
    const stage=output+'.'+crypto.randomUUID()+'.partial';
    const writer=await fs.promises.open(stage,'wx');
    let rows=0,converted=0,legacySlots={},proof,meta;
    try{
        const source=fs.createReadStream(input,{encoding:'utf8'}),lines=readline.createInterface({input:source,crlfDelay:Infinity});
        try{for await (const line of lines){
            if(!line.trim())continue;
            let inputRow=JSON.parse(line.replace(/^\uFEFF/,''));
            if(!rows){
                meta=inputRow.chat_metadata?.[KEY];
                legacySlots=meta?.legacySlots??{};
                if(before){
                    proof=await readEvidence(before,inputRow);
                    if(meta.legacyChatDigest && meta.legacyChatDigest!==proof.baseline)throw Error('已登记的聊天级基准与所选切换前备份不同。');
                    inputRow={...inputRow,chat_metadata:{...inputRow.chat_metadata,[KEY]:{...meta,legacyChatDigest:proof.baseline}}};
                }
            }else if(proof && rows===proof.floor+1)verifyEvidence(inputRow,proof,meta);
            const result=exportRow(inputRow,rows,storage,legacySlots,tags);
            await writer.writeFile(JSON.stringify(result.row)+'\n','utf8');rows++;converted+=result.converted;
        }}finally{lines.close();source.destroy();}
        if(!rows)throw Error('输入为空。');
        if(proof && !proof.confirmed)throw Error('当前备份缺少原接续楼层。');
        await writer.sync();await writer.close();
        await fs.promises.link(stage,output);
        return {rows,converted};
    }finally{await writer.close().catch(()=>{});await fs.promises.unlink(stage).catch(()=>{});}
}
if(require.main===module){
    const [input,output,flag,before,...extra]=process.argv.slice(2);
    const request=flag===undefined || (flag==='--before' && before && !extra.length) ?
        convert(input,output,before) : Promise.reject(Error('用法：node rollback.cjs 输入.jsonl 输出.jsonl [--before 切换前备份.jsonl]'));
    request.then(x=>console.log(JSON.stringify(x))).catch(e=>{console.error(e.message);process.exitCode=1;});
}
module.exports={convert};
