import test from "node:test";
import assert from "node:assert/strict";
import { decodeFrame, encodeFrame, ack, ping, Fragments } from "../src/feishu-socket.mjs";

test("Feishu control heartbeat, data frame and receipt preserve the full identifiers",()=>{
  assert.equal(Buffer.from(ping(3)).toString("hex"),"08001000180320002a0c0a0474797065120470696e67");
  const frame = {seq:9007199254740995n,log:123456789012345677n,method:1,service:42,
    headers:{message_id:"msg",type:"event",sum:"1",seq:"0"},payload:new TextEncoder().encode('{"key":"测试"}')};
  const decoded=decodeFrame(encodeFrame(frame));
  assert.equal(decoded.log,frame.log);
  assert.deepEqual(new Fragments().merge(decoded),{key:"测试"});
  for(const ok of [true,false]){
    const reply=decodeFrame(ack(decoded,ok,42));
    assert.equal(reply.seq,frame.seq);
    assert.equal(reply.headers.message_id,"msg");
    assert.deepEqual(JSON.parse(new TextDecoder().decode(reply.payload)),{code:ok?200:500});
  }
});
test("fragment boundaries, retries and malformed payloads",()=>{
  const pieces=new Fragments(),part=(seq,raw)=>({headers:{message_id:"x",sum:"2",seq},payload:new TextEncoder().encode(raw)});
  assert.equal(pieces.merge(part("1","true}")),null);
  assert.equal(pieces.merge(part("1","true}")),null);
  assert.deepEqual(pieces.merge(part("0",'{"ok":')),{ok:true});
  assert.throws(()=>pieces.merge(part("2","bad")),/invalid_fragment/);
  assert.throws(()=>decodeFrame(new Uint8Array([42,100,3])),/truncated/);
});
