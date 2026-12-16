import { useState } from "react";
import { useQuery } from "@tanstack/react-query";
import { ListRow, PartnerAvatar, SelectMenu, SettingsPage, SettingsSection } from "@olorinm/agent-ui/app";
import { mauApi, type UsageReport, type ModelUsage, type UsageSummary } from "./api/client";
import type { Session } from "./api/session";
import { compact, duration, amount, cacheShare } from "./experience";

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

  const report = useQuery({
    queryKey: ["usage", session.owner, period],
    queryFn: () => mauApi(session.token).usage(period, "all"),
    retry: false,
    refetchOnWindowFocus: false,
    refetchOnReconnect: false,
  });
  const menu = (
    <>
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
        <Summary report={report.data} zh={zh} />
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
function Metrics({ u, zh }: { u: UsageSummary; zh: boolean }) {
  return (
    <div className="mau-usage-values">
      <span>
        {zh ? "未缓存输入" : "Uncached"} {field(u, "input")}
      </span>
      <span>
        {zh ? "缓存读取" : "Cache read"} {field(u, "cached")}
      </span>
      <span>
        {zh ? "缓存写入" : "Cache write"} {field(u, "cacheWrite")}
      </span>
      <span>
        {zh ? "输出" : "Output"} {field(u, "output")}
      </span>
      <span>
        {zh ? "计价" : "Priced"} {coverage(u)}
      </span>
    </div>
  );
}
function Models({ rows, zh }: { rows: ModelUsage[]; zh: boolean }) {
  return rows.map((m, i) => (
    <div key={i} className="mau-model-row">
      <div className="mau-usage-line">
        <span>
          {m.provider ?? (zh ? "未知服务商" : "Unknown provider")} / {m.model ?? (zh ? "未知模型" : "Unknown model")}
        </span>
        <span>{amount(m)}</span>
      </div>
      <Metrics u={m} zh={zh} />
    </div>
  ));
}
function Breakdown({
  name,
  u,
  zh,
  id,
}: {
  name: string;
  u: UsageSummary & { models: ModelUsage[] };
  zh: boolean;
  id?: string;
}) {
  return (
    <details className="mau-breakdown">
      <summary>
        {id && <PartnerAvatar seed={id} size={20} fallbackName={name} />}
        <span>{name}</span>
        <span>{amount(u)}</span>
      </summary>
      <Metrics u={u} zh={zh} />
      <Models rows={u.models} zh={zh} />
    </details>
  );
}
function Summary({ report, zh }: { report: UsageReport; zh: boolean }) {
  const { team: total, agents, topics, buckets } = report;
  const { coverage: c, pricing: p } = total;
  const measures = [
    [
      zh ? "运行耗时" : "Run time",
      total.turns && total.durationMs != null ? duration(total.durationMs, zh) : "—",
      zh ? total.turns + " 轮" : total.turns + " turns",
    ],
    [zh ? "未缓存输入" : "Uncached", field(total, "input"), (zh ? "输出 " : "Output ") + field(total, "output")],
    [
      zh ? "缓存读取占比" : "Cache read share",
      cacheShare(total),
      (zh ? "读 " : "Read ") + field(total, "cached") + " · " + (zh ? "写 " : "Write ") + field(total, "cacheWrite"),
    ],
    [zh ? "已计价金额" : "Priced amount", amount(total), (zh ? "计价覆盖 " : "Coverage ") + coverage(total)],
  ];
  const seven = buckets.length === 7;
  const peak = Math.max(1, ...buckets.map((b) => b.input));
  const unit = 10 ** Math.floor(Math.log10(peak));
  const scale = Math.ceil(peak / unit) * unit;
  const empty = <p className="mau-note">{zh ? "暂无数据" : "No data yet"}</p>;
  const title = (name?: string) => name ?? (zh ? "已移除的伙伴" : "Removed partner");
  return (
    <>
      <SettingsSection panel={false} title={zh ? "Mau 团队" : "Mau team"}>
        <div className="mau-stats">
          {measures.map(([key, value, sub]) => (
            <div key={key}>
              <span>{key}</span>
              <strong>{value}</strong>
              <small>{sub}</small>
            </div>
          ))}
        </div>
        <p className="mau-note">
          {zh
            ? `用量完整 ${c.complete} · 部分 ${c.partial} · 缺失 ${c.missing}（待采集 ${c.pending}，失败 ${c.failed}）。仅汇总已知数据。`
            : `Complete ${c.complete} · partial ${c.partial} · missing ${c.missing} (pending ${c.pending}, failed ${c.failed}). Known values only.`}
        </p>
        <p className="mau-note">
          {zh
            ? `内核上报 ${p.reported} · models.dev 估算 ${p.catalog} · 未计价 ${p.unpriced}。价格快照 `
            : `Kernel ${p.reported} · models.dev estimates ${p.catalog} · unpriced ${p.unpriced}. Price date `}
          {report.priceDate ? new Date(report.priceDate).toLocaleDateString() : "—"}
        </p>
      </SettingsSection>
      <SettingsSection
        panel={false}
        title={zh ? "输入趋势" : "Input trend"}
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
      <SettingsSection panel={false} title={zh ? "按伙伴统计" : "By partner"}>
        {agents.length
          ? agents.map((a) => <Breakdown key={a.agentId} id={a.agentId} name={title(a.name)} u={a} zh={zh} />)
          : empty}
      </SettingsSection>
      <SettingsSection
        panel={false}
        density="compact"
        title={zh ? "Mau 上下文峰值前 5" : "Mau · Top 5 contexts"}
        action={<span className="mau-note">{zh ? "上下文峰值" : "Peak context"}</span>}
      >
        <div>
          {topics.length
            ? topics.map(({ agentId, name, title: topic, main, peak }, i) => (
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
      <SettingsSection panel={false} title={zh ? "按模型明细" : "By model"} action={<span className="mau-note">Mau</span>}>
        {report.models.length ? <Models rows={report.models} zh={zh} /> : empty}
      </SettingsSection>
      {report.local && (
        <SettingsSection
          panel={false}
          title={zh ? "本机其他工具" : "Other local tools"}
          note={
            zh
              ? "根据本机可读取的日志统计，排除已识别的 Mau 会话。未计入上方团队用量。"
              : "Readable local logs excluding identified Mau sessions. Separate from team usage."
          }
        >
          {report.tools.map((tool) => {
            const names: Record<string, string> = zh
              ? {
                  complete: "扫描完成",
                  not_found: "未发现日志",
                  partial: "部分可读",
                  failed: "扫描失败",
                  permission_denied: "无读取权限",
                  unsupported: "不支持该格式",
                }
              : {
                  complete: "Scanned",
                  not_found: "No logs found",
                  partial: "Partial",
                  failed: "Scan failed",
                  permission_denied: "Permission denied",
                  unsupported: "Unsupported format",
                };
            const name = (tools.get(tool.source) ?? tool.source) + " · " + names[tool.state];
            return tool.models.length ? (
              <Breakdown key={tool.source} name={name} u={tool} zh={zh} />
            ) : (
              <ListRow key={tool.source} muted title={name} trailing={<span>—</span>} />
            );
          })}
        </SettingsSection>
      )}
    </>
  );
}
