import { useEffect, useState, type CSSProperties } from "react";
import { Button, PartnerAvatar, TextButton, choosePixelAvatar } from "@olorinm/agent-ui/app";
import { useI18n } from "../i18n";
import { MauMark } from "../mau-mark";

import { KernelLoginDialog } from "./kernel-login-dialog";
import { modelTag, starterSeats, type KernelInfo, type StarterSeat } from "./starter-team";
import "./onboarding.css";

// The starter partners keep their figures wherever their seeds are drawn.
for (const seat of starterSeats) choosePixelAvatar(seat.seed, seat.figure);

/**
 * The empty room: the Mau cat, three animals with their names, one way to begin, and next to no words. Each animal
 * hops under the pointer and says one line of its own in a small bubble; the cat above looks at whoever is
 * speaking. Choosing a seat opens its duty, and the model it runs on, under the row. A seat that no signed-in kernel can fill is an empty place, asleep, that says
 * what would wake it.
 */
export function StarterTeamCanvas({ seats, pending, checking, onRefresh, onStart, onBlank, onOpenTerminal }: {
  /** The kernels that are signed in on this computer (`mau doctor`). */
  seats: StarterSeat[];
  checking: boolean;
  onRefresh(): void;
  pending?: boolean | undefined;
  /** Create the seats that have a kernel and open the conversation with the Leader. */
  onStart(seats: StarterSeat[]): void;
  /** No team: the owner creates partners themselves. */
  onBlank(): void;
  /** Available on local macOS native installs: opens Terminal.app to run the kernel login command. */
  onOpenTerminal?: ((kernel: KernelInfo) => Promise<void>) | undefined;
}) {
  const { language } = useI18n(), zh = language === "zh-CN", at = zh ? 0 : 1;

  const [open, setOpen] = useState<string>();
  const [login, setLogin] = useState<{ kernel: KernelInfo; seat?: string }>();
  // Where the cat looks: at the seat under the pointer (-1 left, 0 middle, 1 right).
  const [look, setLook] = useState(0);
  // A seat that stops being available closes its duty.
  const shown = seats.find((seat) => seat.role === open && seat.state !== "waiting");
  useEffect(() => { if (open && !shown) setOpen(undefined); }, [open, shown]);
  const filled = seats.filter((seat) => seat.kernel);

  return (
    <main className="mau-onb-team" data-kernels={new Set(seats.map(s=>s.kernel?.id).filter(Boolean)).size}>
      <div className="mau-onb-team-inner">
        <span className="mau-onb-cat" data-avatar-hover style={{ "--mau-cat-look": look } as CSSProperties}><MauMark size={56} /></span>
        <h1>{zh ? "你的第一支小队" : "Your first team"}</h1>

        <ul className="mau-onb-seats" onPointerLeave={() => setLook(0)}>
          {seats.map((seat, index) => {
            const waiting = seat.state === "waiting", name = seat.name[at], expanded = shown?.role === seat.role;
            const hint = seat.wants ? seat.wants.product + " · " + (seat.wants.status === "missing" ? zh ? "未安装" : "Not installed"
              : seat.wants.status === "signedOut" ? zh ? "未登录" : "Signed out"
              : seat.wants.status === "timeout" ? zh ? "检测超时" : "Timed out"
              : seat.wants.status === "checking" ? zh ? "检测中" : "Checking"
              : seat.wants.status === "ready" ? zh ? "就绪" : "Ready" : zh ? "状态未知" : "Unknown") : "";
            const action = seat.wants?.status === "missing" ? (zh ? "安装并登录" : "Install and sign in")
              : (zh ? "登录" : "Sign in");
            const aside = () => setLook(index - (seats.length - 1) / 2);
            return (
              <li key={seat.role} className="mau-onb-seat" data-state={seat.state} style={{ "--mau-onb-order": index } as CSSProperties}>
                <button type="button" className="mau-onb-seat-main" data-avatar-hover onPointerEnter={aside} onFocus={aside} onBlur={() => setLook(0)}
                  {...(waiting ? { "aria-haspopup": "dialog" as const, "aria-label": name + " · " + hint + " · " + action } : { "aria-expanded": expanded, "aria-controls": "mau-onb-duty" })}
                  onClick={() => waiting ? setLogin({ kernel: seat.wants!, seat: name }) : setOpen(expanded ? undefined : seat.role)}>
                  <span className="mau-onb-seat-figure">
                    <span className="mau-onb-quip" aria-hidden="true">
                      {waiting ? hint : seat.quip[at]}
                    </span>
                    <PartnerAvatar seed={seat.seed} fallbackName={name} size={64} state={waiting ? "offline" : "idle"} />
                  </span>
                  <strong>{name}</strong>
                  {waiting ? <span className="mau-onb-seat-wait">{hint}</span> : <span className="mau-onb-seat-wait">{seat.kernel?.product} · {zh ? "就绪" : "Ready"}</span>}
                </button>
                {waiting && <button type="button" className="mau-onb-seat-note" onClick={() => setLogin({ kernel: seat.wants!, seat: name })}>{action}</button>}
                {seat.state === "fallback" && seat.wants?.status === "ready" ?
                  <span className="mau-onb-seat-note">{hint}</span> : seat.state === "fallback" ? (
                  <button type="button" className="mau-onb-seat-note" title={action} onClick={() => setLogin({ kernel: seat.wants!, seat: name })}>
                    {zh ? "使用 " : "Using "}{seat.kernel?.product} · {seat.wants?.product} {action}
                  </button>
                ) : null}
              </li>
            );
          })}
        </ul>

        <div id="mau-onb-duty" className="mau-onb-duty" data-open={shown ? "" : undefined} aria-live="polite">
          <div>{shown ? <p>
            {shown.duty[at]}
            {/* The model is said here, for the curious: a seat on its own model may hide it, one standing in never does. */}
            <code>{modelTag(shown.kernel!)}</code>
          </p> : null}</div>
        </div>

        <div className="mau-onb-actions">
          <Button variant="primary" disabled={!filled.length || pending} onClick={() => onStart(filled)}>
            {zh ? "带这支小队开工" : "Start with this team"}
          </Button>
          <TextButton tone="neutral" disabled={pending || checking} onClick={onRefresh}>
            {checking ? zh ? "检测中…" : "Checking…" : zh ? "重新检测" : "Check again"}
          </TextButton>
          <TextButton tone="neutral" disabled={pending} onClick={onBlank}>{zh ? "从空白开始" : "Start from blank"}</TextButton>
        </div>
      </div>
      <KernelLoginDialog kernel={login?.kernel} seat={login?.seat}
        onRun={onOpenTerminal && login ? () => onOpenTerminal(login.kernel) : undefined}
        onClose={() => { setLogin(undefined); onRefresh(); }} />
    </main>
  );
}
