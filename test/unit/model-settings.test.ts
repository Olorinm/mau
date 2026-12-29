import { afterEach, expect, it } from "vitest";
import type { WorkSessions } from "@agent-router/server";
import { ModelSettings, readModelOptions } from "../../src/model-settings.js";
import { DurableStore } from "../../src/store.js";

const stores: DurableStore[] = [];
afterEach(() => stores.splice(0).forEach(store => store.close()));

/** What Agent Host's discovery returns for a runtime: the harness's own menu, with the levels it states for each model. */
const codex = {
  id: "personal", kernel: "codex", model: "large", effortSetting: "effort", modelCatalog: ["large", "small", "plain"],
  modelOptions: [
    { id: "large", displayName: "Large", efforts: ["low", "medium", "high", "xhigh"], defaultEffort: "medium" },
    { id: "small", displayName: "Small", efforts: ["low"] },
    // The harness states no levels for this model.
    { id: "plain" },
  ],
  native: { models: { data: [{ id: "large", model: "large", displayName: "Large", description: "Careful work." }], nextCursor: null } },
};

function setup(discovered: unknown = codex) {
  const store = new DurableStore(":memory:", "models"); stores.push(store);
  const state = { discovered, running: true, saved: {} as Record<string, unknown>, owners: [] as string[] };
  const work = {
    discover: async () => { if (!state.running) throw new Error("environment_not_ready"); return state.discovered; },
    defaultSettings: () => state.saved,
    setDefaultSettings: (value: Record<string, unknown>) => { state.saved = value; return value; },
  } as unknown as WorkSessions;
  const settings = new ModelSettings(store, async (owner) => { state.owners.push(owner); if (owner !== "alice") throw new Error("not_owned"); return work; });
  return { settings, state };
}

it("lists the models the kernel offers with the levels it states for each, and nothing a person listed", () => {
  expect(readModelOptions(codex)).toEqual({ kernel: "codex", defaultModel: "large", effortSetting: "effort", efforts: ["low", "medium", "high", "xhigh"], models: [
    { id: "large", label: "Large", description: "Careful work.", efforts: ["low", "medium", "high", "xhigh"], defaultEffort: "medium" },
    { id: "small", label: "Small", efforts: ["low"] },
    { id: "plain", label: "plain", efforts: [] },
  ] });
  // A list a person wrote is not a menu: without the harness's own, nothing is selectable.
  expect(() => readModelOptions({ kernel: "codex", allowedSettings: { model: { values: ["large"] }, effort: { values: ["high"] } }, native: codex.native }))
    .toThrow("model_settings_unavailable");
  expect(() => readModelOptions("unexpected")).toThrow("model_settings_unavailable");
});

it("saves a valid choice through Router, refuses values outside the options and keeps the last reading while the environment sleeps", async () => {
  const { settings, state } = setup();
  await expect(settings.view("bob", "agent")).rejects.toThrow("not_owned");
  expect(await settings.view("alice", "agent")).toMatchObject({ source: "live", selection: {}, defaultModel: "large" });
  await expect(settings.select("alice", "agent", { model: "hidden" })).rejects.toThrow("model_not_available");
  await expect(settings.select("alice", "agent", { effort: "ultra" })).rejects.toThrow("effort_not_available");
  await expect(settings.select("alice", "agent", { model: "small", effort: "high" })).rejects.toThrow("effort_not_available");
  await expect(settings.select("alice", "agent", { provider: "other" })).rejects.toThrow();
  expect(state.saved).toEqual({});
  state.saved = { serviceTier: "fast" };
  expect((await settings.select("alice", "agent", { model: "small", effort: "low" })).selection).toEqual({ model: "small", effort: "low" });
  expect(state.saved).toEqual({ serviceTier: "fast", model: "small", effort: "low" });
  // Sleeping: the saved reading still answers, and a choice can still be changed against it.
  state.running = false;
  expect(await settings.view("alice", "agent")).toMatchObject({ source: "saved", selection: { model: "small", effort: "low" }, models: [{ id: "large" }, { id: "small" }, { id: "plain" }] });
  await expect(settings.select("alice", "agent", { model: null })).rejects.toThrow();
  expect((await settings.select("alice", "agent", { model: "large", effort: "high" })).selection).toEqual({ model: "large", effort: "high" });
  expect(state.saved).toEqual({ serviceTier: "fast", model: "large", effort: "high" });
  expect((await settings.select("alice", "agent", { model: "small" })).selection).toEqual({ model: "small" });
  expect(state.saved).toEqual({ serviceTier: "fast", model: "small" });
  settings.forget("agent");
  expect(await settings.view("alice", "agent")).toMatchObject({ source: "none", models: [], efforts: [] });
  await expect(settings.select("alice", "agent", { effort: "high" })).rejects.toThrow("model_settings_unavailable");
});

