import { gzipSync, gunzipSync } from "node:zlib";
import { mkdir, rename, rm, writeFile } from "node:fs/promises";
import { readFileSync } from "node:fs";
import { randomUUID } from "node:crypto";
import { join } from "node:path";

const endpoint = "https://models.dev/api.json";
const maxBytes = 32 * 1024 ** 2;
const dimensions = ["input", "output", "cache_read", "cache_write", "reasoning", "input_audio", "output_audio"] as const;
type Rate = Partial<Record<(typeof dimensions)[number], number>>;
type Tier = Rate & { tier: { type: string; size: number } };
export type Price = Rate & { tiers?: Tier[]; context_over_200k?: Rate };
export type Catalog = {
  version: 1;
  fetchedAt: number;
  checkedAt: number;
  etag?: string;
  rows: [string, string, Price | null, Record<string, number> | null][];
};
const valid = (x: unknown): x is number => typeof x === "number" && Number.isFinite(x) && x >= 0;
function checkRate(price: Price) {
  if (!price || typeof price !== "object" || !valid(price.input) || !valid(price.output)) throw Error("invalid_rates");
  for (const key of dimensions) if (key in price && !valid(price[key])) throw Error("invalid_rate");
}
function check(c: Catalog) {
  if (c.version !== 1 || !valid(c.fetchedAt) || !valid(c.checkedAt) || !Array.isArray(c.rows) || !c.rows.length)
    throw Error("invalid_catalog");
  const keys = new Set<string>();
  if (c.etag !== undefined && (typeof c.etag !== "string" || c.etag.length > 512 || /[\r\n]/.test(c.etag)))
    throw Error("invalid_etag");
  for (const [provider, id, cost, limit] of c.rows) {
    if (limit !== null && (typeof limit !== "object" || Array.isArray(limit) || Object.values(limit).some((n) => !valid(n))))
      throw Error("invalid_limit");
    const key = JSON.stringify([provider, id]);
    if (!provider || !id || typeof provider !== "string" || typeof id !== "string" || keys.has(key))
      throw Error("invalid_model");
    keys.add(key);
    if (cost === null) continue;
    checkRate(cost);
    for (const row of cost.tiers ?? []) {
      checkRate(row);
      if (!row.tier?.type || !valid(row.tier.size)) throw Error("invalid_tier");
    }
    if (cost.context_over_200k) checkRate(cost.context_over_200k);
  }
  if (!c.rows.some((row) => row[2])) throw Error("empty_prices");
  return c;
}
export function unpack(bytes: Uint8Array): Catalog {
  return check(JSON.parse(gunzipSync(bytes, { maxOutputLength: maxBytes }).toString()));
}
export function pack(c: Catalog) {
  return gzipSync(JSON.stringify(check(c)), { level: 9 });
}
export async function download(old?: Catalog, signal?: AbortSignal, request = fetch, timeoutMs = 45_000): Promise<Catalog> {
  const timeout = AbortSignal.timeout(timeoutMs);
  const res = await request(endpoint, {
    headers: old?.etag ? { "If-None-Match": old.etag } : {},
    signal: signal ? AbortSignal.any([timeout, signal]) : timeout,
    redirect: "error",
    credentials: "omit",
  });
  if (res.status === 304 && old?.etag) return { ...old, checkedAt: Date.now() };
  if (res.status !== 200 || !res.body) throw Error("prices_unavailable");
  const reader = res.body.getReader(),
    chunks: Uint8Array[] = [];
  let size = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    if ((size += value.length) > maxBytes) {
      await reader.cancel();
      throw Error("prices_oversize");
    }
    chunks.push(value);
  }
  const data = JSON.parse(Buffer.concat(chunks).toString());
  const rows: Catalog["rows"] = [];
  for (const provider of Object.keys(data).sort()) {
    const models = data[provider].models;
    for (const id of Object.keys(models).sort()) {
      const { cost, limit } = models[id];
      rows.push([provider, id, cost ?? null, limit ?? null]);
    }
  }
  const now = Date.now(),
    etag = res.headers.get("etag");
  if (old && rows.filter((row) => row[2]).length < old.rows.filter((row) => row[2]).length / 2)
    throw Error("incomplete_catalog");
  return check({ version: 1, fetchedAt: now, checkedAt: now, ...(etag && { etag }), rows });
}
const index = (catalog?: Catalog) =>
  new Map(catalog?.rows.map(([provider, id, cost]) => [JSON.stringify([provider, id]), cost]));
