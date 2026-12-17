#!/usr/bin/env node
// Local only. Stream the bounded daily files, including an incomplete final line after a crash.
import { createReadStream } from "node:fs";
import { readdir } from "node:fs/promises";
import { createInterface } from "node:readline";
import { join, resolve } from "node:path";
import { homedir } from "node:os";
import { pathToFileURL } from "node:url";

export function distribution(values) {
  if (!values.length) return "无样本";
  const sorted = [...values].sort((a,b) => a-b);
  const at = p => sorted[Math.ceil(sorted.length*p)-1];
  return `n=${sorted.length}  P50 ${at(.5)}ms  P95 ${at(.95)}ms`;
}

export async function report(dir, since = 0) {
  const files = await readdir(dir, { withFileTypes: true }).catch(e => {
    if (e.code !== "ENOENT") throw e;
    return [];
  });
  const groups = new Map(), friction = new Map(), partners = new Map(), sources = new Map();
  const actions = new Map(), unused = new Map(), dwell = new Map(), destinations = new Map();
  const attempts = new Map(), recovered = new Map();
  const delays = [], paints = [], switches = [];
  let malformed = 0, rows = 0, active = 0, navs = 0;
  const add = (map, key, n = 1) => map.set(key, (map.get(key) ?? 0) + n);
  for (const file of files.filter(f => f.isFile() && /^\d{4}-\d\d-\d\d\.jsonl$/.test(f.name)).map(f => f.name).sort()) {
    const lines = createInterface({ input:createReadStream(join(dir,file)), crlfDelay:Infinity });
    for await (const line of lines) {
      let r;
      try { r = JSON.parse(line); } catch { malformed++; continue; }
      if (r?.v !== 1 || typeof r.ev !== "string" || !Number.isFinite(r.ts)) { malformed++; continue; }
      if (r.ts < since) continue;
      if (r.incident) {
        const id = r.incident;
        if (!groups.has(id)) groups.set(id, []);
        groups.get(id).push(r);
        if (!r.ctx && r.ev !== "manual_mark") add(friction, [r.ev,r.area,r.target].filter(Boolean).join(" / "));
      }
      if (r.ctx) continue;
      rows++;
      if (r.step === "fallback" || r.step === "replay") {
        if (r.ev === "click_recovered") add(attempts,r.step);
        if (r.ev === "recovery_open") add(recovered,r.step);
      }
      if (r.ev === "nav_click") {
        if (Number.isFinite(r.input_delay_ms)) delays.push(r.input_delay_ms);
        if (Number.isFinite(r.paint_ms)) {
          paints.push(r.paint_ms);
          if (r.page_changed && !r.superseded) switches.push(r.paint_ms);
        }
      }
      if (r.ev === "nav_switch") {
        navs++;
        add(sources,r.source);
        if (destinations.has(r.page)) add(dwell,destinations.get(r.page),r.prev_dwell_ms || 0);
        destinations.set(r.page,r.dest);
      }
      if (r.ev === "app_visibility") active += r.active_ms || 0;
      if (r.ev === "msg_send") add(partners,r.agent_name ?? r.agent ?? r.chat_kind);
      if (r.ev === "feature_action") {
        const key = [r.action,r.menu_kind,r.kind,r.decision].filter(Boolean).join("/");
        add(actions,key);
        if (r.used === false) add(unused,key);
        if (r.used === true) add(unused,key,0);
      }
    }
  }
  const list = (m, fmt = (_,n) => n) => [...m].sort((a,b)=>b[1]-a[1]).map(([k,n])=>k+" "+fmt(k,n)).join("，") || "暂无";
  const seconds = n => (n/1000).toFixed(1)+"s";
  const result = [`本机诊断  ${rows} 条记录  ${groups.size} 组现场  跳过损坏行 ${malformed}`,
    "点击自愈触发  "+list(attempts), "已确认打开  "+list(recovered),
    "点击输入延迟  "+distribution(delays), "点击后首帧  "+distribution(paints), "切页点击后首帧  "+distribution(switches),
    "高发信号  "+list(friction), "按伙伴发送  "+list(partners),
    "切换入口  "+list(sources,(_,n)=>n+" ("+Math.round(n*100/navs)+"%)"),
    "已结束停留  "+list(dwell,(_,n)=>seconds(n)), "前台活跃  "+seconds(active),
    "功能次数与未使用率  "+list(actions,(k,n)=>unused.has(k) ? n+" (未使用 "+Math.round(unused.get(k)*100/n)+"%)" : n)];
  for (const [id, events] of [...groups].reverse()) {
    const cause = events.find(r=>!r.ctx);
    const base = cause?.ts ?? events[0].ts;
    result.push("\n"+new Date(base).toLocaleString()+"  "+(cause?.ev ?? "仅上下文")+"  "+id);
    for (const r of events.sort((a,b)=>a.ts-b.ts)) {
      const keys = ["ix","step","input_source","input_context","editable_focus","event_ts","button","buttons",
        "down_event","down_start_ms","down_us","down_input_source","down_input_context",
        "up_event","up_start_ms","up_us","up_input_source","up_input_context","replay_event","replay_us","area","target","down","up","click","up_top_els","down_connected","moved","move_px","scroll_delta_px",
        "was_current","open_called","page_changed","selected_changed","has_focus","is_key_window","ms_since_last_wheel","event_lag_ms",
        "input_delay_ms","paint_ms","gap_ms","previous_ix","dest","source","action","state","code","status"];
      result.push(`  ${r.ts-base}ms ${r.src} ${r.ev} `+keys.filter(k=>r[k]!=null).map(k=>k+"="+r[k]).join(" "));
    }
  }
  return result.join("\n");
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  const dir = process.argv[2] || join(homedir(),".config/mau/native/telemetry");
  const hours = Number(process.argv[3] || 0);
  console.log(await report(dir, hours > 0 ? Date.now()-hours*3600000 : 0));
}
