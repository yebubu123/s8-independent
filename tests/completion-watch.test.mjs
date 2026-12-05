import test from 'node:test';
import assert from 'node:assert/strict';
import {createCompletionWatch} from '../completion-watch.mjs';

const route = '/api/backends/chat-completions/generate';
const finished = reason => ({choices:[{index:0, finish_reason:reason, message:{content:'{}'}}]});
const options = payload => ({method:'POST', body:JSON.stringify(payload)});
function setup(t, fetch) {
    const win = {location:new URL('http://localhost:8000/'), fetch};
    function begin() {
        const task = createCompletionWatch(win).begin();
        t.after(() => task.close());
        return task;
    }
    return {win, begin};
}

test('非流式截断即使正文为完整 JSON 也识别。原响应、请求其他字段、参数和调用上下文保留', async t => {
    const response = Response.json(finished('length')), promised = Promise.resolve(response);
    let received;
    const original = function (...args) { assert.equal(this, win); received = args; return promised; };
    const {win, begin} = setup(t, original);
    const task = begin(), payload = {messages:[{content:'原文'}], n:1, model:'demo'};
    assert.equal(win.fetch, original);
    task.tag(payload);
    task.tag(payload);
    const input = new URL(route+'?x=1', win.location);
    const init = {...options(payload), signal:new AbortController().signal, headers:{x:'y'}};
    init.body = init.body.replace('"n":1', '"n":9007199254740993');
    const wire = win.fetch(input, init);
    assert.equal(wire, promised);
    assert.equal(received[0], input);
    assert.equal(received[1].body, '{"messages":[{"content":"原文"}],"n":9007199254740993,"model":"demo"}');
    assert.equal(received[1].signal, init.signal);
    assert.equal(received[1].headers, init.headers);
    assert.deepEqual(await (await wire).json(), finished('length'));
    assert.equal(await task.truncated(), true);
    task.close();
    task.close();
    assert.equal(win.fetch, original);
    assert.deepEqual(Object.keys(payload), ['messages','n','model']);
});

test('并发请求按各自标记认领，倒序返回不会串到另一轮；未标记请求保持原样', async t => {
    const requests = [];
    const original = (url, init) => new Promise(resolve => requests.push({resolve, url, init}));
    const {win, begin} = setup(t, original);
    const a=begin(), b=begin(), pa={}, pb={};
    a.tag(pa); b.tag(pb);
    const other = options({messages:[]});
    const p=win.fetch(route,options(pa)), q=win.fetch(route,options(pb)), r=win.fetch(route,other);
    assert.equal(requests[0].init.body,'{}');
    assert.equal(requests[1].init.body,'{}');
    assert.equal(requests[2].init,other);
    requests[2].resolve(Response.json(finished('length')));
    requests[1].resolve(Response.json(finished('stop')));
    await Promise.all([q,r]);
    assert.equal(await b.truncated(),false);
    b.close();
    assert.notEqual(win.fetch,original);
    requests[0].resolve(Response.json(finished('length')));
    await p;
    assert.equal(await a.truncated(),true);
    a.close();
    assert.equal(win.fetch,original);
});

test('仅拦截同源指定端点的本次顶层标记；嵌套、异源、旁路和普通请求不改动', async t => {
    let actual;
    const {win, begin}=setup(t,(...args)=>{actual=args;return Response.json(finished('length'));});
    const task=begin(), payload={};
    task.tag(payload);
    for(const args of [
        ['https://example.org'+route,options(payload)],
        [route+'/other',options(payload)],
        [route,options({nested:payload})],
        [route,options({__s8_local_completion_watch:'other'})],
        [route,{method:'POST',body:'__s8_local_completion_watch'}],
        [new Request(new URL(route,win.location),options({demo:1}))]
    ]) {
        await win.fetch(...args);
        assert.equal(actual.length,args.length);
        for (let i=0;i<args.length;i++) assert.equal(actual[i],args[i]);
    }
    assert.equal(await task.truncated(),false);
});

test('流式跨分块、跨中文字符、CRLF、多行 data，识别最后一块长度原因，主消费者读到原文', async t => {
    const sse=': ping\r\n\r\nevent: message\r\ndata: {"choices":[{"delta":{"content":"正文"}}]}\r\n\r\n'+
        'data: {"choices":\r\ndata: [{"finish_reason":"length"}]}\r\n\r\ndata: [DONE]\r\n\r\n';
    const stream=new ReadableStream({start(c){
        for(const byte of new TextEncoder().encode(sse))c.enqueue(Uint8Array.of(byte));
        c.close();
    }});
    const {win,begin}=setup(t,()=>Promise.resolve(new Response(stream,{headers:{'content-type':'application/json'}})));
    const task=begin(),payload={};
    task.tag(payload);payload.additional=true;
    const res=await win.fetch(route,options(payload));
    assert.equal(await res.text(),sse);
    assert.equal(await task.truncated(),true);
});

