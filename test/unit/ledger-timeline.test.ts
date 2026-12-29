import { expect, it } from "vitest";
import { composeTimeline, liveDiscussions } from "../../web/src/screens/ledger-timeline.js";
import type { LedgerFold } from "../../web/src/api/ledger.js";
import type { PartnerThread } from "../../web/src/api/client.js";

it("uses identities even when the opening arrives after a second question, and retains errors", () => {
  const conversation = ["a", "turn:first", "b", "turn:second"].map(id => ({ id, role: id.startsWith("turn:") ? "assistant" : "user" }));
  const fold = { items: [{ eventId: "a", at: "1" }, { eventId: "b", at: "2" }], turns: new Map([
    ["first", { turnId: "first", state: "completed", inputEventIds: ["a"] }],
    ["second", { turnId: "second", state: "failed", inputEventIds: ["b"] }],
  ]) } as unknown as LedgerFold;
  const roots = ["a", "b", "unloaded"].map(source => ({ id: source, at: "4", views: [], source, entry: source }));
  const { rows } = composeTimeline(fold, conversation, roots, false, "");
  expect(rows.map(r => [r.message.id, r.entries])).toEqual([["a", ["a"]], ["b", ["b"]], ["turn:second", []], ["thread:unloaded", ["unloaded"]]]);
});

it("removes only the discussion and round actually delivered, including legacy singleton snapshots", () => {
  const first = { discussionId: "one", round: 1, members: [] }, second = { ...first, discussionId: "two" };
  const later = { ...first, round: 2 };
  const fold = { items: [{ display: { discussion: first } }] } as LedgerFold;
  expect(liveDiscussions({ discussions: [first, second, later] } as PartnerThread, fold)).toEqual([second, later]);
  expect(liveDiscussions({ discussion: first } as PartnerThread, fold)).toEqual([]);
});
