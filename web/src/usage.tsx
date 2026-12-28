import { CalendarDays, ChevronLeft, ChevronRight, Clock3, MessagesSquare, Database } from "lucide-react";
import * as Popover from "@radix-ui/react-popover";
import { createPortal } from "react-dom";
import { type CSSProperties, type SyntheticEvent, useEffect, useMemo, useState } from "react";
import { useQuery } from "@tanstack/react-query";
import { PartnerAvatar, SelectMenu, SettingsPage } from "@olorinm/agent-ui/app";
import { mauApi, type UsageRange, type UsageReport, type ModelUsage, type UsageSummary } from "./api/client";
import type { Session } from "./api/session";
import { compact, duration, amount } from "./experience";

type Scope = "mau" | "all";

const tools = new Map([
  ["codex-app", "Codex App"],
  ["pi", "Pi"],
  ["claude-code", "Claude Code"],
  ["agy-ide", "AGY IDE"],
  ["agy-cli", "AGY CLI"],
]);

export function Usage({ session, zh }: { session: Session; zh: boolean }) {
  const [period, setPeriod] = useState<UsageRange>("24h");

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
      {report.data?.local && (
        <SelectMenu<Scope>
          label={zh ? "用量来源" : "Usage source"}
          align="start"
          value={scope}
          options={[
            { value: "mau", label: zh ? "仅 Mau 团队" : "Mau team only" },
            { value: "all", label: zh ? "全部本机工具" : "All local tools" },
          ]}
          onChange={setScope}
        />
      )}
      <DateFilter period={period} select={setPeriod} zh={zh} legacy={!!report.data && !report.data.granularity} />
    </>
  );
  return (
    <SettingsPage
      title={zh ? "用量与耗时" : "Usage and time"}
      className="mau-usage usage2"
      hero={<div className="mau-range">{menu}</div>}
    >
      {report.data ? (
        <Summary period={period} report={report.data} zh={zh} all={report.data.local && scope === "all"} />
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
const hour = 3600000,
  day = 24 * hour;
const text = (t: number) => {
  const d = new Date(t);
  return d.getMonth() + 1 + "/" + d.getDate();
};
const dateKey = (t: number) => {
  const d = new Date(t);
  return [
    String(d.getFullYear()).padStart(4, "0"),
    String(d.getMonth() + 1).padStart(2, "0"),
    String(d.getDate()).padStart(2, "0"),
  ].join("-");
};
function daysFrom(time: number, n: number) {
  const d = new Date(time);
  d.setDate(d.getDate() + n);
  return +d;
}
const monthStart = (t: number, delta = 0) =>
  new Date(new Date(t).getFullYear(), new Date(t).getMonth() + delta, 1).getTime();
function DateFilter({
  period,
  select,
  zh,
  legacy,
}: {
  period: UsageRange;
  select: (s: UsageRange) => void;
  zh: boolean;
  legacy: boolean;
}) {
  const today = new Date().setHours(0, 0, 0, 0);
  const custom = typeof period === "object";
  const start = custom
    ? +new Date(period.from + "T00:00:00")
    : daysFrom(today, period === "7d" ? -6 : period === "30d" ? -29 : -1);
  const end = custom ? +new Date(period.to + "T00:00:00") : today;
  const [open, set] = useState(false),
    [month, move] = useState(monthStart(end)),
    [anchor, mark] = useState<number | null>(null),
    [hover, over] = useState<number | null>(null);
  const label = custom ? (start === end ? text(end) : text(start) + "–" + text(end)) : period;
  function change(v: boolean) {
    if (v) {
      mark(null);
      over(null);
      move(monthStart(end));
    }
    set(v);
  }
  function apply(s: UsageRange) {
    select(s);
    change(false);
  }
  const a = anchor ?? start,
    b = anchor == null ? end : (hover ?? anchor);
  const lo = Math.min(a, b),
    hi = Math.max(a, b);
  const count = (new Date(month).getDay() + 6) % 7,
    length = new Date(monthStart(month, 1) - hour).getDate();
  const d = new Date(month);
  const min = anchor == null ? -Infinity : daysFrom(anchor, -30);
  const max = anchor == null ? today : Math.min(today, daysFrom(anchor, 30));
  return (
    <div className="df">
      {(["24h", "7d", "30d"] as const).map((k, i) => (
        <button
          key={k}
          data-preset={k}
          disabled={legacy && k === "30d"}
          aria-pressed={period === k}
          onClick={() => apply(k)}
        >
          {zh ? ["24h", "7天", "30天"][i] : k}
        </button>
      ))}
      <Popover.Root open={open} onOpenChange={change}>
        <Popover.Trigger
          className="df-trigger"
          disabled={legacy}
          aria-label={(zh ? "选择日期，当前" : "Select dates, current ") + label}
          aria-pressed={custom}
        >
          <CalendarDays size={15} strokeWidth={1.7} />
          {custom && label}
        </Popover.Trigger>
        <Popover.Portal>
          <Popover.Content
            className="dp"
            aria-label={zh ? "用量日期范围" : "Usage dates"}
            align="end"
            sideOffset={7}
            collisionPadding={10}
            onOpenAutoFocus={(e) => {
              e.preventDefault();
              (e.target as HTMLElement).focus();
            }}
          >
            <div className="dp-month">
              <div className="dp-heading">
                <button
                  aria-label={zh ? "上个月" : "Previous month"}
                  disabled={anchor != null && month <= monthStart(min)}
                  onClick={() => move(monthStart(month, -1))}
                >
                  <ChevronLeft size={16} />
                </button>
                <strong>{d.toLocaleDateString(zh ? "zh-CN" : "en-US", { month: "long", year: "numeric" })}</strong>
                <button
                  aria-label={zh ? "下个月" : "Next month"}
                  disabled={month >= monthStart(max)}
                  onClick={() => move(monthStart(month, 1))}
                >
                  <ChevronRight size={16} />
                </button>
              </div>
              <div className="dp-days">
                {(zh ? Array.from("一二三四五六日") : ["Mo", "Tu", "We", "Th", "Fr", "Sa", "Su"]).map((x) => (
                  <small key={x}>{x}</small>
                ))}
                {Array.from({ length: count }, (_, i) => (
                  <i key={"blank" + i} />
                ))}
                {Array.from({ length }, (_, i) => {
                  const t = daysFrom(month, i),
                    between = lo <= t && t <= hi;
                  return (
                    <div
                      key={t}
                      className={between ? "band" + (lo === t ? " begin" : "") + (hi === t ? " end" : "") : ""}
                    >
                      <button
                        data-day={i + 1}
                        aria-label={dateKey(t)}
                        aria-pressed={between}
                        disabled={t > max || t < min}
                        data-today={t === today}
                        onMouseEnter={() => anchor != null && t >= min && t <= max && over(t)}
                        onFocus={(event) => anchor != null && event.target.matches(":focus-visible") && over(t)}
                        onClick={() => {
                          if (anchor == null) {
                            mark(t);
                            over(t);
                          } else apply({ from: dateKey(Math.min(anchor, t)), to: dateKey(Math.max(anchor, t)) });
                        }}
                      >
                        {i + 1}
                      </button>
                    </div>
                  );
                })}
              </div>
              <div className="dp-footer" aria-live="polite">
                {anchor == null
                  ? zh
                    ? "选择开始日期 · 同一天点两次可查看单日"
                    : "Choose a start · Click twice for a single day"
                  : hover == null || hover === anchor
                    ? text(anchor) + (zh ? " 起 · 最多 31 天" : " · Up to 31 days")
                    : text(lo) + "–" + text(hi) + " · " + (Math.round((hi - lo) / day) + 1) + (zh ? " 天" : " days")}
              </div>
            </div>
          </Popover.Content>
        </Popover.Portal>
      </Popover.Root>
    </div>
  );
}
const tokens = (u: UsageSummary) => u.input + u.output + u.cached + u.cacheWrite;
const pct = (u: UsageSummary, total: UsageSummary) => ((tokens(u) / Math.max(1, tokens(total))) * 100).toFixed(1) + "%";
const count = (v: number) => v.toLocaleString("en-US");
const color = (i: number) => (i < 5 ? "var(--model" + i + ")" : "hsl(" + ((i * 137) % 360) + " 49% 56%)");
const accent = (i: number) => ({ "--accent": color(i) }) as CSSProperties;
function combine<T extends UsageSummary>(u: T, other?: UsageSummary) {
  if (!other) return u;
  for (const key of ["input", "output", "cached", "cacheWrite"] as const) {
    u[key] += other[key];
    u.known[key] += other.known[key];
  }
  u.measured ||= other.measured;
  if (other.pricing.amount != null) u.pricing.amount = (u.pricing.amount ?? 0) + other.pricing.amount;
  for (const key of ["priced", "unpriced", "reported", "catalog"] as const) u.pricing[key] += other.pricing[key];
  for (const key of ["missing", "partial", "complete", "pending", "failed"] as const)
    u.coverage[key] += other.coverage[key];
  return u;
}
function byModel(rows: ModelUsage[]) {
  const groups = new Map<string, { usage: ModelUsage; providers: Set<string> }>();
  for (const row of rows) {
    const id = row.model?.split("/").at(-1)?.trim() ?? "";
    const key = /^(unknown|null|undefined|—)$/i.test(id) ? "" : id;
    const group = groups.get(key);
    if (group) {
      combine(group.usage, row);
      if (row.provider) group.providers.add(row.provider);
    } else if (row.measured || row.pricing.priced || row.pricing.unpriced || tokens(row))
      groups.set(key, { usage: structuredClone(row), providers: new Set(row.provider ? [row.provider] : []) });
  }
  return groups;
}
function chart(report: UsageReport, all: boolean, zh: boolean) {
  const team = report.team,
    total = all ? report.total : team;
  const external = all ? report.tools.filter((t) => tokens(t) || t.pricing.amount) : [];
  const models = [...byModel([...report.models, ...external.flatMap((t) => t.models)])]
    .sort(([, a], [, b]) => tokens(b.usage) - tokens(a.usage))
    .map(([key, { usage, providers }], i) => ({
      ...usage,
      i,
      key,
      providers,
      name: key || (zh ? "未记录模型" : "Unrecorded model"),
    }));
  const sources = [
    { ...team, name: zh ? "Mau 团队" : "Mau team" },
    ...external.map((t) => ({ ...t, name: tools.get(t.source) ?? t.source })),
  ];
  const legacy = report.buckets.some((b) => !b.models || !b.team);
  const slices = report.buckets.map((b) => {
    const rows = byModel([...(b.models ?? []), ...(all ? (b.externalModels ?? []) : [])]);
    const usage = b.team ? combine(structuredClone(b.team), all ? b.external : undefined) : undefined;
    const segments = models.flatMap((m) => {
      const row = rows.get(m.key);
      return row && tokens(row.usage) > 0 ? [{ ...m, value: tokens(row.usage) }] : [];
    });
    return { at: b.at, usage, segments, value: legacy ? b.input : usage ? tokens(usage) : 0 };
  });
  return { team, total, models, sources, slices, legacy };
}
type Hint = { x: number; y: number; above: boolean; title: string; lines: string[] };
function Tooltip({ hint }: { hint: Hint }) {
  return createPortal(
    <div
      className="u-float"
      role="tooltip"
      style={{ left: hint.x, top: hint.y, transform: hint.above ? "translate(-50%,-100%)" : "translateX(-50%)" }}
    >
      <strong>{hint.title}</strong>
      {hint.lines.map((line) => (
        <span key={line}>{line}</span>
      ))}
    </div>,
    document.body,
  );
}
function Summary({ report, all, zh, period }: { report: UsageReport; all: boolean; zh: boolean; period: UsageRange }) {
  const [details, toggle] = useState(false);
  const [hint, setHint] = useState<Hint | null>(null),
    [lit, light] = useState<number | null>(null);
  const { total, team, models, sources, slices, legacy } = useMemo(() => chart(report, all, zh), [report, all, zh]);
  const daily = report.granularity ? report.granularity === "day" : period === "7d" || period === "30d";
  const input = zh ? "输入" : "Input",
    output = zh ? "输出" : "Output",
    cached = zh ? "缓存读取" : "Cache read",
    cost = zh ? "金额" : "Cost",
    tokenLabel = zh ? "总 Token" : "Total tokens";
  const coverage = (u: UsageSummary) =>
    (zh ? "已计价 " : "Priced ") + u.pricing.priced + "/" + (u.pricing.priced + u.pricing.unpriced);
  const tipStats = (u: UsageSummary) => [
    input + " " + field(u, "input"),
    cached + " " + field(u, "cached"),
    (zh ? "缓存写入 " : "Cache write ") + field(u, "cacheWrite"),
    output + " " + field(u, "output"),
    coverage(u) + "　" + amount(u),
    ...(u.pricing.unpriced && !u.pricing.priced ? [zh ? "未匹配公开定价" : "No public price matched"] : []),
  ];
  const recordedInput = total.input + total.cached + total.cacheWrite;
  const hitRate =
    recordedInput && total.known.cached && total.known.input
      ? ((100 * total.cached) / recordedInput).toFixed(1) + "%"
      : "—";
  const { priced, unpriced } = total.pricing;
  const priceHint = [
    coverage(total) + (priced + unpriced ? " (" + ((100 * priced) / (priced + unpriced)).toFixed(1) + "%)" : ""),
    ...(total.coverage.missing ? [total.coverage.missing + (zh ? " 轮缺少用量" : " turns missing usage")] : []),
    zh
      ? "优先使用上报金额，其余按 models.dev 公开单价估算。"
      : "Reported costs first, otherwise estimated using models.dev rates.",
    ...(unpriced ? [zh ? "未计价的调用不计入金额。" : "Unpriced calls excluded."] : []),
  ];
  const name = (value?: string) => value ?? (zh ? "已移除的伙伴" : "Removed partner");
  const empty = <div className="mau-note">{zh ? "暂无记录" : "No records"}</div>;
  const hide = () => {
    setHint(null);
    light(null);
  };
  useEffect(() => {
    window.addEventListener("scroll", hide, true);
    window.addEventListener("resize", hide);
    return () => {
      window.removeEventListener("scroll", hide, true);
      window.removeEventListener("resize", hide);
    };
  }, []);
  function info(title: string, lines: string[], i?: number) {
    const show = (e: SyntheticEvent<HTMLElement>) => {
      const b = e.currentTarget.getBoundingClientRect(),
        above = b.top > 188;
      setHint({
        x: Math.min(window.innerWidth - 122, Math.max(122, b.x + b.width / 2)),
        y: above ? b.top - 9 : b.bottom + 9,
        above,
        title,
        lines,
      });
      light(i ?? null);
    };
    return {
      tabIndex: 0,
      onMouseEnter: show,
      onMouseLeave: hide,
      onFocus: show,
      onBlur: hide,
      onClick: show,
      onKeyDown: (e: React.KeyboardEvent) => {
        if (e.key === "Escape") hide();
      },
      "aria-label": title + " " + lines.join(" "),
    };
  }
  const modelTip = (m: (typeof models)[number]) =>
    info(
      m.name + "　" + pct(m, total),
      [count(tokens(m)) + " Token", ...(m.providers.size ? [[...m.providers].join(", ")] : []), ...tipStats(m)],
      m.i,
    );
  const peak = Math.max(...slices.map((s) => s.value), 1),
    unit = 10 ** Math.floor(Math.log10(peak)) / 5,
    scale = Math.ceil(peak / unit) * unit;
  const stamp = (t: number) => (daily ? text(t) : new Date(t).toTimeString().slice(0, 5));
  const label = (s: (typeof slices)[number]) =>
    text(s.at) + (daily ? "" : " " + stamp(s.at)) + "　" + count(s.value) + " Token";
  return (
    <>
      <div className="u-overview">
        <div className="u-hero">
          <div className="u-number" {...info(tokenLabel + "　" + count(tokens(total)), tipStats(total))}>
            {total.measured ? count(tokens(total)) : "—"}
          </div>
          <div className="u-facts">
            <span
              className="u-price"
              {...info((zh ? "等价 API 金额　" : "API equivalent　") + amount(total), priceHint)}
            >
              <strong>{amount(total)}</strong>
            </span>
            <span
              {...info((zh ? "缓存命中 " : "Cache hit ") + hitRate, [
                zh ? "按已记录的输入 Token 计算" : "Based on recorded input tokens",
                cached + " " + count(total.cached),
              ])}
            >
              <Database />
              {zh ? "缓存命中" : "Cache hit"} {hitRate}
            </span>
            <span>
              <Clock3 />
              {zh ? "运行耗时" : "Runtime"} {team.durationMs == null ? "—" : duration(team.durationMs)}
            </span>
            <span>
              <MessagesSquare />
              {count(team.turns)} {zh ? "轮" : "turns"}
            </span>
          </div>
        </div>
        <div className="u-models">
          <div className="u-band">
            {models.map((m) => (
              <div
                key={m.i}
                style={{ flex: tokens(m), background: color(m.i), opacity: lit == null || lit === m.i ? 1 : 0.45 }}
                {...modelTip(m)}
              />
            ))}
          </div>
          <div className="u-rows">
            {models.map((m) => (
              <div className="u-model" key={m.i} style={accent(m.i)} data-lit={lit === m.i} {...modelTip(m)}>
                <div className="u-name">
                  <i />
                  <span>{m.name}</span>
                </div>
                <span>{pct(m, total)}</span>
                <span>{compact(tokens(m))}</span>
                <span>{amount(m)}</span>
              </div>
            ))}
          </div>
        </div>
        {all && (
          <div className="u-sources">
            <strong>{zh ? "来源" : "Sources"}</strong>
            {sources.map((s) => (
              <span key={s.name} {...info(s.name, [count(tokens(s)) + " Token　" + amount(s)])}>
                {s.name} <b>{pct(s, total)}</b>
              </span>
            ))}
          </div>
        )}
      </div>
      <div className="u-timeline">
        <div className="u-head">
          <h3>{legacy ? (zh ? "Mau 输入 Token" : "Mau input tokens") : zh ? "Token 用量" : "Token usage"}</h3>
          <span>{daily ? (zh ? "按自然日" : "Daily") : zh ? "按小时" : "Hourly"}</span>
          {!legacy && (
            <div className="u-toggle">
              <button aria-pressed={!details} onClick={() => toggle(false)}>
                {zh ? "趋势" : "Trend"}
              </button>
              <button aria-pressed={details} onClick={() => toggle(true)}>
                {zh ? "明细" : "Details"}
              </button>
            </div>
          )}
        </div>
        {details && !legacy ? (
          <div className="u-details">
            <table>
              <thead>
                <tr>
                  {[daily ? (zh ? "日期" : "Date") : zh ? "时间" : "Time", tokenLabel, input, output, cached, cost].map(
                    (h) => (
                      <th key={h}>{h}</th>
                    ),
                  )}
                </tr>
              </thead>
              <tbody>
                {[...slices].reverse().map((s) => {
                  const u = s.usage!;
                  return (
                    <tr key={s.at} {...info(label(s), tipStats(u))}>
                      <td>{stamp(s.at)}</td>
                      <td>{compact(s.value)}</td>
                      <td>{field(u, "input")}</td>
                      <td>{field(u, "output")}</td>
                      <td>{field(u, "cached")}</td>
                      <td>{amount(u)}</td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
        ) : (
          <div className="u-plot">
            {[0, 0.5, 1].map((v) => (
              <div className="u-grid" key={v} style={{ bottom: v * 100 + "%" }}>
                <span>{compact(v * scale)}</span>
              </div>
            ))}
            {slices.map((s, i) => (
              <div
                className="u-bin"
                key={s.at}
                {...info(
                  label(s),
                  s.segments.map((m) => m.name + "　" + compact(m.value)),
                )}
              >
                <div className="u-column" style={{ height: (s.value / scale) * 100 + "%" }}>
                  {legacy ? (
                    <i style={{ flex: 1, background: "var(--muted)" }} />
                  ) : (
                    s.segments.map((m) => (
                      <i
                        key={m.i}
                        style={{
                          flex: m.value,
                          background: color(m.i),
                          opacity: lit == null || lit === m.i ? 1 : 0.25,
                        }}
                      />
                    ))
                  )}
                </div>
                {i % Math.ceil(slices.length / (daily ? 7 : 6)) === 0 && <span>{stamp(s.at)}</span>}
              </div>
            ))}
          </div>
        )}
      </div>
      <div className="u-lists">
        <div className="u-partners">
          <div className="u-head u-line">
            <h3>{zh ? "按伙伴统计" : "Partners"}</h3>
            <span>{input}</span>
            <span>{output}</span>
            <span>{cost}</span>
          </div>
          {report.agents.length
            ? report.agents.map((a) => (
                <div
                  key={a.agentId}
                  className="u-line u-partner"
                  {...info(name(a.name) + "　" + pct(a, team), tipStats(a))}
                >
                  <div>
                    <PartnerAvatar seed={a.agentId} size={22} fallbackName={name(a.name)} />
                    <div className="u-meter">
                      {name(a.name)}
                      <div>
                        <i style={{ width: pct(a, team) }} />
                      </div>
                    </div>
                  </div>
                  <span>{field(a, "input")}</span>
                  <span>{field(a, "output")}</span>
                  <span>{amount(a)}</span>
                </div>
              ))
            : empty}
        </div>
        <div className="u-topics">
          <div className="u-head">
            <h3>{zh ? "高耗话题" : "Top contexts"}</h3>
            <span>{zh ? "上下文峰值" : "Peak context"}</span>
          </div>
          {report.topics.length
            ? report.topics.map((a, i) => (
                <div key={i} className="u-topic">
                  <PartnerAvatar seed={a.agentId} size={20} fallbackName={name(a.name)} />
                  <span>
                    {a.title ??
                      (a.main ? (zh ? "主对话" : "Main chat") : zh ? "其他话题" : "Other thread") +
                        " · " +
                        name(a.name)}
                  </span>
                  <b>{compact(a.peak)}</b>
                </div>
              ))
            : empty}
        </div>
      </div>
      {hint && <Tooltip hint={hint} />}
    </>
  );
}