test('只检查实际选中回复与明确的结束字段，正文、其他候选、安全拒绝不误判', async t => {
    let reply;
    const {win,begin}=setup(t,()=>Response.json(reply));
    for(const [value,expected] of [
        [finished('stop'),false], [finished('content_filter'),false], [finished('tool_calls'),false],
        [{choices:[{index:1,finish_reason:'length'}]},false],
        [{choices:[{index:1,finish_reason:'length'},{index:0,finish_reason:'stop'}]},false],
        [{choices:[{message:{content:'finish_reason: length'}}]},false],
        [{candidates:[{finishReason:'MAX_TOKENS'}]},true],
        [{stop_reason:'max_tokens'},true], [{delta:{stop_reason:'max_tokens'}},true],
        [{response:{incomplete_details:{reason:'max_output_tokens'}}},true],
        [{incomplete_details:{reason:'content_filter'}},false]
    ]) {
        reply=value;
        const task=begin(),payload={messages:[]};
        task.tag(payload);
        await win.fetch(route,options(payload));
        assert.equal(await task.truncated(),expected,JSON.stringify(reply));
        task.close();
    }
});

test('未关闭的 SSE 在 [DONE] 后立即完成，观察副本取消不影响宿主',async t=>{
    let streamController;
    const stream=new ReadableStream({start(c){streamController=c;c.enqueue(new TextEncoder().encode('data: [DONE]\n\n'));}});
    const {win,begin}=setup(t,()=>new Response(stream));
    const task=begin(),payload={};
    task.tag(payload);
    const response=await win.fetch(route,options(payload));
    const start=Date.now();
    assert.equal(await task.truncated(),false);
    assert.ok(Date.now()-start<1000);
    task.close();streamController.close();
    assert.equal(await response.text(),'data: [DONE]\n\n');
});

test('取消时解除等待和本地标记，后装的第三方包装保持原样，迟到的回复不进入下一轮',async t=>{
    let resolve;
    const {win,begin}=setup(t,()=>new Promise(r=>{resolve=r;}));
    const task=begin(),payload={};
    task.tag(payload);
    Object.freeze(payload);
    const pending=win.fetch(route,options(payload)), checking=task.truncated();
    const wrapped=win.fetch, later=(...args)=>wrapped(...args);
    win.fetch=later;
    task.close();
    assert.equal(await checking,false);
    assert.equal(JSON.stringify(payload),'{}');
    assert.equal(win.fetch,later);
    resolve(Response.json(finished('length')));
    await pending;
    const next=begin(),p={};
    next.tag(p);
    const fresh=win.fetch(route,options(p));
    resolve(Response.json(finished('stop')));
    await fresh;
    assert.equal(await next.truncated(),false);
    next.close();
    assert.equal(win.fetch,later);
});

test('失败保持原始网络异常，观察分支本身不产生未处理 rejection',async t=>{
    const err=new Error('network unavailable');
    const {win,begin}=setup(t,()=>Promise.reject(err));
    const task=begin(),payload={};
    task.tag(payload);
    await assert.rejects(win.fetch(route,options(payload)),e=>e===err);
    assert.equal(await task.truncated(),false);
});

test('发出前 fetch 被替换时不泄露本地标记，清理不覆盖新包装',async t=>{
    const {win,begin}=setup(t,()=>{ throw Error('unexpected call'); });
    const task=begin(),payload={messages:[]};
    task.tag(payload);
    const replacement=(_url,init)=>init.body;
    win.fetch=replacement;
    assert.equal(win.fetch(route,options(payload)),'{"messages":[]}');
    assert.equal(await task.truncated(),false);
    task.close();
    assert.equal(win.fetch,replacement);
});

test('两个观察器不能认领同一请求，测试失败后仍能恢复',async t=>{
    const original=()=>Response.json(finished('stop'));
    const {win,begin}=setup(t,original);
    const a=begin(),b=begin(),payload={};
    a.tag(payload);
    assert.throws(()=>b.tag(payload),/冲突/);
    a.close();
    b.tag(payload);
    await win.fetch(route,options(payload));
    assert.equal(await b.truncated(),false);
    b.close();
    assert.equal(win.fetch,original);
});

test('SSE 遇到 EOF 仍核对未带结尾换行的最后事件',async t=>{
    const {win,begin}=setup(t,()=>new Response('data: {"delta":{"stop_reason":"max_tokens"}}'));
    const task=begin(),payload={};
    task.tag(payload);
    await win.fetch(route,options(payload));
    assert.equal(await task.truncated(),true);
});

test('没有结束帧且连接悬挂时，等待有限，清理后原流仍可消费',async t=>{
    let source;
    const {win,begin}=setup(t,()=>new Response(new ReadableStream({start(c){source=c;}})));
    const task=begin(),payload={};
    task.tag(payload);
    const response=await win.fetch(route,options(payload));
    try {
        assert.equal(await task.truncated(),false);
        task.close();
    } finally {
        source.close();
    }
    assert.equal(await response.text(),'');
});
