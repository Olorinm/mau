import { setImmediate as yieldLoop } from "node:timers/promises";

/** Hints are coalesced. Only a started consumer runs automatically. Manual ticks still work in isolation. */
export class WakeLoop {
  private timer: NodeJS.Timeout | undefined;
  private pending: Promise<void> | undefined;
  private dirty = false;
  private sweep = false;
  private stopped = false;
  constructor(private readonly scan: (sweep: boolean) => Promise<void>) {}
  start(interval: number) {
    if (this.timer || this.stopped) return;
    this.timer = setInterval(() => this.schedule(true), interval).unref();
    this.schedule(true);
  }
  wake() { if (this.timer && !this.stopped) this.schedule(false); }
  private schedule(sweep: boolean) {
    this.dirty = true;
    this.sweep ||= sweep;
    void this.tick(false).catch(() => { /* Durable work remains for the next sweep. */ });
  }
  tick(manual = true) {
    if (this.stopped) return Promise.resolve();
    if (this.pending) return this.pending;
    this.dirty = true;
    this.sweep ||= manual;
    return this.pending = this.run();
  }
  private async run() {
    try {
      while (this.dirty && !this.stopped) {
        await yieldLoop();
        if (this.stopped) break;
        this.dirty = false;
        const sweep = this.sweep;
        this.sweep = false;
        await this.scan(sweep);
      }
    } finally {
      this.pending = undefined;
      if (this.dirty && !this.stopped) this.schedule(false);
    }
  }
  idle() { return this.pending; }
  async close() {
    this.stopped = true;
    clearInterval(this.timer);
    await this.pending;
  }
}
