import { createHash } from "node:crypto";
import { z } from "zod";
import { RouterError } from "@agent-router/server";
import type { DurableStore } from "./store.js";

const collection = "owner_onboarding_v1";
type Stage = "pending" | "welcome" | "discuss" | "done";
interface Guide {
  team: string;
  leaderId: string;
  stage: Stage;
  version: number;
  intent?: string;
  requestHash?: string;
  turn?: string;
  question?: string;
}
export const guideAction = z.strictObject({
  action: z.enum(["delegate", "skip", "replay"]),
  version: z.number().int().nonnegative(),
  key: z.string().min(1).max(128),
  text: z.string().trim().min(1).max(1_000_000).optional(),
});
const digest = (text: string) => createHash("sha256").update(text.trim()).digest("hex");
const read = (store: DurableStore, owner: string) => store.get<Guide>(collection, owner);
export function welcome(store: DurableStore, owner: string, team: string, leaderId: string) {
  const previous = read(store, owner);
  if (previous?.team !== team)
    store.set(collection, owner, { team, leaderId, stage: "welcome", version: (previous?.version ?? 0) + 1 });
}
export function guideView(store: DurableStore, owner: string) {
  const guide = read(store, owner);
  return {
    stage: guide?.stage ?? "pending",
    version: guide?.version ?? 0,
    leaderId: guide?.leaderId,
    question: guide?.question,
  };
}
export function finishPermissionQuestion(store: DurableStore, owner: string, version: number) {
  const guide = read(store, owner);
  if (guide?.stage !== "welcome" || guide.version !== 1 || guide.version !== version)
    throw new RouterError("onboarding_changed", 409);
  store.set(collection, owner, { ...guide, version: version + 1 });
}
export function act(store: DurableStore, owner: string, input: unknown) {
  const { action, key, version, text } = guideAction.parse(input);
  const guide = read(store, owner);
  if (guide?.intent === key) return;
  if ((guide?.version ?? 0) !== version) throw new RouterError("onboarding_changed", 409);
  if (action === "delegate" && (!text || guide?.stage !== "welcome")) throw new RouterError("onboarding_not_ready", 409);
  const stage = action === "skip" ? "done" : guide?.leaderId ? "welcome" : "pending";
  store.set(collection, owner, {
    team: guide?.team ?? "",
    leaderId: guide?.leaderId ?? "",
    stage,
    version: version + 1,
    intent: key,
    ...(action === "delegate" ? { requestHash: digest(text!) } : {}),
  });
}
// Only the matching main-web input may consume a delegation intent. Retries of the same turn see the same context.
export function guideTurn(store: DurableStore, owner: string, agentId: string, turn: string, text: string) {
  const guide = read(store, owner);
  if (!guide || guide.leaderId !== agentId || guide.stage !== "welcome" || guide.requestHash !== digest(text)) return;
  if (guide.turn && guide.turn !== turn) return;
  if (!guide.turn) store.set(collection, owner, { ...guide, turn });
  return "For this request use partners.message to delegate to one suitable teammate. End the turn after sending and summarize when the result returns.";
}
export function guideResult(store: DurableStore, owner: string, agentId: string, turn: string, text: string) {
  const guide = read(store, owner);
  if (guide?.leaderId !== agentId || guide.stage !== "welcome" || guide.turn !== turn) return;
  store.set(collection, owner, { ...guide, stage: "discuss", version: guide.version + 1, question: text.slice(0, 3000) });
}
