import test from 'node:test';
import assert from 'node:assert/strict';
import {decodeExtra,checkEnvelope} from '../reply-integrity.mjs';

const fmt = '格式化输出(v4兼容)';
const op = {op:'replace',path:'/adult_status_v1/records/example/bodyStatus',value:'ok'};
const json = JSON.stringify({analysis:'updated',json_patch:[op]});
const read = (x,f=fmt) => decodeExtra(x,f,'s8');
const invalid = e => !!e.s8ReplyFailure;
const tool = args => ({content:read(json),tool_calls:[{function:{name:'s8',arguments:args}}]});

test('every truncated prefix of a structured response fails, including the last missing brace',()=>{
    for (let i=0;i<json.length;i++) assert.throws(()=>read(json.slice(0,i)),invalid);
    checkEnvelope(read(json),read(json));
});
test('provider length overrides syntactically complete JSON',()=>{
    for (const reason of ['length','MAX_TOKENS','max_output_tokens']) {
        assert.throws(()=>read({choices:[{finish_reason:reason,message:{content:json}}]}),invalid);
    }
    assert.equal(read({choices:[{finish_reason:'stop',message:{content:json}}]}),read(json));
});
test('nested string patch and tool arguments cannot be auto-closed or fall back to text',()=>{
    for (const bad of ['[', JSON.stringify([op]).slice(0,-1),'[{"op":"replace","value":"cut']) {
        assert.throws(()=>read(JSON.stringify({json_patch:bad})),invalid);
        assert.throws(()=>read(tool(JSON.stringify({delta:bad})),'工具调用'),invalid);
        assert.throws(()=>read(tool(bad),'工具调用'),invalid);
    }
});
test('valid tool arguments and empty updates continue to work',()=>{
    for (const delta of [[], '[]', [op], JSON.stringify([op])]) {
        const text=read(tool(JSON.stringify({delta})),'工具调用');
        checkEnvelope(text,text);
    }
    assert.throws(()=>read({...tool('{}'),tool_calls:[...tool('{}').tool_calls,...tool('{}').tool_calls]}),invalid);
});
test('zero, null, false and empty text are valid values, missing value is invalid',()=>{
    for (const value of [0,null,false,'']) checkEnvelope(...Array(2).fill(read(JSON.stringify([{...op,value}]))));
    for(const action of ['add','replace']) assert.throws(()=>read(JSON.stringify([{op:action,path:op.path}])),invalid);
    assert.doesNotThrow(()=>read(JSON.stringify([{op:'remove',path:op.path}])));
});
test('complete outer fences work, embedded backticks survive, broken fences fail',()=>{
    const text=JSON.stringify([{...op,value:'code '+String.fromCharCode(96).repeat(3)+' end'}]);
    assert.equal(read('~~~json\n'+text+'\n~~~'),read(text));
    assert.match(read(text),/ end/);
    assert.throws(()=>read('~~~json\n'+text),invalid);
});
test('chat requires one complete block and one complete JSON array',()=>{
    const q=read(json);
    assert.equal(read(q,'聊天消息'),q);
    checkEnvelope('hello\n'+q,q);
    assert.throws(()=>checkEnvelope(q+'<S8UpdateVariable>',q),invalid);
    assert.throws(()=>checkEnvelope(q+q,q),invalid);
    assert.throws(()=>checkEnvelope(q.slice(0,-1),''),invalid);
    const broken=q.replace(']\n</S8JSONPatch>','\n</S8JSONPatch>');
    assert.throws(()=>checkEnvelope(broken,broken),invalid);
});
test('structured output supports a complete tagged response but never a partial JSON wrapper',()=>{
    const q=read(json);
    assert.equal(read(q,'格式化输出'),q);
    assert.throws(()=>read('{"analysis":"'+q),invalid);
});
test('fenced examples do not shadow the actual update or suppress an error',()=>{
    const q=read(json), example='~~~xml\n'+q+'\n~~~\n';
    checkEnvelope(example+q,q);
    checkEnvelope(example.trim(),q);
    assert.throws(()=>checkEnvelope(example+q+'<S8UpdateVariable>',q),invalid);
});
test('out-of-range numbers must not become null on serialization',()=>{
    assert.throws(()=>read(json.replace('"ok"','{"nested":[1e400]}')),invalid);
    assert.throws(()=>read(tool({delta:[{...op,value:NaN}]}),'工具调用'),invalid);
});
