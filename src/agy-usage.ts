import { lstat } from "node:fs/promises";
import { basename, join, resolve } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { agyPriceModel, type UsageCall } from "./pricing.js";

export interface AgyStep {
  index: number;
  checkpoint: boolean;
  call: UsageCall;
}

// Read one singular protobuf field. Skip unrelated values, rejecting truncated,
// repeated or wrong-wire evidence instead of choosing between alternatives.
function field(bytes: Uint8Array, key: number) {
  let offset = 0,
    found: Uint8Array | number | undefined;
  function uint() {
    let value = 0;
    for (let shift = 0; shift <= 63 && offset < bytes.length; shift += 7) {
      const b = bytes[offset++]!;
      if (shift === 63 && b > 1) break;
      value += (b & 127) * 2 ** shift;
      if (b < 128) return value;
    }
    throw Error("invalid_varint");
  }
  while (offset < bytes.length) {
    const tag = uint(),
      wire = tag & 7;
    if (tag < 8 || tag > 0xffffffff) throw Error("invalid_tag");
    const wanted = tag >>> 3 === key >>> 3;
    if (wanted && (tag !== key || found !== undefined)) throw Error("ambiguous_field");
    if (wire === 0) {
      const value = uint();
      if (wanted) found = value;
    } else {
      const length = wire === 2 ? uint() : wire === 1 ? 8 : wire === 5 ? 4 : -1;
      if (length < 0 || length > bytes.length - offset) throw Error("invalid_length");
      if (wanted) found = bytes.subarray(offset, offset + length);
      offset += length;
    }
  }
  return found;
}

export async function resolveCheckpoints(path: string, steps: AgyStep[]) {
  if (!steps.some((s) => s.checkpoint && !s.call.model)) return;
  const id = basename(resolve(path, "../../.."));
  const dir = resolve(path, "../../../../../conversations");
  const file = join(dir, id + ".db");
  let db: DatabaseSync | undefined;
  try {
    if (!(await lstat(dir)).isDirectory() || !(await lstat(file)).isFile()) return;
    db = new DatabaseSync(file, { readOnly: true, timeout: 200 });
    db.exec("BEGIN");
    const lookup = db.prepare("SELECT step_type,metadata FROM steps WHERE idx=?");
    const seen = new Set<number>(),
      duplicates = new Set<number>();
    for (const { index } of steps) {
      if (seen.has(index)) duplicates.add(index);
      seen.add(index);
    }
    const names = new Map<number, Set<string>>();
    const missing = new Map<UsageCall, number>();
    for (const { index, checkpoint, call } of steps) {
      if (duplicates.has(index)) continue;
      const row = lookup.get(index);
      if (row?.step_type !== (checkpoint ? 23 : 15) || !(row.metadata instanceof Uint8Array)) continue;
      const usage = field(row.metadata, (9 << 3) | 2);
      if (!(usage instanceof Uint8Array)) continue;
      const model = field(usage, 1 << 3);
      if (typeof model !== "number" || model <= 0 || model > 0x7fffffff) continue;
      if (checkpoint) {
        if (!call.model) missing.set(call, model);
      } else if (call.model) {
        const values = names.get(model) ?? new Set<string>();
        values.add(call.model);
        names.set(model, values);
      }
    }
    for (const [call, code] of missing) {
      const values = names.get(code);
      if (values?.size !== 1) continue;
      const [name] = values;
      if (!name) continue;
      if (agyPriceModel(name)) {
        if (call.provider && call.provider !== "google") continue;
        call.provider = "google";
      }
      call.model = name;
    }
  } catch {
    // Optional native evidence may be absent, locked or in a different format.
  } finally {
    db?.close();
  }
}
