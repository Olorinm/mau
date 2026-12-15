import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { setTimeout as delay } from "node:timers/promises";
import { promisify } from "node:util";
import { z } from "zod";
import { RouterError } from "@agent-router/server";
import { dutySchema, type EnvironmentManager } from "./environments.js";
import { act, guideView, welcome } from "./onboarding.js";
import type { ModelSettings, ModelOption } from "./model-settings.js";
import type { DurableStore } from "./store.js";
import { preferences } from "./preferences.js";
import { preflight } from "./cli/preflight.js";

const spec = z.object({
  role: z.enum(["leader", "advisor", "engineer"]),
  name: z.string().min(1),
  duty: dutySchema,
  figure: z.string(),
  kernels: z.array(z.string()).min(1),
  models: z.record(z.string(), z.array(z.string())),
  effort: z.string().optional(),
});
const template = () =>
  z
    .array(spec)
    .length(3)
    .parse(JSON.parse(readFileSync(new URL("../config/starter-teams.json", import.meta.url), "utf8")).starter);
export const teamInput = z.strictObject({ template: z.enum(["starter", "blank"]), key: z.string().min(1).max(128) });
export const loginInput = z.strictObject({ kernel: z.enum(["agy", "claude", "codex"]) });
const loginCommands: Record<z.infer<typeof loginInput>["kernel"], string> = {
  agy: "agy login",
  claude: "claude auth login",
  codex: "codex login",
};
const runFile = promisify(execFile);
const collection = "starter_teams";
interface Member {
  id: string;
  kernel: string;
  ready?: boolean;
  fallback?: boolean;
  model?: string;
  source?: string;
}
interface Team {
  id: string;
  profileId: string;
  members: Record<string, Member>;
  complete: boolean;
  appliedKeys?: string[];
}
interface Agent {
  id: string;
  name: string;
}
export function matchModel(queue: string[], models: ModelOption[]) {
  for (const item of queue) {
    const model = models.find((m) => (item.endsWith("*") ? m.id.startsWith(item.slice(0, -1)) : m.id === item));
    if (model) return model;
  }
}
export function assign(available: string[], existing: Record<string, Member> = {}) {
  const seats = template(),
    used = new Set(Object.values(existing).map((member) => member.kernel));
  const limit = available.length > 1 ? 3 : available.length ? 2 : 0;
  const single = available[0] === "codex" ? "engineer" : "advisor";
  return seats.map(({ role, name, duty, figure, kernels, models, effort }) => {
    const prior = existing[role],
      choices = kernels.filter((k) => available.includes(k));
    const waiting = !prior && (!limit || (limit === 2 && role !== "leader" && role !== single));
    const kernel =
      prior?.kernel ??
      (waiting
        ? undefined
        : role === "engineer" && used.size < 2
          ? (choices.find((k) => !used.has(k)) ?? choices[0])
          : choices[0]);
    if (kernel) used.add(kernel);
    const preferred = kernels[0]!;
    return {
      role,
      name,
      duty,
      figure,
      kernel,
      preferred,
      agentId: prior?.id,
      model: prior?.model,
      modelSource: prior?.source ?? "unknown",
      queue: (kernel && models[kernel]) || [],
      effort,
      state: !kernel ? "waiting" : kernel === preferred ? "active" : "fallback",
    };
  });
}
export class StarterTeams {
  private pending = new Map<string, { template: string; result: Promise<unknown> }>();
  private probe?: { until: number; result: ReturnType<typeof preflight> };
  constructor(
    private store: DurableStore,
    private env: EnvironmentManager,
    private models: ModelSettings,
    private service: { agents(owner: string): Agent[]; create(owner: string, name: string): Promise<Agent> },
    private dismissed: (id: string) => boolean,
    private native: boolean,
    private enabled: boolean,
  ) {}
  private team(owner: string) {
    return this.store.get<Team>(collection, owner);
  }
  async doctor(owner: string) {
    const profiles = this.env.profiles(owner);
    const offered = [...new Set(profiles.flatMap((p) => [p.kernel, ...p.otherKernels.map((k) => k.kernel)]))];
    const known = new Map<string, NonNullable<ReturnType<ModelSettings["cachedMenu"]>>>();
    for (const agent of this.service.agents(owner)) {
      const kernel = this.env.kernel(agent.id);
      const menu = kernel && this.models.cachedMenu(agent.id);
      if (kernel && menu && !this.dismissed(agent.id)) known.set(kernel, menu);
    }
    const describe = (item: { kernel: string; installed: boolean; auth: string; modelSource: string }) => {
      const cached = known.get(item.kernel);
      return {
        ...item,
        offered: offered.includes(item.kernel),
        ...(cached ? { modelSource: "saved", models: cached.models, defaultModel: cached.defaultModel } : {}),
      };
    };
    if (!this.native)
      return {
        kernels: offered.map((kernel) => describe({ kernel, installed: true, auth: "unknown", modelSource: "unknown" })),
        warnings: [],
      };
    if (!this.probe || this.probe.until < Date.now()) this.probe = { until: Date.now() + 30_000, result: preflight() };
    const result = await this.probe.result;
    return { ...result, kernels: result.kernels.map(describe) };
  }
  async plan(owner: string) {
    const team = this.team(owner),
      report = await this.doctor(owner);
    const available = report.kernels.filter((k) => k.installed && k.auth !== "unauthenticated").map((k) => k.kernel);
    const choices = this.env
      .profiles(owner)
      .map((p) => ({
        id: p.id,
        kernel: p.kernel,
        kernels: [p.kernel, ...p.otherKernels.map((k) => k.kernel)].filter(
          (k) => available.includes(k) && ["agy", "codex", "claude"].includes(k),
        ),
      }));
    const profile = team
      ? choices.find((p) => p.id === team.profileId)
      : choices
          .filter((p) => p.kernels.includes(p.kernel))
          .sort(
            (a, b) =>
              b.kernels.length - a.kernels.length ||
              ["agy", "codex", "claude"].indexOf(a.kernel) - ["agy", "codex", "claude"].indexOf(b.kernel),
          )[0];
    const kernels = profile?.kernels ?? [];
    const seats = assign(kernels, team?.members);
    // A non-native profile can offer other kernels without allowing them as the holder.
    if (profile && !team && seats[0]!.kernel !== profile.kernel) {
      const leader = seats[0]!;
      leader.kernel = profile.kernel;
      leader.state = leader.kernel === leader.preferred ? "active" : "fallback";
      leader.queue = template()[0]!.models[leader.kernel] ?? [];
    }
    for (const seat of seats) {
      const entry = report.kernels.find((k) => k.kernel === seat.kernel);
      if (!seat.agentId && entry?.models) {
        seat.model = matchModel(seat.queue, entry.models)?.id ?? entry.defaultModel;
        seat.modelSource = entry.modelSource;
      }
    }
    return {
      template: "starter",
      enabled: this.enabled,
      canOpenTerminal: this.canOpenTerminal(),
      profileId: profile?.id,
      kernels,
      seats,
      report,
      partial: !!team && !team.complete,
      teamId: team?.id,
    };
  }
  canOpenTerminal() {
    return this.native && process.platform === "darwin";
  }
  async openLoginTerminal(input: unknown, webOwner: boolean) {
    const { kernel } = loginInput.parse(input);
    if (!webOwner) throw new RouterError("human_confirmation_required", 403);
    if (!this.canOpenTerminal()) throw new RouterError("terminal_open_unsupported", 400);
    const command = loginCommands[kernel];
    try {
      await runFile(
        "osascript",
        ["-e", 'tell application "Terminal" to activate', "-e", `tell application "Terminal" to do script "${command}"`],
        { timeout: 10_000 },
      );
    } catch {
      throw new RouterError("terminal_open_failed", 502);
    }
    return { opened: true, kernel, command };
  }
  view(owner: string) {
    const team = this.team(owner),
      guide = guideView(this.store, owner);
    const participants = this.service.agents(owner).flatMap(({ id, name }) => {
      if (this.dismissed(id) || this.env.summary(owner, id)?.state !== "ready") return [];
      const kernel = this.env.kernel(id);
      return kernel ? [{ id, name, kernel }] : [];
    });
    const leader = participants.find((p) => p.id === guide.leaderId);
    const peers = participants.filter((p) => p.id !== guide.leaderId);
    return {
      ...guide,
      teamId: team?.id,
      partial: !!team && !team.complete,
      members: team?.members,
      peers,
      canDiscuss: !!leader && peers.length >= 2 && new Set(participants.map((p) => p.kernel)).size >= 2,
    };
  }
  action(owner: string, input: unknown) {
    act(this.store, owner, input);
    return this.view(owner);
  }
  apply(owner: string, input: unknown) {
    const request = teamInput.parse(input);
    const pending = this.pending.get(owner);
    if (pending) {
      if (pending.template !== request.template) throw new RouterError("starter_creation_in_progress", 409);
      return pending.result;
    }
    const result = this.create(owner, request).finally(() => this.pending.delete(owner));
    this.pending.set(owner, { template: request.template, result });
    return result;
  }
  private async create(owner: string, request: z.infer<typeof teamInput>) {
    if (request.template === "blank") {
      const guide = guideView(this.store, owner);
      if (guide.stage === "pending") act(this.store, owner, { action: "skip", key: request.key, version: guide.version });
      return this.view(owner);
    }
    const existing = this.team(owner);
    if (existing?.complete && existing.appliedKeys?.includes(request.key)) {
      const kernels = [...new Set(Object.values(existing.members).map(m => m.kernel))];
      return {...this.view(owner), seats: assign(kernels, existing.members)};
    }
    const plan = await this.plan(owner);
    if (!plan.enabled || !plan.profileId || !plan.kernels.length) throw new RouterError("starter_kernel_unavailable", 409);
    const team: Team = this.team(owner) ?? { id: randomUUID(), profileId: plan.profileId, members: {}, complete: false };
    const save = () => this.store.set(collection, owner, team);
    const mode = preferences(this.store, owner)["partners.defaultPermissionMode"];
    const agents = () => this.service.agents(owner);
    for (const seat of plan.seats) {
      const saved = team.members[seat.role];
      if (saved && (!agents().some((a) => a.id === saved.id) || this.dismissed(saved.id)))
        throw new RouterError("starter_member_changed", 409);
      if (!saved && seat.kernel && agents().some((a) => a.name === seat.name))
        throw new RouterError("partner_name_taken", 409);
    }
    for (const seat of plan.seats) {
      const { role, name, kernel, duty } = seat;
      if (!kernel || team.members[role]?.ready) continue;
      const leader = team.members.leader;
      if (leader && role !== "leader") await this.env.assertShareable(owner, leader.id, kernel, mode);
      team.complete = false;
      if (!team.members[role]) {
        if (agents().some((a) => a.name === name)) throw new RouterError("partner_name_taken", 409);
        const creating = this.service.create(owner, name);
        // Router reserves the ID synchronously before starting the runtime.
        const reserved = agents().find((a) => a.name === name);
        if (reserved) {
          team.members[role] = { id: reserved.id, kernel };
          save();
        }
        const agent = await creating;
        team.members[role] = { id: agent.id, kernel };
        save();
      }
      const member = team.members[role]!,
        id = member.id;
      this.store.insert("partner_figures", id, { figure: seat.figure });
      if (role === "leader") {
        const current = await this.env.begin(owner, id, team.profileId, duty, mode);
        if (current && !current.busy && ["needs_action", "sleeping"].includes(current.state))
          await this.env.action(owner, id, "resume");
        const deadline = Date.now() + 100_000;
        for (;;) {
          const state = this.env.summary(owner, id);
          if (state?.state === "ready" && !state.busy) break;
          if (Date.now() > deadline || (state?.state === "needs_action" && !state.busy))
            throw new RouterError("starter_environment_pending", 409);
          await delay(200);
        }
      } else await this.env.beginShared(owner, id, leader!.id, duty, kernel, mode);
      const menu = await this.models.view(owner, id);
      const preferred = menu.source === "live" && matchModel(seat.queue, menu.models);
      member.source = menu.source;
      if (preferred && !menu.selection.model) {
        await this.models.select(owner, id, {
          model: preferred.id,
          ...(seat.effort && preferred.efforts.includes(seat.effort) ? { effort: seat.effort } : {}),
        });
        member.model = preferred.id;
      } else if (menu.selection.model || menu.defaultModel) member.model = (menu.selection.model ?? menu.defaultModel)!;
      member.fallback = seat.state === "fallback";
      member.ready = true;
      save();
    }
    this.store.transaction(() => {
      team.complete = true;
      team.appliedKeys = [...(team.appliedKeys ?? []), request.key].slice(-32);
      save();
      welcome(this.store, owner, team.id, team.members.leader!.id);
    });
    return { ...this.view(owner), seats: assign(plan.kernels, team.members) };
  }
}