it("keeps provider-qualified choices as the kernel names them and honors an empty menu", () => {
  expect(readModelOptions({ ...codex, modelOptions: [] }).models).toEqual([]);
  expect(readModelOptions({ kernel: "pi", modelOptions: [{ id: "one/shared" }, { id: "two/shared" }] }).models.map(m => m.id)).toEqual(["one/shared", "two/shared"]);
});

it("shares one runtime's native reading with a sleeping partner and discards it on environment replacement", async () => {
  const store = new DurableStore(":memory:", "shared-menu"); stores.push(store);
  let binding = "first";
  const settings = new ModelSettings(store, async () => ({
    discover: async () => { throw new Error("sleeping"); }, defaultSettings: () => ({}),
  } as unknown as WorkSessions), () => ({ key: "holder:agy", binding, ready: false }));
  await settings.kernelView("holder", "agy", async () => ({ kernel: "agy", modelOptions: [{ id: "native-choice" }] }));
  expect(await settings.view("alice", "partner")).toMatchObject({ source: "saved", models: [{ id: "native-choice" }] });
  expect((await settings.kernelView("holder", "agy", async () => { throw Error(); })).source).toBe("saved");
  binding = "replacement";
  expect(await settings.view("alice", "partner")).toMatchObject({ source: "none", models: [] });
});

/** A kernel that names its level setting in its own word. */
const pi = {
  id: "pi", kernel: "pi", effortSetting: "thinkingLevel", modelCatalog: ["one/thinker", "one/plain", "two/silent"],
  modelOptions: [
    { id: "one/thinker", displayName: "Thinker (one)", efforts: ["off", "low", "high", "max"], defaultEffort: "high" },
    { id: "one/plain", displayName: "Plain (one)", efforts: ["off"] },
    // The harness states nothing for this model.
    { id: "two/silent" },
  ],
};

it("reads each model's levels as the kernel states them, and saves a level under the kernel's own setting", async () => {
  expect(readModelOptions(pi)).toEqual({ kernel: "pi", effortSetting: "thinkingLevel", efforts: ["off", "low", "high", "max"], models: [
    { id: "one/thinker", label: "Thinker (one)", efforts: ["off", "low", "high", "max"], defaultEffort: "high" },
    { id: "one/plain", label: "Plain (one)", efforts: ["off"] },
    { id: "two/silent", label: "two/silent", efforts: [] },
  ] });
  const { settings, state } = setup(pi);
  await expect(settings.select("alice", "agent", { model: "one/plain", effort: "max" })).rejects.toThrow("effort_not_available");
  // A level saved before the Host named its setting is not left behind under the old name.
  state.saved = { effort: "low", fastMode: "auto" };
  expect((await settings.select("alice", "agent", { model: "one/thinker", effort: "max" })).selection).toEqual({ model: "one/thinker", effort: "max" });
  expect(state.saved).toEqual({ fastMode: "auto", model: "one/thinker", thinkingLevel: "max" });
  expect(await settings.view("alice", "agent")).toMatchObject({ selection: { model: "one/thinker", effort: "max" }, effortSetting: "thinkingLevel" });
  expect(settings.effortSetting("agent")).toBe("thinkingLevel");
  expect(settings.effortSetting("never-read")).toBe("effort");
});

