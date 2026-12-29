import { it, expect } from "vitest";
import { mkdtemp, writeFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { bucket, partner, ring } from "../../web/src/telemetry";
import { classify } from "../../web/src/interaction-diagnostics";
import { report, distribution } from "../../scripts/telemetry-report.mjs";

it("keeps exactly the last 50 samples in time order, including after reset", () => {
  const h = ring<number>();
  for (let i=0;i<123;i++) h.push(i);
  expect(h.values()).toEqual(Array.from({length:50}, (_,i) => i+73));
  h.clear();
  h.push(1);
  expect(h.values()).toEqual([1]);
});

it("separates a missed press from drags, scrolling, superseded navigation and re-selection", () => {
  const down = {move_px:12,scroll_delta_px:0,clicked:false};
  expect(classify(down)).toEqual(["press_without_click"]);
  for (const change of [{move_px:13},{scroll_delta_px:-1},{cancelled:true}]) expect(classify({...down,...change})).toEqual([]);
  const up = {clicked:true,open_called:true,page_changed:false};
  expect(classify(up)).toEqual(["click_no_change"]);
  expect(classify({...up,was_current:true})).toEqual([]);
  expect(classify({...up,superseded:true})).toEqual([]);
  expect(classify({...up,page_changed:true,paint_ms:150,input_delay_ms:80})).toEqual([]);
  expect(classify({...up,page_changed:true,input_delay_ms:81})).toEqual(["slow_commit"]);
  expect(classify({...up,page_changed:true,paint_ms:151})).toEqual(["slow_commit"]);
});

it("does not turn user strings or paths into diagnostic metadata", () => {
  expect([0,1,20,21,100,101,500,501].map(bucket)).toEqual(["0","1-20","1-20","21-100","21-100","101-500","101-500","500+"]);
  expect(partner("ag-123","工程师")).toEqual({agent:"ag-123",agent_name:"工程师"});
  expect(JSON.stringify(partner("a?token=private","/home/private"))).toBe("{}");
});

it("links incidents without counting context copies in usage or latency", async () => {
  const dir = await mkdtemp(join(tmpdir(),"mau-telemetry-"));
  try {
    const data = [
      {ev:"nav_click",paint_ms:10,input_delay_ms:2,page_changed:true},
      {ev:"nav_click",paint_ms:900,incident:"abc",ctx:true},
      {ev:"nav_switch",dest:"thread",source:"roster"},
      {ev:"click_recovered",step:"replay"},
      {ev:"click_recovered",step:"fallback"},
      {ev:"recovery_open",step:"fallback"},
      {ev:"recovery_open",step:"fallback",ctx:true},
      {ev:"msg_send",agent_name:"伙伴A"},
      {ev:"msg_send",agent_name:"伙伴A",incident:"abc",ctx:true},
      {ev:"repeat_click",incident:"abc",area:"roster"},
      {ev:"feature_action",action:"menu_close",used:true},
      {ev:"feature_action",action:"menu_close",used:false},
    ];
    await writeFile(join(dir,"2026-12-17.jsonl"),data.map((r,i)=>JSON.stringify({v:1,src:"web",ts:i+1,...r})).join("\n")+'\n{"v":');
    const output = await report(dir);
    for (const part of ["已确认打开  fallback 1","点击自愈触发  replay 1，fallback 1","1 组现场","损坏行 1","P95 10ms","伙伴A 1","repeat_click  abc","未使用 50%","roster 1 (100%)"]) expect(output).toContain(part);
    expect(distribution(Array.from({length:100},(_,i)=>100-i))).toContain("P50 50ms  P95 95ms");
  } finally { await rm(dir,{recursive:true,force:true}); }
});
