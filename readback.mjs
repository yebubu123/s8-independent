// ST returns a single JSON array. A cutover needs only the header and one message.
// Keep unselected rows off the JS heap even for multi-hundred-MB chats.
export async function readSelected(response, indices) {
    if (!response.ok) throw Error('无法读取已保存聊天：HTTP '+response.status);
    if (!indices || !response.body) return response.json();
    const wanted=new Set(indices), rows=[],reader=response.body.pipeThrough(new TextDecoderStream()).getReader();
    let started=false,ended=false,depth=0,quoted=false,escaped=false,row=0,text='',expectRow=true;
    try {
        for(;;){
            const {value,done}=await reader.read();if(done)break;
            let begin=depth && wanted.has(row)?0:-1;
            for(let i=0;i<value.length;i++){
                const ch=value[i];
                if(!depth){
                    if(/\s/.test(ch))continue;
                    if(!started && ch==='['){started=true;continue;}
                    if(!started||ended)throw Error('聊天回读格式异常。');
                    if(ch===']' && (!expectRow || !row)){ended=true;continue;}
                    if(ch===',' && !expectRow){expectRow=true;continue;}
                    if(ch!=='{'||!expectRow)throw Error('聊天行格式异常。');
                    depth=1;if(wanted.has(row))begin=i;continue;
                }
                if(quoted){
                    if(escaped)escaped=false;else if(ch==='\\')escaped=true;else if(ch==='"')quoted=false;
                }else if(ch==='"')quoted=true;
                else if(ch==='{'||ch==='[')depth++;
                else if(ch==='}'||ch===']'){
                    if(--depth===0){
                        if(begin!==-1){text+=value.slice(begin,i+1);rows[row]=JSON.parse(text);text='';begin=-1;}
                        row++;expectRow=false;
                    }
                }
            }
            if(begin!==-1)text+=value.slice(begin);
        }
        if(!ended||depth)throw Error('聊天回读未完成。');
        rows.length=row;return rows;
    }finally{reader.releaseLock();}
}