it("preserves a selection the kernel is seen to have dropped, and keeps it while the kernel cannot be asked", async () => {
  const { settings, state } = setup(pi);
  await settings.select("alice", "agent", { model: "one/thinker", effort: "max" });
  // Asleep: nothing is known to have changed.
  state.running = false;
  expect(await settings.view("alice", "agent")).toMatchObject({ source: "saved", selection: { model: "one/thinker", effort: "max" } });
  expect(state.saved).toEqual({ model: "one/thinker", thinkingLevel: "max" });
  // The model keeps its place but no longer has the level.
  state.running = true;
  state.discovered = { ...pi, modelOptions: [{ id: "one/thinker", efforts: ["off", "low", "high"] }, pi.modelOptions[1]] };
  const narrowed = await settings.view("alice", "agent");
  expect(narrowed).toMatchObject({ source: "live", selection: { model: "one/thinker" }, unavailable: { effort: "max" } });
  expect(narrowed.selection.effort).toBe("max");
  expect(state.saved).toEqual({ model: "one/thinker", thinkingLevel: "max" });
  // A missing model remains selected until the owner changes it.
  state.saved = { model: "one/thinker", thinkingLevel: "low", fastMode: "auto" };
  state.discovered = { ...pi, modelCatalog: ["one/plain"], modelOptions: [pi.modelOptions[1]] };
  expect(await settings.view("alice", "agent")).toMatchObject({ selection: {}, unavailable: { model: "one/thinker", effort: "low" } });
  expect(state.saved).toEqual({ model: "one/thinker", thinkingLevel: "low", fastMode: "auto" });
  expect((await settings.view("alice", "agent")).unavailable?.model).toBe("one/thinker");
});

const speedMenu = {
  ...codex, speedSetting: "serviceTier",
  modelOptions: [
    { ...codex.modelOptions[0], speeds: ["default", "priority", "ultrafast"], defaultSpeed: "priority" },
    { ...codex.modelOptions[1], speeds: ["default", "priority"] }, codex.modelOptions[2],
  ],
};

it("stores speed independently and preserves the selection when the model stops offering it", async () => {
  const { settings, state } = setup(speedMenu);
  expect((await settings.view("alice", "agent")).models[0]).toMatchObject({ defaultSpeed: "fast",
    speeds: [{ id: "standard" }, { id: "fast" }, { id: "ultrafast" }] });
  state.saved = { outputSchema: { type: "object" } };
  await settings.select("alice", "agent", { speed: "fast" });
  await settings.select("alice", "agent", { effort: "high" });
  expect(state.saved).toEqual({ effort: "high", serviceTier: "priority", outputSchema: { type: "object" } });
  await settings.select("alice", "agent", { speed: "standard" });
  expect(state.saved).toMatchObject({ effort: "high", serviceTier: "default" });
  await expect(settings.select("alice", "agent", { model: "small", speed: "ultrafast" })).rejects.toThrow("speed_not_available");
  await settings.select("alice", "agent", { speed: "ultrafast" });
  expect((await settings.select("alice", "agent", { model: "small" })).selection).toEqual({ model: "small" });
  expect(state.saved).toEqual({ model: "small", outputSchema: { type: "object" } });
  await settings.select("alice", "agent", { speed: "fast" });
  state.running = false;
  expect((await settings.view("alice", "agent")).selection.speed).toBe("fast");
  state.running = true;
  state.discovered = { ...speedMenu, modelOptions: codex.modelOptions };
  expect((await settings.view("alice", "agent")).unavailable).toEqual({ speed: "fast" });
  expect(state.saved).toHaveProperty("serviceTier", "priority");
  await expect(settings.select("alice", "agent", { speed: "fast" })).rejects.toThrow("speed_not_available");
});

it.each([
  ["claude", false, true], ["hermes", "normal", "fast"], ["openclaw", false, true],
])("%s preserves native Standard and Fast values on the partner", async (kernel, standard, fast) => {
  const { settings, state } = setup({ kernel, speedSetting: "fastMode", model: "one",
    modelOptions: [{ id: "one", speeds: [standard, fast], defaultSpeed: standard }] });
  expect((await settings.view("alice", "agent")).models[0]?.defaultSpeed).toBe("standard");
  await settings.select("alice", "agent", { speed: "fast" });
  expect(state.saved).toEqual({ fastMode: fast });
  await settings.select("alice", "agent", { speed: "standard" });
  expect(state.saved).toEqual({ fastMode: standard });
  expect((await settings.view("alice", "agent")).selection.speed).toBe("standard");
});

it("reads the selection before dismissal can close the runtime during discovery", async () => {
  const store = new DurableStore(":memory:", "models"); stores.push(store);
  let closed = false;
  const work = {
    defaultSettings() {
      if (closed) throw new Error("database is not open");
      return { model: "small" };
    },
    async discover() { closed = true; return codex; },
  } as unknown as WorkSessions;
  const settings = new ModelSettings(store, async () => work);
  expect(await settings.view("alice", "agent")).toMatchObject({ source: "live", selection: { model: "small" } });
});
