import { z } from "zod";
import { RouterError, type WorkSessions } from "@agent-router/server";
import type { DurableStore } from "./store.js";

type SpeedSetting = "serviceTier" | "fastMode";
interface SpeedOption { id: string; value: string | boolean }
interface Selection { model?: string; effort?: string; speed?: string }
/** Per-model choices reported by the Host. Speed IDs stay stable across native string and boolean values. */
export interface ModelOption {
  id: string; label: string; description?: string; efforts: string[]; defaultEffort?: string;
  speeds?: SpeedOption[]; defaultSpeed?: string;
}
export interface ModelSettingsView {
  kernel?: string;
  /** The runtime's configured model, used when the owner selects none. */
  defaultModel?: string;
  models: ModelOption[];
  /** Every level some model of the kernel has; a model lists its own. */
  efforts: string[];
  /** The name the kernel's Host gives the setting that takes a level; `effort` when it names none. */
  effortSetting?: string;
  speedSetting?: SpeedSetting;
  selection: Selection;
  /** A selection the kernel no longer offers, which was cleared: the partner uses the kernel's default instead. */
  cleared?: Selection;
  /** `live`: read from the running kernel now. `saved`: the last reading, because the environment is not running. */
  source: "live" | "saved" | "none";
}
/** `effortSetting`: the name the kernel's Host gives the setting that takes a level (`effort` when it names none). */
type Reading = Omit<ModelSettingsView, "selection" | "cleared" | "source">;

interface Menu { key: string; binding: string; ready: boolean }
interface SavedMenu { reading: Reading; at: number; binding?: string }

const kernels = "model_settings_kernel_readings";
/** How long what a kernel reported is used without asking it again, when no partner's own settings are read. */
const KERNEL_READING_MS = 10 * 60_000;
const text = z.string().min(1).max(200);
const speedValue = z.union([text, z.boolean()]);
const description = z.object({
  kernel: z.string().optional(), model: z.string().optional(),
  // The harness's own menu, with the levels it states for each model, and the setting that takes one.
  modelOptions: z.array(z.object({ id: text, displayName: z.string().optional(), efforts: z.array(z.string()).optional(), defaultEffort: z.string().optional(),
    speeds: z.array(speedValue).optional(), defaultSpeed: speedValue.optional() }).passthrough()),
  speedSetting: z.enum(["fastMode", "serviceTier"]).optional(),
  effortSetting: z.string().min(1).max(64).optional(),
  native: z.object({ models: z.unknown().optional() }).passthrough().optional(),
}).passthrough();
/** Codex's rows are `{ model, description }`, the Claude SDK's `{ value, description }`. */
const catalogEntry = z.object({
  id: z.string().optional(), model: z.string().optional(), value: z.string().optional(), description: z.string().optional(),
}).passthrough();
export const modelSelectionInput = z.object({ model: text.optional(), effort: text.optional(), speed: text.optional() }).strict();
const strings = (values: unknown[] | undefined) => (values ?? []).filter((value): value is string => typeof value === "string" && value.length > 0 && value.length <= 200);
const EFFORT = "effort";
function speedId(value: string | boolean) {
  if (value === true || value === "priority") return "fast";
  if (value === false || value === "normal" || value === "default") return "standard";
  return value;
}
function speedsFor(view: Reading, model?: string) {
  return view.models.find(option => option.id === (model ?? view.defaultModel))?.speeds ?? [];
}
/** The setting of Router's default settings that holds a partner's level. */
export const effortKey = (reading: { effortSetting?: string } | undefined) => reading?.effortSetting ?? EFFORT;
/**
 * A kernel's own menu as its Host read it (`modelOptions`): each model, and the levels the kernel states for that model.
 * Nothing is taken from a list a person wrote. A model the kernel states no levels for has none to choose here, and
 * what the kernel does without a choice is the kernel's. The native rows add what only they carry: a description.
 */
