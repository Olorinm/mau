import { useState } from "react";
import { useQuery } from "@tanstack/react-query";
import { ListRow, PartnerAvatar, SelectMenu, SettingsPage, SettingsSection } from "@olorinm/agent-ui/app";
import { mauApi, type UsageReport, type ModelUsage, type UsageSummary } from "./api/client";
import type { Session } from "./api/session";
import { compact, duration, amount, cacheShare } from "./experience";

type Scope = "mau" | "all";
type Period = "24h" | "7d";

const tools = new Map([
  ["codex-app", "Codex App"],
  ["pi", "Pi"],
  ["claude-code", "Claude Code"],
  ["agy-ide", "AGY IDE"],
  ["agy-cli", "AGY CLI"],
]);

export function Usage({ session, zh }: { session: Session; zh: boolean }) {
  const [period, setPeriod] = useState<Period>("24h");

  const [scope, setScope] = useState<Scope>("mau");
  const report = useQuery({
    queryKey: ["usage", session.owner, period],
    queryFn: () => mauApi(session.token).usage(period, "all"),
    retry: false,
    refetchOnWindowFocus: false,
    refetchOnReconnect: false,
  });
  const menu = (
    <>
      {report.data?.local && <SelectMenu<Scope>
        label={zh ? "用量来源" : "Usage source"}
        value={scope}
        options={[
          { value: "mau", label: zh ? "仅 Mau 团队" : "Mau team only" },
          { value: "all", label: zh ? "全部本机工具" : "All local tools" },
        ]}
        onChange={setScope}
      />}
      <SelectMenu<Period>
        label={zh ? "用量统计范围" : "Time range"}
        value={period}
        options={[
          { value: "24h", label: zh ? "过去 24 小时" : "Past 24 hours" },
          { value: "7d", label: zh ? "近 7 天" : "Past 7 days" },
        ]}
        onChange={setPeriod}
      />
    </>
  );
  return (
    <SettingsPage
      title={zh ? "用量与耗时" : "Usage and time"}
      className="mau-usage"
      hero={<div className="mau-range">{menu}</div>}
    >
      {report.data ? (
        <Summary report={report.data} zh={zh} all={report.data.local && scope === "all"} />
      ) : (
        <p role="status" className="mau-note">
          {report.isError ? (zh ? "暂时无法读取用量" : "Usage unavailable") : zh ? "正在读取用量…" : "Loading usage…"}
        </p>
      )}
    </SettingsPage>
  );
}
function field(u: UsageSummary, name: keyof UsageSummary["known"]) {
  return u.known[name] ? compact(u[name]) : "—";
}
function coverage(u: UsageSummary) {
  return u.pricing.priced + "/" + (u.pricing.priced + u.pricing.unpriced);
}
// The API groups by provider and source. Combine matching model names for display only.
function byModel(rows: ModelUsage[]) {
  const groups = new Map<string, { usage: ModelUsage; providers: Set<string> }>();
  for (const row of rows) {
    const id = row.model?.split("/").at(-1)?.trim() ?? "";
    const name = /^(unknown|null|undefined|—)$/i.test(id) ? "" : id;
    const group = groups.get(name);
    if (!group) {
      groups.set(name, { usage: structuredClone(row), providers: new Set(row.provider ? [row.provider] : []) });
      continue;
    }
    if (row.provider) group.providers.add(row.provider);
    const u = group.usage;
    for (const key of ["input", "output", "cached", "cacheWrite"] as const) {
      u[key] += row[key];
      u.known[key] += row.known[key];
    }
    if (row.pricing.amount != null) u.pricing.amount = (u.pricing.amount ?? 0) + row.pricing.amount;
    u.coverage.partial += row.coverage.partial;
    u.pricing.priced += row.pricing.priced;
    u.pricing.unpriced += row.pricing.unpriced;
  }
  return [...groups].sort(([,a],[,b]) => b.usage.input + b.usage.cached - a.usage.input - a.usage.cached);
}

