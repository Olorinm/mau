/** One coordinator for this page. The transport keeps its identity across native
 * rotations so the ledger, drafts, scroll anchors and in-flight uploads survive. */
type Phase = "online" | "waiting" | "retrying" | "offline" | "local-auth" | "local-help" | "edge-auth";
type Probe = (token: string) => Promise<string>;
type Bridge = { postMessage(body:
  | { action: "restartService" | "renewSession" | "reconnect"; session?: string }
  | { action: "activationGuardReady" }
  | { action: "updateState"; ready: boolean; targetVersion: string; restarting: boolean; localBuild?: boolean }
): void };
export const desktopBridge = () => (globalThis as { webkit?: { messageHandlers?: { mauNative?: Bridge } } }).webkit?.messageHandlers?.mauNative;
export const desktop = () => !!desktopBridge();
export const rotationEvent = "mau:desktop-session";
export const localTokenKey = "mau.localToken";
export const authBlocked = (phase: Phase) => phase === "edge-auth" || phase === "local-auth" || phase === "local-help";
export const sendingBlocked = (phase: Phase) => phase === "offline" || authBlocked(phase);
// Router reports an ambiguous first delivery as steer_failed and a pending receipt on replay as steer_outcome_unknown.
export const unconfirmedSteer = (code: string) => code === "steer_outcome_unknown" || code === "steer_failed";
// A reachable Router reporting one Host failure is not a page-wide outage.
const network = (e: Failure) => e.code === "network_error" || e.code === "request_timeout" ||
  ([502, 503, 504].includes(e.status) && !unconfirmedSteer(e.code) && !["host_unavailable", "host_offline", "host_link_timeout",
    "host_link_interrupted", "invalid_response"].includes(e.code));
type Failure = { code: string; status: number };
type Timer = ReturnType<typeof setTimeout>;

export class Recovery {
  private phase: Phase = "online";
  private listeners = new Set<() => void>();
  private gate: Promise<void> | undefined;
  private resume: (() => void) | undefined;
  private slow: Timer | undefined;
  private long: Timer | undefined;
  private retry: Timer | undefined;
  private timeout: Timer | undefined;
  private checking = false;
  private attempt = 0;
  private elapsed = false;
  private version = 0;
  private live = false;
  private socketAttempts = 0;
  private key = "";
  private bearer = "";
  private owner = "";
  private probe!: Probe;
  private recovered!: () => void;
  get local() { return !!this.key; }
  snapshot = () => this.phase;
  subscribe = (fn: () => void) => { this.listeners.add(fn); return () => { this.listeners.delete(fn); }; };
  private show(phase: Phase) {
    if (this.phase === phase) return;
    this.phase = phase;
    for (const fn of this.listeners) fn();
  }

  start(session: { token: string; owner: string }, probe: Probe, recovered: () => void) {
    this.key = this.bearer = session.token;
    this.owner = session.owner;
    this.live = true;
    this.probe = probe;
    this.recovered = recovered;
    globalThis.addEventListener?.(rotationEvent, this.rotate);
    globalThis.addEventListener?.("focus", this.focus);
    globalThis.addEventListener?.("online", this.focus);
    return () => {
      globalThis.removeEventListener?.(rotationEvent, this.rotate);
      globalThis.removeEventListener?.("focus", this.focus);
      globalThis.removeEventListener?.("online", this.focus);
      this.live = false;
      this.finish();
      this.key = this.bearer = "";
    };
  }

  private finish() {
    this.version++;
    clearTimeout(this.retry); clearTimeout(this.timeout); clearTimeout(this.slow); clearTimeout(this.long);
    this.timeout = this.retry = undefined;
    this.checking = this.elapsed = false;
    this.attempt = 0;
    this.resume?.();
    this.resume = this.gate = undefined;
    this.socketAttempts = 0;
    this.show("online");
    if (this.live) this.recovered();
  }

  /** Socket-only outages use the ledger's existing backoff, never a second probe loop. */
  socket(attempt: number) {
    if (this.gate || !this.live) return;
    this.socketAttempts = attempt;
    if (!attempt) {
      clearTimeout(this.slow); clearTimeout(this.long);
      this.elapsed = false;
      this.show("online");
    } else {
      this.watchDelay();
      if (this.elapsed && attempt >= 2 && this.phase === "waiting") this.show("retrying");
    }
  }