export function readModelOptions(discovered: unknown): Reading {
  const parsed = description.safeParse(discovered);
  if (!parsed.success) throw new RouterError("model_settings_unavailable", 409);
  const { kernel, model, modelOptions, effortSetting, speedSetting, native } = parsed.data;
  const listed = native?.models && typeof native.models === "object" && !Array.isArray(native.models) ? (native.models as { data?: unknown }).data : native?.models;
  const described = new Map<string, string>();
  for (const item of Array.isArray(listed) ? listed : []) {
    const entry = catalogEntry.safeParse(item);
    const id = entry.success ? entry.data.model ?? entry.data.value ?? entry.data.id : undefined;
    if (entry.success && id && entry.data.description && !described.has(id)) described.set(id, entry.data.description.slice(0, 500));
  }
  const models = modelOptions.map((option): ModelOption => {
    const efforts = strings(option.efforts), about = described.get(option.id);
    const speeds = speedSetting ? option.speeds?.map(value => ({ id: speedId(value), value })) : undefined;
    const defaultSpeed = speeds?.find(speed => speed.value === option.defaultSpeed)?.id;
    return {
      id: option.id, label: option.displayName || option.id, ...(about ? { description: about } : {}), efforts,
      ...(option.defaultEffort && efforts.includes(option.defaultEffort) ? { defaultEffort: option.defaultEffort } : {}),
      ...(speeds?.length ? { speeds } : {}), ...(defaultSpeed ? { defaultSpeed } : {}),
    };
  });
  return { ...(speedSetting ? { speedSetting } : {}), ...(kernel ? { kernel } : {}), ...(model ? { defaultModel: model } : {}), models,
    efforts: [...new Set(models.flatMap(option => option.efforts))], ...(effortSetting ? { effortSetting } : {}) };
}

/** The owner's model, effort and speed for one partner. Router stores it and sends it with every turn; Host checks it against the kernel's menu. */
export class ModelSettings {
  constructor(private readonly store: DurableStore,
    private readonly sessions: (owner: string, agentId: string) => Promise<WorkSessions>,
    private readonly menu: (agentId: string, kernel?: string) => Menu | undefined = () => undefined) {}

  private savedMenu(key: string, binding?: string) {
    const saved = this.store.get<SavedMenu>(kernels, key);
    if (saved && saved.binding === binding) return saved;
  }

  async view(owner: string, agentId: string): Promise<ModelSettingsView> {
    const work = await this.sessions(owner, agentId);
    let reading: Reading | undefined, source: ModelSettingsView["source"] = "live";
    const menu = this.menu(agentId);
    try {
      reading = readModelOptions(await work.discover());
      this.store.set(kernels, menu?.key ?? agentId, { reading, binding: menu?.binding, at: Date.now() });
    } catch {
      reading = this.savedMenu(menu?.key ?? agentId, menu?.binding)?.reading;
      source = reading ? "saved" : "none";
    }
    const key = effortKey(reading), saved = work.defaultSettings(), selection: ModelSettingsView["selection"] = {};
    if (typeof saved.model === "string") selection.model = saved.model;
    if (typeof saved[key] === "string") selection.effort = saved[key];
    const savedSpeed = reading?.speedSetting && saved[reading.speedSetting];
    if (typeof savedSpeed === "string" || typeof savedSpeed === "boolean") selection.speed = speedId(savedSpeed);
    // Router sends the selection with every turn and Host refuses one the kernel does not offer. A selection the
    // kernel has just been seen to drop is cleared, so the partner works on with the kernel's default.
    const cleared: NonNullable<ModelSettingsView["cleared"]> = {};
    if (reading && source === "live") {
      if (selection.model && !reading.models.some(option => option.id === selection.model)) { cleared.model = selection.model; delete selection.model; }
      const offered = reading.models.find(option => option.id === (selection.model ?? reading!.defaultModel))?.efforts;
      if (selection.effort && (cleared.model || (offered && !offered.includes(selection.effort)))) { cleared.effort = selection.effort; delete selection.effort; }
      if (selection.speed && (cleared.model || !speedsFor(reading, selection.model).some(speed => speed.id === selection.speed))) {
        cleared.speed = selection.speed;
        delete selection.speed;
      }
      if (Object.keys(cleared).length) this.write(work, reading, selection);
    }
    return { ...(reading ?? { models: [], efforts: [] }), selection, ...(Object.keys(cleared).length ? { cleared } : {}), source };
  }