function UsageRow({ name, u, zh, avatar, providers }: {
  name: string; u: UsageSummary; zh: boolean; avatar?: string; providers?: Set<string>;
}) {
  const status = u.pricing.unpriced > 0 && (
    u.pricing.priced > 0 ? (zh ? "部分计价" : "Partially priced")
    : providers && name ? (u.coverage.partial ? (zh ? "用量不完整" : "Incomplete usage")
      : (zh ? "未匹配公开定价" : "No matching public rate")) : undefined
  );
  const hint = [
    status,
    name,
    providers && ([...providers].join(", ") || (zh ? "未知服务商" : "Unknown provider")),
    (zh ? "缓存读取 " : "Cache read ") + field(u, "cached"),
    (zh ? "缓存写入 " : "Cache write ") + field(u, "cacheWrite"),
    (zh ? "计价 " : "Priced ") + coverage(u),
  ].filter(Boolean).join(" · ");
  return <div title={hint}>
    <ListRow title={name || (zh ? "未记录模型" : "Unrecorded model")}
      subtitle={providers && name ? [[...providers].join(", ") || (zh ? "未知服务商" : "Unknown provider"), status].filter(Boolean).join(" · ") : undefined}
      icon={avatar && <PartnerAvatar seed={avatar} size={20} fallbackName={name} />}
      trailing={<span className="mau-cols mau-value">
        <span>{field(u, "input")}</span><span>{field(u, "output")}</span><span>{amount(u)}</span>
      </span>} />
  </div>;
}