  private begin() {
    if (this.gate) return;
    this.gate = new Promise<void>(resolve => { this.resume = resolve; });
    this.watchDelay();
  }

  private watchDelay() {
    if (this.phase !== "online") return;
    this.show("waiting");
    this.slow = setTimeout(() => {
      this.elapsed = true;
      if (Math.max(this.attempt, this.socketAttempts) >= 2 && this.phase === "waiting") this.show("retrying");
    }, 4000);
    this.long = setTimeout(() => { if (!authBlocked(this.phase)) this.show("offline"); }, 30000);
  }

  private schedule() {
    if (this.retry || authBlocked(this.phase)) return;
    const delay = Math.min(15000, 500 * 2 ** this.attempt);
    this.retry = setTimeout(() => {
      this.retry = undefined;
      void this.check();
    }, delay);
  }

  private focus = () => { if (this.gate && !this.phase.startsWith("local-")) void this.check(); };
  retryNow = () => {
    if (this.phase === "offline" && this.local && desktop()) desktopBridge()?.postMessage({ action: "restartService", session: this.bearer });
    if (this.phase.startsWith("local-")) this.renew(true);
    else if (!this.gate) this.recovered();
    else void this.check();
  };

  private renew(manual = false) {
    if (this.timeout) return;
    const shell = desktopBridge();
    if (!shell) { this.show("local-auth"); return; }
    this.timeout = setTimeout(() => {
      this.timeout = undefined;
      this.show(manual ? "local-help" : "local-auth");
    }, 5000);
    shell.postMessage({ action: manual ? "reconnect" : "renewSession" });
  }

  private rotate = (event: Event) => {
    if (!this.local || !desktop()) return;
    const token: unknown = (event as CustomEvent).detail;
    if (typeof token !== "string" || !/^[a-f0-9]{64}$/.test(token)) {
      if (this.timeout) {
        clearTimeout(this.timeout); this.timeout = undefined;
        if (this.phase.startsWith("local-")) this.show("local-help");
        else if (token === "unavailable") this.schedule();
        else this.show("local-auth");
      }
      return;
    }
    clearTimeout(this.timeout); this.timeout = undefined;
    if (token === this.bearer && !this.gate) {
      this.recovered();
      return;
    }
    this.bearer = token;
    sessionStorage.setItem(localTokenKey, token);
    this.finish();
  };

  // Only an account refusal can classify a feature-specific 401 as expiry.
  private async check() {
    if (this.checking || this.timeout || !this.live) return;
    clearTimeout(this.retry); this.retry = undefined;
    this.checking = true;
    this.attempt++;
    if (this.attempt >= 2 && this.elapsed && this.phase === "waiting") this.show("retrying");
    const version = this.version;
    try {
      const owner = await this.probe(this.bearer);
      if (version !== this.version) return;
      if (owner === this.owner) this.finish();
      else this.show(this.local ? "local-auth" : "edge-auth");
    } catch (error) {
      if (version !== this.version) return;
      const e = error as Failure;
      if (e.status === 401 || e.code === "access_session_expired") {
        if (this.local) this.renew();
        else this.show("edge-auth");
      } else this.schedule();
    } finally {
      if (version === this.version) this.checking = false;
    }
  }

  /** Hold reads and explicitly keyed sends behind one recovery. A plain mutation
   * can trigger repair, but is never replayed or silently queued. */
  async run<T>(token: string, replay: boolean, send: (current: string) => Promise<T>, signal?: AbortSignal): Promise<T> {
    if (!this.live || token !== this.key) return send(token);
    const owner = this.owner;
    for (let pass = 0; ; pass++) {
      if (this.gate && replay) await this.gate;
      signal?.throwIfAborted();
      if (!this.live || token !== this.key || this.owner !== owner) throw new DOMException("Session ended", "AbortError");
      const sent = this.bearer, version = this.version;
      try {
        const result = await send(sent);
        if (version === this.version && this.phase === "edge-auth") this.finish();
        return result;
      } catch (error) {
        const e = error as Failure;
        if (signal?.aborted || !this.live) throw error;
        const refused = e.status === 401 || e.code === "access_session_expired";
        if (!refused && !network(e)) throw error;
        if (pass) throw error;
        if (version === this.version && !this.gate) {
          this.begin();
          if (refused) void this.check();
          else this.schedule();
        }
        if (!replay) throw error;
      }
    }
  }
}
export const recovery = new Recovery();
