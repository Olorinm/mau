import { z } from "zod";
import { RouterError } from "@agent-router/server";
import type { DurableStore } from "./store.js";

const fields = {
  "updates.auto": z.boolean(),
  "ui.fontSize": z.enum(["small", "standard", "large"]),
  "ui.readingWidth": z.enum(["standard", "wide"]),
  "session.autoRotate": z.enum(["saving", "balanced", "long", "off"]),
  "threads.autoHideOwnerAfter": z.enum(["2h", "24h", "7d"]),
  "threads.autoHideDelegatedAfter": z.enum(["immediate", "2h", "24h"]),
  "partners.defaultPermissionMode": z.enum(["default", "ask", "auto", "bypass"]),
};
export type Preferences = z.infer<z.ZodObject<typeof fields>>;
type Key = keyof Preferences;
const keys = Object.keys(fields) as Key[];
const defaults: Preferences = {
  "updates.auto": true,
  "ui.fontSize": "standard",
  "ui.readingWidth": "standard",
  "session.autoRotate": "balanced",
  "threads.autoHideOwnerAfter": "24h",
  "threads.autoHideDelegatedAfter": "immediate",
  "partners.defaultPermissionMode": "default",
};
const descriptions: Record<Key, string> = {
  "updates.auto": "自动下载更新，等你确认后重启。",
  "ui.fontSize": "调整对话正文的文字大小。",
  "ui.readingWidth": "宽屏模式适合查看长代码与宽表格，不影响侧栏宽度。",
  "session.autoRotate": "大上下文闲置后自动换新，保留历史记录。",
  "threads.autoHideOwnerAfter": "你发起或参与过的话题在侧栏保留多久。",
  "threads.autoHideDelegatedAfter": "伙伴之间的子任务完成且已读后在侧栏保留多久。",
  "partners.defaultPermissionMode": "新建伙伴执行命令和修改文件时的默认确认方式。",
};
export const preferencePatch = z.strictObject({
  version: z.number().int().nonnegative(),
  changes: z.strictObject(Object.fromEntries(keys.map((k) => [k, fields[k].nullable().optional()]))),
  confirmBypass: z.literal(true).optional(),
});
const collection = "owner_preferences";
function saved(store: DurableStore, owner: string) {
  return store.get<{ version: number; overrides: Partial<Preferences>; permissionChosen?: boolean }>(collection, owner) ?? { version: 0, overrides: {} };
}
// Even an explicit choice of the default removes its override. Remember it across resets.
export function unchosenPermissionVersion(store: DurableStore, owner: string) {
  const current = saved(store, owner);
  if (!current.permissionChosen && current.overrides["partners.defaultPermissionMode"] === undefined) return current.version;
}
export function preferences(store: DurableStore, owner: string): Preferences {
  return { ...defaults, ...saved(store, owner).overrides };
}
export function preferenceView(store: DurableStore, owner: string) {
  const { version, overrides } = saved(store, owner);
  const data = { ...defaults, ...overrides };
  return {
    version,
    data,
    keys: Object.fromEntries(
      keys.map((key) => [
        key,
        {
          value: data[key],
          default: defaults[key],
          allowed: key === "updates.auto" ? [true, false] : fields[key].options,
          description: descriptions[key],
          requiresHuman: key === "partners.defaultPermissionMode" ? ["bypass"] : [],
        },
      ]),
    ),
  };
}
export function patchPreferences(store: DurableStore, owner: string, input: unknown, webOwner: boolean) {
  const { version, changes, confirmBypass } = preferencePatch.parse(input);
  if (changes["partners.defaultPermissionMode"] === "bypass" && (!webOwner || !confirmBypass))
    throw new RouterError("human_confirmation_required", 403);
  return store.transaction(() => {
    const current = saved(store, owner);
    if (version !== current.version) throw new RouterError("preferences_changed", 409);
    const overrides = { ...current.overrides };
    for (const key of keys) {
      const value = changes[key];
      if (value === undefined) continue;
      if (value === null || value === defaults[key]) delete overrides[key];
      else Object.assign(overrides, { [key]: value });
    }
    const permissionChosen = current.permissionChosen || Object.hasOwn(changes, "partners.defaultPermissionMode");
    store.set(collection, owner, { version: version + 1, overrides, permissionChosen });
    return preferenceView(store, owner);
  });
}

const hours = { immediate: 0, "2h": 2, "24h": 24, "7d": 168 };
export function threadRetention(p: Preferences, delegated: boolean) {
  return hours[p[delegated ? "threads.autoHideDelegatedAfter" : "threads.autoHideOwnerAfter"]] * 3_600_000;
}

export function recruitmentMode(store: DurableStore, owner: string, explicit?: Preferences["partners.defaultPermissionMode"]) {
  return explicit ?? preferences(store, owner)["partners.defaultPermissionMode"];
}