  /** Keep the other default settings Router holds; the level goes under the name the kernel's Host gives it. */
  private write(work: WorkSessions, reading: Reading, selection: Selection) {
    const key = effortKey(reading);
    const { model: _model, [EFFORT]: _effort, [key]: _level, ...rest } = work.defaultSettings();
    if (reading.speedSetting) {
      const speed = speedsFor(reading, selection.model).find(option => option.id === selection.speed);
      if (speed) rest[reading.speedSetting] = speed.value;
      else delete rest[reading.speedSetting];
    }
    work.setDefaultSettings({ ...rest, ...(selection.model ? { model: selection.model } : {}), ...(selection.effort ? { [key]: selection.effort } : {}) });
  }

  async select(owner: string, agentId: string, input: unknown): Promise<ModelSettingsView> {
    const change = modelSelectionInput.parse(input), { cleared: _cleared, ...current } = await this.view(owner, agentId);
    if (current.source === "none") throw new RouterError("model_settings_unavailable", 409);
    const model = change.model ?? current.selection.model;
    if (model !== undefined && !current.models.some(option => option.id === model)) throw new RouterError("model_not_available", 400);
    const efforts = current.models.find(option => option.id === (model ?? current.defaultModel))?.efforts ?? current.efforts;
    const keep = current.selection.effort;
    const effort = change.effort ?? (keep && efforts.includes(keep) ? keep : undefined);
    if (effort !== undefined && !efforts.includes(effort)) throw new RouterError("effort_not_available", 400);
    const speeds = speedsFor(current, model);
    const speed = speeds.find(option => option.id === (change.speed ?? current.selection.speed));
    if (change.speed !== undefined && !speed) throw new RouterError("speed_not_available", 400);
    const selection = { ...(model ? { model } : {}), ...(effort ? { effort } : {}), ...(speed ? { speed: speed.id } : {}) };
    this.write(await this.sessions(owner, agentId), current, selection);
    return { ...current, selection };
  }

  /**
   * What a kernel of an environment offers, for choosing it for a new partner: nobody's selection. `holder` is the
   * partner that has the environment. A kernel starts to answer, so a reading is kept for ten minutes; when the
   * environment cannot be asked, the last reading is returned as `saved`. The readings are removed with the holder's
   * other product records when it is deleted.
   */
  async kernelView(holder: string, kernel: string, discover: () => Promise<unknown>): Promise<ModelSettingsView> {
    const menu = this.menu(holder, kernel), key = menu?.key ?? `${holder}:${kernel}`;
    const prior = this.savedMenu(key, menu?.binding);
    if (prior && Date.now() - prior.at < KERNEL_READING_MS)
      return { ...prior.reading, selection: {}, source: menu?.ready === false ? "saved" : "live" };
    try {
      const reading = readModelOptions(await discover());
      this.store.set(kernels, key, { reading, binding: menu?.binding, at: Date.now() });
      return { ...reading, selection: {}, source: "live" };
    } catch { return prior ? { ...prior.reading, selection: {}, source: "saved" } : { models: [], efforts: [], selection: {}, source: "none" }; }
  }

  /** Read a previously observed Host menu without starting a kernel or changing the selection. */
  cachedMenu(agentId: string) {
    const menu = this.menu(agentId);
    return this.savedMenu(menu?.key ?? agentId, menu?.binding)?.reading;
  }

  /** The runtime's own model as it was last read for the agent, without asking its Host. */
  defaultModel(agentId: string) {
    const menu = this.menu(agentId);
    return (this.savedMenu(menu?.key ?? agentId, menu?.binding)?.reading)?.defaultModel;
  }
  /** The same for a kernel of the environment `holder` has, as `kernelView` last read it. */
  kernelDefaultModel(holder: string, kernel: string) {
    return this.savedMenu(`${holder}:${kernel}`, this.menu(holder, kernel)?.binding)?.reading.defaultModel;
  }

  /** The setting that holds the agent's level, as its kernel's Host last named it. */
  effortSetting(agentId: string) {
    const menu = this.menu(agentId);
    return effortKey(this.savedMenu(menu?.key ?? agentId, menu?.binding)?.reading);
  }

  forget(agentId: string) {
    for (const { id } of this.store.entries(kernels))
      if (id === agentId || id.startsWith(agentId + ":")) this.store.delete(kernels, id);
  }
}