export type UsageCall = {
  id: string;
  provider?: string | undefined;
  model?: string | undefined;
  input?: number | undefined;
  cached?: number | undefined;
  cacheWrite?: number | undefined;
  output?: number | undefined;
  costUsd?: number | undefined;
  reasoning?: number | undefined;
  inputTotal?: number | undefined;
  partial?: boolean | undefined;
  aggregate?: boolean | undefined;
  at?: number | undefined;
};
// Keep the native model for display. Only these confirmed AGY variants
// share the Google base rate. Do not strip suffixes from arbitrary models.
export function agyPriceModel(model: string) {
  if (model === "gemini-4-neon-high" || model === "gemini-4-neon-xhigh") return "gemini-4-neon";
  return undefined;
}
export class Prices {
  catalog: Catalog | undefined;
  private rates: ReturnType<typeof index>;
  private flight: Promise<void> | undefined;
  private directory: string | undefined;
  constructor(stateDir?: string, snapshot?: Catalog) {
    this.catalog = snapshot;
    if (!snapshot)
      try {
        this.catalog = unpack(readFileSync(new URL("../config/model-prices.json.gz", import.meta.url)));
      } catch {
        /* Token reporting remains available. */
      }
    if (stateDir) {
      this.directory = join(stateDir, "pricing");
      try {
        const disk = unpack(readFileSync(join(this.directory, "catalog.gz")));
        if (!this.catalog || disk.checkedAt > this.catalog.checkedAt) this.catalog = disk;
      } catch {
        /* use the bundled snapshot */
      }
    }
    this.rates = index(this.catalog);
  }
  refresh(signal: AbortSignal, request = fetch) {
    if (!this.directory || (this.catalog && Date.now() - this.catalog.checkedAt < 86400000)) return Promise.resolve();
    const dir = this.directory;
    return (this.flight ??= (async () => {
      const next = await download(this.catalog, signal, request);
      const temp = join(dir, randomUUID());
      await mkdir(dir, { recursive: true, mode: 0o700 });
      try {
        await writeFile(temp, pack(next), { flag: "wx", mode: 0o600 });
        signal.throwIfAborted();
        await rename(temp, join(dir, "catalog.gz"));
        this.catalog = next;
        this.rates = index(next);
      } finally {
        await rm(temp, { force: true });
      }
    })()
      .catch(() => {})
      .finally(() => {
        this.flight = undefined;
      }));
  }
  quote(c: UsageCall) {
    if (valid(c.costUsd)) return { amount: c.costUsd, origin: "reported" as const };
    if (!c.provider || !c.model || c.partial) return;
    const id = c.provider === "google" ? agyPriceModel(c.model) ?? c.model : c.model;
    const price = this.rates.get(JSON.stringify([c.provider, id]));
    if (!price) return;
    const { input, cached, cacheWrite, output } = c;
    if (!valid(input) || !valid(cached) || !valid(cacheWrite) || !valid(output)) return;
    const context = input + cached + cacheWrite;
    let rate: Rate = price;
    if (price.tiers?.length) {
      if (c.aggregate || price.tiers.some((t) => t.tier.type !== "context")) return;
      rate = price.tiers.filter((t) => context > t.tier.size).sort((a, b) => b.tier.size - a.tier.size)[0] ?? price;
    } else if (price.context_over_200k) {
      if (c.aggregate) return;
      if (context > 200000) rate = price.context_over_200k;
    }
    if (
      (cached && rate.cache_read == null) ||
      (cacheWrite && rate.cache_write == null) ||
      (rate.reasoning != null && rate.reasoning !== rate.output && c.reasoning !== 0)
    )
      return;
    const amount =
      (input * rate.input! +
        cached * (rate.cache_read ?? 0) +
        cacheWrite * (rate.cache_write ?? 0) +
        output * rate.output!) /
      1e6;
    if (valid(amount)) return { amount, origin: "catalog" as const };
  }
}