function Summary({ report, zh, all }: { report: UsageReport; zh: boolean; all: boolean }) {
  const { agents, topics, buckets } = report;
  const total = all ? report.total : report.team;
  const external = all ? report.tools.filter(t => t.input || t.output || t.cached || t.cacheWrite || t.pricing.amount) : [];
  const models = byModel([...report.models, ...external.flatMap(t => t.models)]);
  const columns = <span className="mau-cols mau-note">
    <span>{zh ? "输入" : "Input"}</span><span>{zh ? "输出" : "Output"}</span><span>{zh ? "金额" : "Cost"}</span>
  </span>;
  const date = report.priceDate && new Date(report.priceDate).toLocaleDateString(zh ? "zh-CN" : "en-US");
  const known = (["input", "cached", "cacheWrite", "output"] as const).filter(k => total.known[k] > 0);
  const tokens = known.reduce((sum, key) => sum + total[key], 0);
  const measures = [
    {
      label: zh ? "总 Token" : "Total tokens",
      value: known.length ? compact(tokens) : "—",
      hint: [
        (zh ? "未缓存输入 " : "Uncached input ") + field(total, "input"),
        (zh ? "缓存读取 " : "Cache read ") + field(total, "cached"),
        (zh ? "缓存写入 " : "Cache write ") + field(total, "cacheWrite"),
        (zh ? "输出 " : "Output ") + field(total, "output"),
      ].join(" · "),
    },
    {
      label: zh ? "等价 API" : "API equivalent",
      value: amount(total),
      sub: total.pricing.priced && total.pricing.unpriced
        ? (zh ? "部分计价 " : "Partially priced ") + coverage(total) : undefined,
      hint: [
        total.pricing.priced + total.pricing.unpriced > 0 && coverage(total) + (zh ? " 已计价" : " priced"),
        total.coverage.missing > 0 && (zh ? total.coverage.missing + " 轮缺少用量" : total.coverage.missing + " turns missing usage"),
        total.pricing.catalog > 0 && (date ? "models.dev (" + date + ")" : "models.dev"),
      ].filter(Boolean).join(" · "),
    },
    {
      label: zh ? "缓存命中率" : "Cache hit rate",
      value: cacheShare(total),
      hint: (zh ? "读 " : "Read ") + field(total, "cached") + (zh ? " · 写 " : " · Write ") + field(total, "cacheWrite"),
    },
    {
      label: zh ? "运行耗时" : "Run time",
      value: total.turns && total.durationMs != null ? duration(total.durationMs) : "—",
      sub: total.turns + (zh ? " 轮" : " turns"),
      hint: all ? (zh ? "仅 Mau 团队" : "Mau team only") : undefined,
    },
  ];
  const seven = buckets.length === 7;
  const peak = Math.max(1, ...buckets.map((b) => b.input));
  const unit = 10 ** Math.floor(Math.log10(peak));
  const scale = Math.ceil(peak / unit) * unit;
  const empty = <p className="mau-note">{zh ? "暂无数据" : "No data yet"}</p>;
  const title = (name?: string) => name ?? (zh ? "已移除的伙伴" : "Removed partner");
  return (
    <>
      <SettingsSection panel={false}>
        <div className="mau-stats">
          {measures.map(({ label, value, sub, hint }) => (
            <div key={label} title={hint}>
              <span>{label}</span>
              <strong>{value}</strong>
              {sub && <small>{sub}</small>}
            </div>
          ))}
        </div>
      </SettingsSection>
      <SettingsSection
        panel={false}
        title={(all ? "Mau " : "") + (zh ? "输入趋势" : "Input trend")}
        action={<span className="mau-note">{seven ? (zh ? "按自然日" : "Calendar days") : zh ? "按小时" : "Hourly"}</span>}
      >
        <div className="mau-graph">
          {[0, 1, 2].map((n) => (
            <div key={n} className="mau-axis" style={{ bottom: n * 50 + "%" }}>
              <span>{compact(Math.round((n * scale) / 2))}</span>
            </div>
          ))}
          {buckets.map(({ at, input, observed, partial }, i) => {
            const date = new Date(at);
            const label = seven
              ? date.getMonth() + 1 + "/" + date.getDate()
              : String(date.getHours()).padStart(2, "0") + ":" + String(date.getMinutes()).padStart(2, "0");
            return (
              <div
                key={at}
                className="mau-stick"
                title={
                  date.toLocaleString() +
                  " · " +
                  (observed ? compact(input) + (partial ? (zh ? "（部分）" : " (partial)") : "") : zh ? "无数据" : "No data")
                }
              >
                {observed && <i style={{ height: (input / scale) * 100 + "%", opacity: partial ? 0.5 : 1 }} />}
                {(seven || i % 4 === 0) && <span>{label}</span>}
              </div>
            );
          })}
        </div>
      </SettingsSection>
      <SettingsSection panel={false} density="compact" title={zh ? "按模型统计" : "By model"} action={columns}>
        <div>{models.length ? models.map(([name, { usage, providers }]) =>
          <UsageRow key={name} name={name} u={usage} providers={providers} zh={zh} />) : empty}</div>
      </SettingsSection>
      <SettingsSection panel={false} density="compact" title={zh ? "按伙伴统计" : "By partner"} action={columns}>
        <div>
          {agents.map(a => <UsageRow key={a.agentId} avatar={a.agentId} name={title(a.name)} u={a} zh={zh} />)}
          {external.map(t => <UsageRow key={t.source} avatar={t.source} name={tools.get(t.source) ?? t.source} u={t} zh={zh} />)}
          {!agents.length && !external.length && empty}
        </div>
      </SettingsSection>
      <SettingsSection
        panel={false}
        density="compact"
        title={zh ? "高耗话题" : "Top contexts"}
        action={<span className="mau-note">{zh ? "上下文峰值" : "Peak context"}</span>}
      >
        <div>
          {topics.length
            ? topics.slice(0, 5).map(({ agentId, name, title: topic, main, peak }, i) => (
                <ListRow
                  key={i}
                  title={
                    topic ?? (main ? (zh ? "主对话" : "Main chat") : zh ? "其他话题" : "Other thread") + " · " + title(name)
                  }
                  icon={<PartnerAvatar seed={agentId} size={20} fallbackName={title(name)} />}
                  trailing={<span className="mau-value">{compact(peak)}</span>}
                />
              ))
            : empty}
        </div>
      </SettingsSection>
    </>
  );
}
