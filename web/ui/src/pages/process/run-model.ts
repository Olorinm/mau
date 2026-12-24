import type { MessagePart, NotePart, ReasoningPart, SkillPart, TextPart, ToolPart } from './parts';
import type { ActivityEntry } from './activity-model';
import { createActivityModel } from './activity-model';


export type AssistantPartGroup =
  | { type: "text"; part: TextPart }
  | { type: "note"; key: string; part: NotePart }
  | { type: "question"; key: string; part: ToolPart }
  | { type: "approval"; key: string; part: ToolPart }
  | { type: "activity"; key: string; parts: Array<ToolPart | SkillPart | ReasoningPart> };


/** What waits for the owner stays in `answerGroups`, for the queue; a question or approval that is over is a step. */
export interface SplitAssistantParts {
  answerGroups: AssistantPartGroup[];
  processGroups: AssistantPartGroup[];
}
export function createRunModel(activity: ReturnType<typeof createActivityModel>) {
const { activityItemKind, activityItemStatus, buildActivityItems } = activity;


function splitAssistantPartsForSurface(parts: MessagePart[], messageId: string): SplitAssistantParts {
  const answerGroups: AssistantPartGroup[] = [];
  const processGroups: AssistantPartGroup[] = [];
  // Status/guidance notes are buffered deliberately: low-level notes between
  // tools belong inside the same aggregate and must not split it into multiple
  // bars. Native commentary and compaction remain explicit chronological
  // boundaries and are flushed immediately below.
  const pendingProcessNotes: Extract<AssistantPartGroup, { type: "note" }>[] = [];
  let activityParts: Array<ToolPart | SkillPart | ReasoningPart> = [];
  // A call's result belongs to the step the call began, whatever was said between the two.
  const stepOfCall = new Map<string, Array<ToolPart | SkillPart | ReasoningPart>>();
  let activityGroupIndex = 0;
  let processNoteGroupIndex = 0;

  const flushActivity = () => {
    if (activityParts.length) {
      const group: AssistantPartGroup = {
        type: "activity",
        key: `${messageId}:activity-${activityGroupIndex++}-${activityParts[0]?.id || "group"}`,
        parts: activityParts,
      };
      processGroups.push(group);
      activityParts = [];
    }
    if (pendingProcessNotes.length) {
      processGroups.push(...pendingProcessNotes);
      pendingProcessNotes.length = 0;
    }
  };

  const pushProcessNote = (part: NotePart) => {
    pendingProcessNotes.push({
      type: "note",
      key: `${messageId}:process-note-${processNoteGroupIndex++}-${part.id}`,
      part,
    });
  };

  for (const part of parts) {
    if (part.type === "tool" && part.phase === "question") {
      flushActivity();
      const group: AssistantPartGroup = {
        type: "question",
        key: `${messageId}:question-${part.id}`,
        part,
      };
      (part.questionStatus === "pending" ? answerGroups : processGroups).push(group);
      continue;
    }
    // An approval still waiting is a card to answer; one that is over is a step like any other.
    if (part.type === "tool" && part.phase === "approval" && part.approvalStatus === "pending") {
      flushActivity();
      const group: AssistantPartGroup = {
        type: "approval",
        key: `${messageId}:approval-${part.id}`,
        part,
      };
      answerGroups.push(group);
      continue;
    }
    if (part.type === "tool" || part.type === "skill" || part.type === "reasoning") {
      const callId = part.type === "tool" ? part.callId : "";
      const began = callId && part.type === "tool" && part.phase === "result" ? stepOfCall.get(callId) : undefined;
      if (began && began !== activityParts) {
        began.push(part);
        continue;
      }
      activityParts.push(part);
      if (callId && part.type === "tool" && part.phase === "call") stepOfCall.set(callId, activityParts);
      continue;
    }
    if (part.type === "note" && isProcessNotePart(part)) {
      if (isNativeAgentCommentaryNote(part) || isCompactionNotePart(part)) {
        flushActivity();
        const group: AssistantPartGroup = {
          type: "note",
          key: `${messageId}:process-note-${processNoteGroupIndex++}-${part.id}`,
          part,
        };
        processGroups.push(group);
        continue;
      }
      pushProcessNote(part);
      continue;
    }
    flushActivity();
    if (part.type === "text") {
      answerGroups.push({ type: "text", part });
    } else if (part.type === "note") {
      answerGroups.push({ type: "note", key: `${messageId}:note-${part.id}`, part });
    }
  }

  flushActivity();
  return { answerGroups, processGroups: hideConnectorTransportNotesWhenNativeActivity(processGroups) };
}


function isCompactionNotePart(part: NotePart): boolean {
  return part.tone === "compaction-started" || part.tone === "compaction-finished";
}


/**
 * 判定一条 note 是否为 agent 过程评注(区别于最终正文)。
 *
 * Source-neutral:不依赖具体 source 字符串,只依据 agent_message 的 phase 语义。
 * 最终答案类 phase(final_answer/answer/final,或无 phase)视为正文 → false;
 * 其余 phase(commentary/thinking/reasoning 等)视为评注 → true。
 *
 * 这样新 kernel 接入无需改本函数:只要其 projector 把最终答案标为 final_answer 类、
 * 过程输出标为其它 phase,判定即自动正确。
 */
function isNativeAgentCommentaryNote(part: NotePart): boolean {
  const data = recordLike(part.data);
  if (!data || data.kind !== "agent_message") {
    return false;
  }
  const phase = typeof data.phase === "string" ? data.phase : "";
  return !isFinalAnswerPhase(phase);
}


/** 最终答案类 phase:这些视为正文,不是过程评注。无 phase 也按正文处理。 */
function isFinalAnswerPhase(phase: string): boolean {
  return !phase || phase === "final_answer" || phase === "answer" || phase === "final";
}


function isConnectorProcessNote(text: string): boolean {
  return /^(已派发到本机 Connector|Connector\b|正在运行工具|已运行工具|本机 Connector)/.test(text.trim());
}


function isProcessNotePart(part: NotePart): boolean {
  return (
    part.tone === "diagnostic" ||
    part.tone === "status" ||
    part.tone === "guidance" ||
    part.tone === "compaction-started" ||
    part.tone === "compaction-finished"
  );
}


function processGroupsToActivityEntries(groups: AssistantPartGroup[]): ActivityEntry[] {
  const activityParts: Array<ToolPart | SkillPart | ReasoningPart> = [];
  const groupKeyByPartId = new Map<string, string>();
  groups.forEach((group) => {
    if (group.type !== "activity") return;
    group.parts.forEach((part) => {
      activityParts.push(part);
      groupKeyByPartId.set(part.id, group.key);
    });
  });
  return buildActivityItems(activityParts).map((item) => {
    const anchorPart =
      item.type === "skill" || item.type === "question" || item.type === "approval" || item.type === "reasoning"
        ? item.part
        : (item.call ?? item.result);
    return {
      groupKey: groupKeyByPartId.get(anchorPart?.id ?? "") ?? "",
      item,
    };
  });
}




function processGroupsHaveRunningActivity(groups: AssistantPartGroup[]): boolean {
  return processGroupsToActivityEntries(groups).some(({ item }) => activityItemStatus(item) === "running");
}


function hideConnectorTransportNotesWhenNativeActivity(groups: AssistantPartGroup[]): AssistantPartGroup[] {
  if (!processGroupsToActivityEntries(groups).some(({ item }) => activityItemKind(item) !== "connector")) {
    return groups;
  }
  return groups.filter((group) => group.type !== "note" || !isConnectorProcessNote(group.part.text));
}


function recordLike(value: unknown): Record<string, unknown> | null {
  return value && typeof value === "object" && !Array.isArray(value) ? (value as Record<string, unknown>) : null;
}
return { splitAssistantPartsForSurface, isNativeAgentCommentaryNote, isConnectorProcessNote, isProcessNotePart, processGroupsToActivityEntries, processGroupsHaveRunningActivity };
}
