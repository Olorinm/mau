import { expect, it } from "vitest";
import { once } from "node:events";
import type { AddressInfo } from "node:net";
import { activity, demandServer } from "../../../src/cloud-demand.js";

function fixture() {
  const state = {incoming:"done",sending:"accepted",status:"sleeping",transport:true, active:false,
    approvals:0,phase:"finished",events:0};
  const runtime = {
    store:{runs:{active:(phases:string[]) => phases.includes(state.phase)}},
    extension:{communication:{status:()=>({connections:[{kind:"feishu"}],inbox:[{state:state.incoming}],outbox:[{state:state.sending}]})}}
  };
  const next = Date.now()+3600000;
  const mau = {
    proactive:{store:{entries:()=>[{value:{id:"r",nextAt:new Date(next).toISOString(),status:"active",activeRun:state.active}}],
      entriesByStatus:()=>[]}},
    partners:{list:()=>[{id:"a",status:state.status,waiting:{approvals:state.approvals}}]},
    environments:{summary:()=>({state:state.status})},
    router:{service:{agents:()=>[{owner:"o",id:"a"}],runtime:async()=>runtime},
      feishuEvents:{ready:()=>state.transport,accept:async()=>{state.events++;}}}
  } as unknown as Parameters<typeof activity>[0];
  return {state,mau,next};
}
it("idle decision includes unfinished turns, active sandboxes, callbacks, approvals, sends and jobs",async()=>{
  const {state,mau,next}=fixture();
  const initial=await activity(mau,"app");
  expect(initial).toMatchObject({busy:false,next});
  for(const part of [{phase:"submitting"},{phase:"unknown"},{status:"ready"},{transport:false},{active:true},
    {approvals:1},{sending:"submitting"},{incoming:"received"},{phase:"running"}]) {
    const previous={...state};Object.assign(state,part);
    expect((await activity(mau,"app")).busy).toBe(true);
    Object.assign(state,previous);
  }
  expect(await activity(mau,"app")).toEqual(initial);
});
it("the internal control listener authenticates the boot and the selected app",async()=>{
  const {state,mau}=fixture();
  const control=demandServer(mau,"local-test","app");
  control.listen(0,"127.0.0.1");await once(control,"listening");
  try {
    const host="http://127.0.0.1:"+(control.address() as AddressInfo).port;
    expect((await fetch(host+"/activity")).status).toBe(403);
    const headers={Authorization:"Bearer local-test"};
    expect((await fetch(host+"/activity",{headers})).status).toBe(200);
    const callback=(app:string)=>fetch(host+"/event",{method:"POST",headers,body:JSON.stringify({app,type:"im.message.receive_v1",event:{}})});
    expect((await callback("other")).ok).toBe(false);
    expect(state.events).toBe(0);
    expect((await callback("app")).ok).toBe(true);
    expect(state.events).toBe(1);
  } finally { control.closeAllConnections();control.close(); }
});
