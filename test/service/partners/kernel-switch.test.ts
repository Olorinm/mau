import { afterEach, expect, it, vi } from "vitest";
import * as probes from "../../../src/cli/preflight.js";
import { alice } from "../../fixtures/mau.js";
import { partnersFixture } from "../../fixtures/partners.js";

const cleanup: Array<() => unknown> = [];
afterEach(async () => {
  for (const close of cleanup.splice(0).reverse()) await close();
  vi.unstubAllGlobals(); vi.restoreAllMocks();
});
async function setup() {
  const f = await partnersFixture(cleanup, {
    runtimes: { claude:{ kernel:"claude" }, agy:{kernel:"agy",permissionModes:["bypass"]}, personal:{permissionModes:["bypass"]} },
    profile:{otherKernels:[{kernel:"claude",runtimeId:"claude"},{kernel:"agy",runtimeId:"agy"}]},
  });
  const id = f.agent.id, change = (kernel:string, agent=id) => f.api("/agents/"+agent+"/kernel",{kernel});
  expect((await change("agy")).data.error).toBe("kernel_switch_native_only");
  // Provision with the fixture provider, then use native admission against the scripted Host.
  const { options } = f.mau.environments, previous = options.execution;
  cleanup.push(() => { options.execution = previous; });
  options.execution = "native";
  vi.spyOn(probes, "installedKernels").mockResolvedValue({commands:{claude:"/claude",agy:"/agy",codex:"/codex"}} as never);
  const login = vi.spyOn(probes, "probeLogin").mockResolvedValue("authenticated");
  return {f,id,change,login};
}
it("refuses active work and signed-out targets, resets old defaults, and preserves history on a new runtime",async()=>{
  const {f,id,change,login}=await setup();
  expect((await f.api("/agents/"+id,{permissionMode:"bypass"},"alice",undefined,"PATCH")).status).toBe(200);
  const end = f.hold();
  await f.say(id,"first");
  const turn = await f.turnOf(id);
  expect((await change("claude")).data.error).toBe("kernel_switch_busy");
  end(turn,"retained");
  await f.until(async()=> (await f.answers(id)).includes("retained"),"reply");
  login.mockResolvedValueOnce("unauthenticated");
  expect((await change("claude")).data.error).toBe("environment_kernel_not_ready");
  const work = (await f.service.runtime(id)).extension!.sessions!;
  work.setDefaultSettings({model:"large",effort:"high",fastMode:true,serviceTier:"fast"});
  expect(await change("claude")).toMatchObject({status:200,data:{permissionReset:true,kernel:"claude",permissionMode:"default"}});
  expect((await f.service.runtime(id)).extension!.sessions!.defaultSettings()).toEqual({});
  expect(await f.answers(id)).toContain("retained");
  f.respond(async()=>"next");
  await f.say(id,"second");
  const next=await f.turnOf(id,1);
  expect(next.body.runtimeId).toBe("claude");
  expect(next.body.sessionId).not.toBe(turn.body.sessionId);
},30000);
it("isolates holder and shared choices, retains variants and locks out competing permission changes",async()=>{
  const {f,id,change,login}=await setup();
  const other=await f.service.create(alice,"Other");
  await f.mau.environments.beginShared(alice,other.id,id);
  await f.mau.environments.setPermissionMode(alice,id,"bypass");
  let proceed!:()=>void;
  login.mockImplementationOnce(()=>new Promise(resolve=>{proceed=()=>resolve("authenticated");}));
  const switching=change("agy");
  await f.until(()=>proceed,"probe");
  await expect(f.mau.environments.setPermissionMode(alice,other.id,"default")).rejects.toThrow("permission_change_in_progress");
  proceed();
  expect(await switching).toMatchObject({status:200,data:{permissionReset:false,permissionMode:"bypass"}});
  expect(f.mau.environments.kernel(other.id)).toBe("codex");
  expect((await change("claude",other.id)).status).toBe(200);
  expect(f.mau.environments.kernel(other.id)).toBe("claude");
  expect(f.mau.environments.kernel(id)).toBe("agy");
  await f.mau.environments.setPermissionMode(alice,id,"default");
  expect(f.mau.router.connections.configuration(f.agent)?.host?.runtimeId).toBe("agy");
},30000);
it("uses the new runtime for old topics without dropping their messages or the starter seat",async()=>{
  const {f,id,change}=await setup();
  f.respond(async()=>"prior answer");
  const topic = await f.mau.partners.open(alice,id,"A prior question","prior");
  const old = await f.turnOf(id);
  const history = async() => (await f.thread(id,topic.id)).filter(e=>e.kind==="message").map(e=>e.text);
  await f.until(async()=>(await history()).includes("prior answer"),"source");
  f.store(store=>store.set("starter_teams",alice,{id:"team",profileId:"cloud",complete:true,
    members:{leader:{id,kernel:"codex",ready:true,model:"old",fallback:true}}}));
  expect((await change("claude")).status).toBe(200);
  expect((await f.api("/onboarding")).data.members.leader).toEqual({id,kernel:"claude",ready:true});
  f.respond(async()=>"new answer");
  expect((await f.reply(id,topic.id,"New question","new-context")).status).toBeLessThan(300);
  const next=await f.turnOf(id,1);
  expect(next.body.runtimeId).toBe("claude");
  expect(next.body.sessionId).not.toBe(old.body.sessionId);
  await f.until(async()=>(await history()).includes("new answer"),"response");
  expect(await history()).toEqual(expect.arrayContaining([expect.stringContaining("A prior question"),"prior answer","New question","new answer"]));
},30000);
it("refuses a scheduled run, queued delegation and outstanding connector approval",async()=>{
  const {f,id,change}=await setup();
  const rejected = async()=>expect((await change("claude")).data.error).toBe("kernel_switch_busy");
  const rules = vi.spyOn(f.mau.proactive,"list").mockReturnValue([{agentId:id,activeRun:"running"}] as never);
  await rejected();
  rules.mockRestore();
  f.store(store=>store.set("partner_messages","queued",{status:"queued",owner:alice,from:{agentId:id},to:{agentId:"other"}}));
  await rejected();
  f.store(store=>store.delete("partner_messages","queued"));
  f.store(store=>store.set("connector_approvals","pending",{status:"pending",agentId:id}));
  await rejected();
  expect(f.mau.environments.kernel(id)).toBe("codex");
},30000);

it.each(["pi", "hermes", "opencode"])("checks %s credentials again before switching a native partner", async kernel => {
  const f = await partnersFixture(cleanup, {
    runtimes: { [kernel]: { kernel } },
    profile: { otherKernels: [{kernel, runtimeId:kernel}] },
  });
  const { options } = f.mau.environments, previous = options.execution;
  cleanup.push(() => { options.execution = previous; });
  options.execution = "native";
  vi.spyOn(probes, "installedKernels").mockResolvedValue({commands:{[kernel]:"/local/" + kernel}} as never);
  const probe = vi.spyOn(probes, "probeLogin").mockResolvedValueOnce("unauthenticated").mockResolvedValue("authenticated");
  const change = () => f.api("/agents/" + f.agent.id + "/kernel", {kernel});
  expect((await change()).data.error).toBe("environment_kernel_not_ready");
  expect(f.mau.environments.kernel(f.agent.id)).toBe("codex");
  expect(await change()).toMatchObject({status:200, data:{kernel}});
  expect(probe).toHaveBeenCalledWith(kernel, "/local/" + kernel);
  expect(f.mau.environments.kernel(f.agent.id)).toBe(kernel);
}, 30000);
