import { test } from "node:test";
import assert from "node:assert/strict";
import { createHash, createCipheriv, randomBytes } from "node:crypto";
import { readFile } from "node:fs/promises";
import { stripTypeScriptTypes } from "node:module";
import { DatabaseSync } from "node:sqlite";
import { idleWindow, schedule, traffic, maySleep, eventEnvelope, needsStart } from "../src/demand.mjs";

const data = text => "data:text/javascript;base64,"+Buffer.from(text).toString("base64");
const compile = async name => stripTypeScriptTypes(await readFile(new URL("../src/"+name,import.meta.url),"utf8"),{mode:"transform"});
const {Mau} = await import(data((await compile("index.ts"))
  .replace('"cloudflare:workers"',JSON.stringify(data("export class DurableObject { constructor(ctx,env){this.ctx=ctx;this.env=env;} } export class WorkerEntrypoint {}")))
  .replace('"./replica-owner.js"',JSON.stringify(data(await compile("replica-owner.ts"))))
  .replace('"./policy.mjs"',JSON.stringify(new URL("../src/policy.mjs",import.meta.url).href))
  .replace('"./feishu-socket.mjs"',JSON.stringify(new URL("../src/feishu-socket.mjs",import.meta.url).href))
  .replace('"./demand.mjs"',JSON.stringify(new URL("../src/demand.mjs",import.meta.url).href))));
const request = (path, init={}) => new Request("https://mau.test"+path,init);
const access={"Cf-Access-Jwt-Assertion":"edge-admitted"};
const secret = {FEISHU_APP_ID:"app",FEISHU_VERIFICATION_TOKEN:"token",FEISHU_ENCRYPT_KEY:"fixture"};
function event(extra={},skew=0,verify=false) {
  const key = secret.FEISHU_ENCRYPT_KEY;
  const value = verify ? {type:"url_verification",challenge:"challenge",token:"token"} :
    {header:{app_id:"app",token:"token",event_type:"im.message.receive_v1",event_id:"abc",...extra},event:{message:{}}};
  const iv=randomBytes(16), cipher=createCipheriv("aes-256-cbc",createHash("sha256").update(key).digest(),iv);
  const body=JSON.stringify({encrypt:Buffer.concat([iv,cipher.update(JSON.stringify(value)),cipher.final()]).toString("base64")});
  const timestamp=String(Math.floor(Date.now()/1000)+skew);
  const headers={"Content-Length":String(Buffer.byteLength(body)),"X-Lark-Request-Timestamp":timestamp,"X-Lark-Request-Nonce":"test",
    "X-Lark-Signature":createHash("sha256").update(timestamp+"test"+key+body).digest("hex")};
  return request("/_mau/feishu-events",{method:"POST",headers,body});
}

function instance(env={}) {
  const db = new DatabaseSync(":memory:"), state=new Map();
  const sql={exec(q,...args) {const rows=db.prepare(q).all(...args);return {toArray:()=>rows,one:()=>rows[0]};}};
  let alarm=null;
  const storage={sql,async delete(k){return state.delete(k);},async get(k){return state.get(k);},async put(k,v){
    if(typeof k==="string")state.set(k,v);else for(const [a,b] of Object.entries(k))state.set(a,b);
  },async getAlarm(){return alarm;},async setAlarm(at){alarm=at;}};
  const app={busy:false,next:0,revision:"initial"};
  const counters={starts:0,stops:0,events:0,exports:0,writes:0,fail:false,exportFails:false};
  let exit, exited;
  const container={running:false,images:{mau:"image"},async setInactivityTimeout(){},async interceptOutboundHttp(){},
    start(){this.running=true;counters.starts++;exited=new Promise(resolve=>{exit=resolve;});},
    monitor(){return exited;},signal(){counters.stops++;this.running=false;exit();},
    getTcpPort(port){return {fetch:async(url,init)=>{
      if(port===8791) {
        if (url.endsWith("/event")){counters.events++;return new Response("",{status:counters.fail?503:200});}
        return Response.json(app);
      }
      if (url instanceof Request && url.method==="POST") counters.writes++;
      return new Response("ok");
    }};},
    async exec(args){counters.command=args;counters.exports++;return {output:async()=>({exitCode:counters.exportFails?1:0,
      stdout:Buffer.from(JSON.stringify({event:"backup_success",digest:"a".repeat(64)}))})};}};
  const ctx={container,storage,exports:{StateControl:()=>({})},blockConcurrencyWhile:fn=>fn(),waitUntil(){}};
  const worker=new Mau(ctx,{RUN:"true",IDLE_MINUTES:"10",...secret,STATE_REPLICA:{get:async()=>null},...env});
  return {worker,state,container,counters,app,db,tick:()=>{alarm=null;return worker.alarm();},alarm:()=>alarm};
}

test("zero idle compute and no polling or health wake",async()=>{
  assert.equal(idleWindow("10"),600000);
  assert.throws(()=>idleWindow("-1"));
  assert.equal(schedule(100,0,0,false,false,false,false),null);
  assert.equal(needsStart(100,300,0,false),false);
  assert.equal(needsStart(300,300,0,false),true);
  for(const path of ["/version.json","/_agent-router/v1/web/socket-tickets","/_mau/v1/partners","/_agent-router/v1/web/socket"]) {
    assert.equal(traffic(request(path)), "passive");
  }
  assert.equal(maySleep(10,9,1,false,{busy:false,next:0}),false);
  const f=instance();
  await f.tick();
  for(const path of ["/health/live","/version.json","/_mau/v1/partners","/assets/app.js"]) await f.worker.fetch(request(path));
  assert.equal((await f.worker.fetch(request("/"))).status,403);
  assert.equal(f.counters.starts,0);
  const off=instance({RUN:"false"});
  assert.equal((await off.worker.fetch(request("/",{headers:access}))).status,503);
  assert.equal(off.counters.starts,0);
});

