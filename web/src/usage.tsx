import { useState } from "react";
import { useQuery } from "@tanstack/react-query";
import { ListRow, PartnerAvatar, SelectMenu, SettingsPage, SettingsSection } from "@olorinm/agent-ui/app";
import { mauApi, type UsageReport } from "./api/client";
import type { Session } from "./api/session";
import { compact, duration, estimate } from "./experience";

type Period = "24h" | "7d";
type Scope = "mau" | "all";
const tools = new Map([
  ["codex-app", "Codex App"],
  ["agy-ide", "AGY IDE"],
  ["agy-cli", "AGY CLI"],
]);

export function Usage({ session, zh }: { session: Session; zh: boolean }) {
  const [period, setPeriod] = useState<Period>("24h");
  const [scope, setScope] = useState<Scope>("mau");
  const report = useQuery({
    queryKey: ["usage", session.token, scope, period],
    queryFn: () => mauApi(session.token).usage(period, scope),
    retry: false,
    refetchOnWindowFocus: false,
    refetchOnReconnect: false,
  });
  const menu = (
    <>
      <SelectMenu<Scope>
        label={zh ? "用量来源" : "Usage source"}
        value={scope}
        options={[
          { value: "mau", label: zh ? "仅 Mau 团队" : "Mau team only" },
          { value: "all", label: zh ? "全部本机工具" : "All local tools" },
        ]}
        onChange={setScope}
      />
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
        <Summary report={report.data} zh={zh} all={scope === "all"} />
      ) : (
        <p role="status" className="mau-note">
          {report.isError ? (zh ? "暂时无法读取用量" : "Usage unavailable") : zh ? "正在读取用量…" : "Loading usage…"}
        </p>
      )}
    </SettingsPage>
  );
}
function Summary({ report, zh, all }: { report: UsageReport; zh: boolean; all: boolean }) {
  const { total, agents, topics, buckets } = report,
    input = total.input + total.cached;
  const measures = [
    [
      zh ? "运行耗时" : "Run time",
      total.turns ? duration(total.durationMs) : "—",
      zh ? "共 " + total.turns + " 轮" : total.turns + " turns",
    ],
    [
      zh ? "未缓存输入" : "Uncached",
      total.measured ? compact(total.input) : "—",
      (zh ? "输出 " : "Output ") + (total.measured ? compact(total.output) : "—"),
    ],
    [
      zh ? "缓存命中率" : "Cache hit rate",
      input ? ((100 * total.cached) / input).toFixed(1) + "%" : "—",
      (zh ? "输入 " : "Input ") + (total.measured ? compact(input) : "—"),
    ],
    [zh ? "等价 API" : "API equivalent", total.measured ? estimate(total) : "—", zh ? "示例费率估算" : "Sample rate estimate"],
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
          {measures.map(([key, value, sub]) => (
            <div key={key}>
              <span>{key}</span>
              <strong>{value}</strong>
              <small>{sub}</small>
            </div>
          ))}
        </div>
      </SettingsSection>
      <SettingsSection
        panel={false}
        title={zh ? "输入趋势" : "Input trend"}
        action={<span className="mau-note">{seven ? (zh ? "每 24 小时" : "Every 24 hours") : zh ? "按小时" : "Hourly"}</span>}
      >
        <div className="mau-graph">
          {[0, 1, 2].map((n) => (
            <div key={n} className="mau-axis" style={{ bottom: n * 50 + "%" }}>
              <span>{compact(Math.round((n * scale) / 2))}</span>
            </div>
          ))}
          {buckets.map(({ at, input }, i) => {
            const date = new Date(at);
            const label = seven
              ? date.getMonth() + 1 + "/" + date.getDate()
              : String(date.getHours()).padStart(2, "0") + ":" + String(date.getMinutes()).padStart(2, "0");
            return (
              <div key={at} className="mau-stick" title={date.toLocaleString() + " · " + compact(input)}>
                <i style={{ height: (input / scale) * 100 + "%" }} />
                {(seven || i % 4 === 0) && <span>{label}</span>}
              </div>
            );
          })}
        </div>
      </SettingsSection>
      <SettingsSection
        panel={false}
        density="compact"
        title={zh ? "按伙伴统计" : "By partner"}
        action={
          <span className="mau-cols mau-note">
            <span>{zh ? "未缓存" : "Uncached"}</span>
            <span>{zh ? "缓存读取" : "Cached"}</span>
            <span>{zh ? "总输入" : "Total input"}</span>
          </span>
        }
      >
        <div>
          {agents.length
            ? agents.map(({ agentId: id, name, input, cached, measured }) => (
                <ListRow
                  key={id}
                  title={tools.get(id) ?? title(name)}
                  icon={<PartnerAvatar seed={id} size={20} fallbackName={tools.get(id) ?? title(name)} />}
                  trailing={
                    <span className="mau-cols mau-value">
                      <span>{measured ? compact(input) : "—"}</span>
                      <span>{measured ? compact(cached) : "—"}</span>
                      <span>{measured ? compact(input + cached) : "—"}</span>
                    </span>
                  }
                />
              ))
            : empty}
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
            ? topics.map(({ agentId, name, title: topic, main, peak }, i) => (
                <ListRow
                  key={i}
                  title={topic ?? (main ? (zh ? "主对话" : "Main chat") : zh ? "其他话题" : "Other thread") + " · " + title(name)}
                  icon={<PartnerAvatar seed={agentId} size={20} fallbackName={title(name)} />}
                  trailing={<span className="mau-value">{compact(peak)}</span>}
                />
              ))
            : empty}
        </div>
      </SettingsSection>
      <p className="mau-note">
        {all
          ? report.local
            ? zh
              ? "耗时、轮次和话题仅统计 Mau。"
              : "Time, turns and topics cover Mau only."
            : zh
              ? "本机日志不可用，仅显示 Mau。"
              : "Local logs unavailable. Showing Mau only."
          : ""}
        {zh
          ? "示例费率按每百万 Token 计，未缓存输入 $2、缓存读取 $0.20、输出 $10。"
          : "Sample rates per million tokens are $2 input, $0.20 cached and $10 output."}
      </p>
    </>
  );
}