test("parallel demand has one boot, no POST replay, stays up while busy, then schedules next work",async()=>{
  const f=instance();
  const answers=await Promise.all([f.worker.fetch(request("/",{headers:access})),
    f.worker.fetch(request("/_agent-router/v1/web/chats/dm/messages",{method:"POST",headers:access,body:"hello"}))]);
  assert.deepEqual(answers.map(x=>x.status),[200,200]);
  assert.equal(f.counters.starts,1);assert.equal(f.counters.writes,1);
  f.state.set("until",0);f.app.busy=true;
  await f.tick();assert.equal(f.counters.stops,0);
  f.app.busy=false;f.app.next=Date.now()+3600000;f.state.set("until",0);
  await f.tick();assert.equal(f.counters.stops,1);
  await f.tick();assert.equal(f.counters.starts,1);
  f.state.set("next",Date.now()-1);await f.tick();assert.equal(f.counters.starts,2);
});

test("failed backup prevents idle stop; a verified revision is not backed up twice",async()=>{
  const f=instance({BACKUP_POLICY:"rolling",BACKUP_HOUR_UTC:"19"});
  await f.worker.fetch(request("/",{headers:access}));
  f.state.set("until",0);f.counters.exportFails=true;await f.tick();
  assert.equal(f.counters.stops,0);assert.equal(f.state.has("archived"),false);
  f.counters.exportFails=false;f.state.set("backupRetryAt",0);await f.tick();
  assert.equal(f.counters.stops,1);assert.equal(f.counters.exports,2);
  await f.worker.fetch(request("/",{headers:access}));f.state.set("until",0);await f.tick();
  assert.equal(f.counters.exports,2);
});

test("Feishu challenge and bad callbacks don't wake; a verified callback is durable, retried, deduplicated",async()=>{
  const f=instance();
  assert.deepEqual(await (await f.worker.fetch(event({},0,true))).json(),{challenge:"challenge"});
  for(const bad of [event({app_id:"bad"}),event({token:"bad"}),event({},-600),event({event_type:"other"})])
    assert.equal((await f.worker.fetch(bad)).status,403);
  const tampered=event();tampered.headers.set("X-Lark-Signature","0".repeat(64));
  await assert.rejects(eventEnvelope(tampered,secret));
  await f.tick();assert.equal(f.counters.starts,0);
  assert.equal((await f.worker.fetch(event())).status,200);
  assert.equal((await f.worker.fetch(event())).status,200);
  f.counters.fail=true;await f.tick();
  assert.equal(f.db.prepare("SELECT count(payload) AS n FROM events").get().n,1);
  f.counters.fail=false;await f.tick();
  assert.equal(f.db.prepare("SELECT count(payload) AS n FROM events").get().n,0);
  await f.worker.fetch(event());await f.tick();assert.equal(f.counters.events,2);
});

for (const mode of ["always-on", "on-demand"]) for (const policy of ["daily", "rolling"]) {
  test(`${mode} respects the independent ${policy} backup policy`, async () => {
    const f = instance({ IDLE_MINUTES: mode === "on-demand" ? "10" : undefined,
      BACKUP_POLICY: policy, BACKUP_HOUR_UTC: "0", FEISHU_APP_ID: undefined });
    await f.tick();
    if (mode === "on-demand" && policy === "rolling") {
      assert.equal(f.counters.starts, 0);
      await f.worker.fetch(request("/", { headers:access }));
    }
    f.state.set("until", 0);
    await f.tick();
    assert.equal(f.counters.exports, 1);
    assert.equal(f.counters.command.includes("--rolling"), policy === "rolling");
    assert.equal(f.container.running, mode === "always-on");
    if (mode === "on-demand" && policy === "daily") assert.ok(f.alarm() > Date.now());
    if (policy === "rolling") {
      const health = await f.worker.fetch(request("/health/live"));
      assert.equal(health.headers.get("X-Mau-Backup"), "unchanged");
    }
    await f.tick();
    assert.equal(f.counters.exports, 1);
    assert.equal(f.counters.starts, 1);
  });
}

test("a resident deployment discovers scheduled work once before its first sleep", async () => {
  const f = instance();
  f.state.set("served", true);
  f.app.next = Date.now() + 24 * 3600000;
  await f.tick();
  assert.equal(f.counters.starts, 1);
  assert.equal(f.state.get("next"), f.app.next);
  f.state.set("until", 0);
  await f.tick();
  await f.tick();
  assert.equal(f.counters.stops, 1);
  assert.equal(f.counters.starts, 1);
  assert.equal(f.alarm(), f.app.next);
});

test("Host Link enrollment reaches Router while awake and cannot wake the service", async () => {
  const f = instance();
  const enroll = () => f.worker.fetch(request("/_agent-router/v1/host-links/enroll", { method: "POST" }));
  assert.equal((await enroll()).status, 503);
  assert.equal(f.counters.starts, 0);
  await f.worker.fetch(request("/", {headers: access}));
  assert.equal((await enroll()).status, 200);
  assert.equal(f.counters.writes, 1);
});
