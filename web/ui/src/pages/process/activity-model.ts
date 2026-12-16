import type { ReasoningPart, SkillPart, ToolPart } from './parts';
import { diffLines } from "diff";
import { formatJson, summarize } from './format';
import { visitSafeJsonValues } from './safe-json';
import type { TranslationFn } from '../presentation/i18n';


export type ActivityItem =
  | { type: "skill"; key: string; part: SkillPart }
  | { type: "reasoning"; key: string; part: ReasoningPart }
  | { type: "question"; key: string; part: ToolPart }
  | { type: "approval"; key: string; part: ToolPart }
  | { type: "tool"; key: string; call?: ToolPart; result?: ToolPart };


export interface ActivityEntry {
  groupKey: string;
  item: ActivityItem;
}


export type ActivityRenderNode =
  | { type: "item"; entry: ActivityEntry }
  | {type:"stage";key:string;entries:ActivityEntry[]};

export interface ChoiceFormOption {
  value: string;
  label: string;
  description: string;
  action?: "submit" | "insert";
}


export interface ChoiceFormQuestion {
  id: string;
  prompt: string;
  options: ChoiceFormOption[];
}


export interface ChoiceForm {
  title: string;
  instructions: string;
  submitLabel: string;
  questions: ChoiceFormQuestion[];
}


export interface ActivityArtifactCard {
  id: string;
  title: string;
  kind: string;
  summary: string;
  uri: string;
  imageUri: string;
  path: string;
  mimeType?: string;
  knowledgeId?: string;
}


/** A partner action's title, split around the partner's name so that the name can be a link. */
export interface PartnerActivityTitle {
  text: string;
  before: string;
  name: string;
  after: string;
}


export type EditDiffLineKind = "add" | "del" | "context" | "meta";

export interface EditDiffLine {
  kind: EditDiffLineKind;
  text: string;
}
export function createActivityModel(translate: TranslationFn, options: { resolveArtifactUrl?(id: string): string | undefined } = {}) {



/** Label keys of a partner action: while it runs, when it is done, when it was refused. */
const PARTNER_ACTION_LABELS: Record<string, readonly [string, string, string]> = {
  configure: ["activity.partnerConfiguring", "activity.partnerConfigureRequested", "activity.partnerConfigureFailed"],
  recruit: ["activity.partnerRecruiting", "activity.partnerRecruited", "activity.partnerRecruitFailed"],
  restore: ["activity.partnerRecruiting", "activity.partnerRestored", "activity.partnerRecruitFailed"],
  relay: ["activity.partnerRelaying", "activity.partnerRelayed", "activity.partnerRelayFailed"],
  ask: ["activity.partnerAsking", "activity.partnerAsked", "activity.partnerAskFailed"],
  inform: ["activity.partnerInforming", "activity.partnerInformed", "activity.partnerInformFailed"],
  dismiss: ["activity.partnerDismissing", "activity.partnerDismissed", "activity.partnerDismissFailed"],
  discuss: ["activity.partnerStartingRound", "activity.partnerStartedRound", "activity.partnerRoundFailed"],
  thread: ["activity.partnerOpeningThread", "activity.partnerOpenedThread", "activity.partnerOpenThreadFailed"],
  steer: ["activity.threadSteering", "activity.threadSteered", "activity.threadSteerFailed"],
  status: ["activity.threadChecking", "activity.threadChecked", "activity.threadCheckFailed"],
  rename: ["activity.partnerRenamingThread", "activity.partnerRenamedThread", "activity.partnerRenameThreadFailed"],
  roster: ["activity.partnerRosterReading", "activity.partnerRoster", "activity.partnerRosterFailed"],
  wait: ["activity.partnerWaiting", "activity.partnerWaitedNone", "activity.partnerWaitFailed"],
};

/** The kind an ACP agent gives a call, as the kind its row has here. */
const KERNEL_KIND: Record<string, string> = {
  "read": "read", "edit": "edit", "delete": "edit", "move": "edit", "search": "search", "execute": "command", "fetch": "browser",
};
/** Tools with a subcommand that says more than the program does. */
const PROGRAMS_WITH_SUBCOMMAND = new Set(["git", "npm", "pnpm", "yarn", "cargo", "docker", "gh", "kubectl", "go"]);

const CLAUDE_NATIVE_TOOL_KIND: Record<string, string> = {
  bash: "command",
  bashoutput: "command",
  monitor: "monitor",
  killshell: "command",
  read: "read",
  notebookread: "read",
  glob: "search",
  grep: "search",
  edit: "edit",
  multiedit: "edit",
  write: "edit",
  notebookedit: "edit",
  webfetch: "browser",
  websearch: "search",
  todowrite: "planning",
  exitplanmode: "planning",
  agent: "agent",
  task: "agent",
  slashcommand: "tool",
};


const internal = new Set(["read","search","command","knowledge","background","skill"]);
function buildActivityRenderNodes(entries:ActivityEntry[]): ActivityRenderNode[] {
  const nodes:ActivityRenderNode[]=[];
  let pending:ActivityEntry[]=[];
  const flush=()=>{
    const first=pending[0];
    if(first) {
      const single=first.item.type==="tool" && !first.item.call?.stageSummary;
      if(pending.length===1 && single) nodes.push({type:"item",entry:first});
      else nodes.push({type:"stage",key:first.groupKey+":"+(first.item.type==="tool"?first.item.call?.callId??first.item.key:first.item.key),entries:pending});
    }
    pending=[];
  };
  for(const entry of entries){
    const {item,groupKey}=entry;
    if(pending[0] && groupKey!==pending[0].groupKey) flush();
    const part=item.type==="tool"?item.call??item.result:undefined;
    if(internal.has(activityItemKind(item)) && part?.effect!=="external" && part?.nativeType!=="contextCompaction" &&
      !part?.approvalStatus && !choiceFormFromItem(item)) pending.push(entry);
    else { flush(); nodes.push({type:"item",entry}); }
  }
  flush();
  return nodes;
}

function unfinished(item: ActivityItem) {
  return item.type === "tool" && !["running", "complete", "completed", "success", "succeeded"].includes(activityItemStatus(item));
}
function stageTitle(items:ActivityItem[]) {
  const failure = items.find(unfinished);
  if (failure) return activityItemTitle(failure);
  const summary = items.flatMap(item=>item.type==="tool" && item.call?.stageSummary?[item.call.stageSummary]:[]).at(-1);
  if(summary) return oneLine(summary,96);
  const counts=new Map<string,number>();
  for(const item of items){
    const kind=activityItemKind(item);
    const key=kind==="knowledge" && item.type==="tool" && item.call?.toolId==="session_search"?"history":kind;
    counts.set(key,(counts.get(key)??0)+1);
  }
  const labels:Record<string,string>={command:"activity.stage.command",read:"activity.stage.read",search:"activity.stage.search",
    history:"activity.stage.history",knowledge:"activity.stage.knowledge",background:"activity.stage.background",skill:"activity.stage.skill"};
  return [...counts].map(([kind,count])=>translate(labels[kind]!,{count})).join(" · ");
}

function buildActivityItems(allParts: Array<ToolPart | SkillPart | ReasoningPart>): ActivityItem[] {
  const parts = allParts.filter((part) => part.type !== "tool" || claudeNativeToolName(part.toolId) !== "ToolSearch" || part.status === "error");
  const items: ActivityItem[] = [];
  const usedResultIndexes = new Set<number>();
  const resultIndexByCallIndex = new Map<number, number>();

  parts.forEach((part, callIndex) => {
    if (part.type !== "tool" || part.phase !== "call" || !part.callId) return;
    const resultIndex = parts.findIndex(
      (candidate, candidateIndex) =>
        candidateIndex > callIndex &&
        candidate.type === "tool" &&
        candidate.phase === "result" &&
        candidate.callId === part.callId &&
        !usedResultIndexes.has(candidateIndex),
    );
    if (resultIndex < 0) return;
    resultIndexByCallIndex.set(callIndex, resultIndex);
    usedResultIndexes.add(resultIndex);
  });



  parts.forEach((part, index) => {
    if (part.type === "skill") {
      items.push({ type: "skill", key: part.id, part });
      return;
    }

    if (part.type === "reasoning") {
      items.push({ type: "reasoning", key: part.id, part });
      return;
    }

    if (part.phase === "question") {
      items.push({ type: "question", key: part.id, part });
      return;
    }

    if (part.phase === "approval") {
      items.push({ type: "approval", key: part.id, part });
      return;
    }

    if (part.phase === "call") {
      const resultIndex = resultIndexByCallIndex.get(index);
      const result =
        resultIndex !== undefined && parts[resultIndex]?.type === "tool" ? (parts[resultIndex] as ToolPart) : undefined;
      items.push({ type: "tool", key: result ? `${part.id}:${result.id}` : part.id, call: part, result });
      return;
    }

    if (part.phase === "result" && !usedResultIndexes.has(index)) {
      items.push({ type: "tool", key: part.id, result: part });
    }
  });

  return items;
}


function choiceFormFromItem(item: ActivityItem): ChoiceForm | null {
  if (item.type !== "tool") {
    return null;
  }
  const value = recordValue(item.result?.result);
  if (stringValue(value.kind) !== "choice_form") {
    return null;
  }
  const questions = Array.isArray(value.questions)
    ? value.questions
        .map((question, index) => {
          const questionValue = recordValue(question);
          const options = Array.isArray(questionValue.options)
            ? questionValue.options
                .map((option, optionIndex) => {
                  const optionValue = recordValue(option);
                  const label = stringValue(optionValue.label);
                  if (!label) {
                    return null;
                  }
                  const action = choiceFormOptionAction(optionValue.action);
                  return {
                    value: stringValue(optionValue.value) || String(optionIndex + 1),
                    label,
                    description: stringValue(optionValue.description),
                    ...(action ? { action } : {}),
                  } satisfies ChoiceFormOption;
                })
                .filter((option): option is ChoiceFormOption => Boolean(option))
            : [];
          const prompt = stringValue(questionValue.prompt);
          if (!prompt || !options.length) {
            return null;
          }
          return {
            id: stringValue(questionValue.id) || `q${index + 1}`,
            prompt,
            options,
          };
        })
        .filter((question): question is ChoiceFormQuestion => Boolean(question))
    : [];
  if (!questions.length) {
    return null;
  }
  return {
    title: stringValue(value.title) || translate("activity.pleaseChoose"),
    instructions: stringValue(value.instructions),
    submitLabel: stringValue(value.submitLabel) || translate("activity.submit"),
    questions,
  };
}


function choiceFormOptionAction(value: unknown): ChoiceFormOption["action"] {
  return value === "insert" ? "insert" : value === "submit" ? "submit" : undefined;
}


function summarizeActivityItems(
  items: ActivityItem[],
  options: {
    active?: boolean;
    pendingQuestion?: boolean;
    pendingApproval?: boolean;
    activeChoiceForm?: boolean;
    fallbackStatus?: string;
    includeReasoning?: boolean;
  } = {},
): string {
  if (options.pendingQuestion) {
    return translate("activity.waitingAnswer");
  }
  if (options.pendingApproval) {
    return translate("activity.waitingConfirm");
  }
  if (options.activeChoiceForm) {
    return translate("activity.waitingChoice");
  }
  const failure = items.find(unfinished);
  if (failure && !options.active) return activityItemTitle(failure);
  const stats = activityStats(items);
  const fragments: string[] = [];

  if (options.active) {
    return activeActivitySummary(items);
  }

  if (stats.readCount) {
    fragments.push(translate("activity.exploredFiles", { count: stats.readCount }));
  }
  if (stats.searchCount) {
    fragments.push(translate("activity.searchCount", { count: stats.searchCount }));
  }
  if (stats.skillNames.length === 1) {
    fragments.push(translate("activity.usedSkill", { name: stats.skillNames[0]! }));
  } else if (stats.skillNames.length > 1) {
    fragments.push(translate("activity.usedSkills", { count: stats.skillNames.length }));
  }
  if (stats.browseCount) {
    fragments.push(translate("activity.browseCount", { count: stats.browseCount }));
  }
  if (options.includeReasoning !== false && stats.reasoningCount) {
    const reasoningElapsed = formatElapsedMs(stats.reasoningElapsedMs);
    const base =
      stats.reasoningCount === 1
        ? translate("activity.thought")
        : translate("activity.thoughtCount", { count: stats.reasoningCount });
    fragments.push(reasoningElapsed ? `${base} · ${reasoningElapsed}` : base);
  }
  if (stats.commandCount) {
    fragments.push(translate("activity.ranCommands", { count: stats.commandCount }));
  }
  if (stats.monitorCount) {
    fragments.push(
      stats.monitorCount === 1
        ? activityItemTitle(items.find((item) => activityItemKind(item) === "monitor")!)
        : translate("activity.monitoredTasks", { count: stats.monitorCount }),
    );
  }
  if (stats.agentCount) {
    fragments.push(
      stats.agentCount === 1
        ? translate("activity.delegatedAgent")
        : translate("activity.delegatedAgents", { count: stats.agentCount }),
    );
  }
  if (stats.partnerTitles.length) {
    const shown = stats.partnerTitles.slice(0, 3);
    if (stats.partnerTitles.length > 3) {
      shown.push(translate("activity.partnerMore", { count: stats.partnerTitles.length - 3 }));
    }
    fragments.push(...shown);
  }
  if (stats.editCount) {
    fragments.push(translate("activity.editedFiles", { count: stats.editCount }));
  }
  if (stats.memoryCount) {
    fragments.push(translate("activity.processedMemories", { count: stats.memoryCount }));
  }
  if (stats.artifactCount) {
    fragments.push(translate("activity.producedArtifacts", { count: stats.artifactCount }));
  }
  if (stats.planCount) {
    fragments.push(
      stats.planCount === 1
        ? translate("activity.updatedPlan")
        : translate("activity.updatedPlanCount", { count: stats.planCount }),
    );
  }
  if (stats.choiceFormCount) {
    fragments.push(translate("activity.choiceFormCount", { count: stats.choiceFormCount }));
  }
  if (stats.questionCount) {
    fragments.push(translate("activity.questionCount", { count: stats.questionCount }));
  }
  if (stats.approvalCount) {
    fragments.push(translate("activity.approvalCount", { count: stats.approvalCount }));
  }
  if (!fragments.length) {
    if (options.fallbackStatus) {
      fragments.push(options.fallbackStatus);
    } else if (items.length === 1 && items[0]) {
      fragments.push(activityItemTitle(items[0]));
    } else {
      fragments.push(translate("activity.processedItems", { count: items.length }));
    }
  }

  return fragments.join(" · ");
}


function activityStats(items: ActivityItem[]) {
  const skillNames = uniqueStrings(items.filter((item) => activityItemKind(item) === "skill").map(activitySkillName));
  return {
    skillNames,
    searchCount: items.filter((item) => activityItemKind(item) === "search").length,
    readCount: items.filter((item) => activityItemKind(item) === "read").length,
    browseCount: items.filter((item) => activityItemKind(item) === "browser").length,
    reasoningCount: items.filter((item) => activityItemKind(item) === "reasoning").length,
    commandCount: items.filter((item) => activityItemKind(item) === "command").length,
    monitorCount: items.filter((item) => activityItemKind(item) === "monitor").length,
    agentCount: countDelegatedAgents(items),
    // What was done with partners is said in the summary itself; reading the roster or waiting is not, and a
    // refused action is counted with the errors.
    partnerTitles: items.flatMap((item) => {
      const call = partnerCall(item);
      const refused = ["blocked", "incomplete", "rejected", "failed", "error", "interrupted", "canceled", "cancelled", "unknown"].includes(activityItemStatus(item));
      return call && call.action !== "roster" && call.action !== "wait" && !refused ? [activityItemTitle(item)] : [];
    }),
    editCount: countEditedFiles(items),
    reasoningElapsedMs: aggregateReasoningElapsedMs(items),
    planCount: items.filter((item) => activityItemKind(item) === "planning").length,
    memoryCount: items.filter((item) => activityItemKind(item) === "memory").length,
    artifactCount: items.filter((item) => activityItemKind(item) === "artifact").length,
    choiceFormCount: items.filter((item) => Boolean(choiceFormFromItem(item))).length,
    questionCount: items.filter((item) => item.type === "question" && item.part.questionStatus === "pending").length,
    approvalCount: items.filter((item) => item.type === "approval" && item.part.approvalStatus === "pending").length,
    problemCount: items.filter((item) =>
      ["blocked", "incomplete", "rejected", "failed", "error", "interrupted", "canceled", "cancelled", "unknown"].includes(activityItemStatus(item)),
    ).length,
  };
}


function activeActivitySummary(items: ActivityItem[]): string {
  const runningItem = items.find((item) => activityItemStatus(item) === "running") || items[0];
  if (!runningItem) return "";
  const target = activityTargetLabel(runningItem);
  switch (activityItemKind(runningItem)) {
    case "search":
      return target ? translate("activity.searchingTarget", { target }) : translate("activity.searchingFiles");
    case "read":
      return target ? translate("activity.readingTarget", { target }) : translate("activity.readingFiles");
    case "edit":
      return target ? translate("activity.editingTarget", { target }) : translate("activity.editingFiles");
    case "command":
      return target ? translate("activity.runningTarget", { target }) : translate("activity.runningCommand");
    case "monitor":
      return target ? translate("activity.monitoringTarget", { target }) : translate("activity.monitoringTask");
    case "agent":
      return target ? translate("activity.delegatingTarget", { target }) : translate("activity.delegatingAgent");
    case "collab": case "knowledge": case "background":
    case "partner":
      return activityItemTitle(runningItem);
    case "browser":
      return target ? translate("activity.browsingTarget", { target }) : translate("activity.browsingPage");
    case "reasoning":
      return translate("activity.thinking");
    case "memory":
      return translate("activity.processingMemory");
    case "artifact":
      return translate("activity.generatingResult");
    case "planning":
      return translate("activity.updatingPlan");
    case "skill":
      return translate("activity.loadingSkill");
    default:
      return translate("activity.processingGeneric");
  }
}


function primaryActivityKind(items: ActivityItem[]): string {
  const runningItem = items.find((item) => activityItemStatus(item) === "running");
  if (runningItem) {
    return activityItemKind(runningItem);
  }
  const priority = [
    "question",
    "planning",
    "agent",
    "partner","collab","knowledge","background",
    "edit",
    "search",
    "read",
    "monitor",
    "command",
    "browser",
    "reasoning",
    "artifact",
    "memory",
    "skill",
    "approval",
  ];
  return priority.find((kind) => items.some((item) => activityItemKind(item) === kind)) || "tool";
}


function countEditedFiles(items: ActivityItem[]): number {
  const editItems = items.filter((item) => activityItemKind(item) === "edit");
  const files = uniqueStrings(editItems.flatMap(activityItemFileHints));
  return files.length || editItems.length;
}


function activityItemTitle(item: ActivityItem): string {
  const title = oneLine(stepTitle(item),item.type==="tool" && activityItemKind(item)==="tool"?48:96);
  if (item.type !== "tool") return title;
  // A step the owner was asked about and did not allow never ran: its row says how the asking ended.
  const tool = item.call || item.result;
  const ending = tool?.approvalStatus === "rejected" ? "activity.rejectedLabel" : tool?.approvalStatus === "canceled" ? "activity.canceledLabel" : "";
  if (!ending) return title;
  return translate(ending, { label: (activityItemKind(item) === "command" && commandDescription(tool)) || activityTargetLabel(item) || title });
}


function stepTitle(item: ActivityItem): string {
  const status = activityItemStatus(item);
  if (item.type === "tool" && unfinished(item)) {
    const partner = partnerActivityTitle(item);
    if (partner) return partner.text;
    const label = activityTargetLabel(item) || item.call?.toolId || item.result?.toolId || translate("activity.tool");
    return translate(status === "interrupted" ? "activity.interruptedLabel" :
      ["failed", "error"].includes(status) ? "activity.failedToolLabel" : "activity.incompleteLabel", { label });
  }
  if (item.type === "skill") {
    const name = item.part.skillName || item.part.title || item.part.skillId || "skill";
    return `${status === "running" ? translate("activity.loadingPrefix") : translate("activity.usedPrefix")} /${name.replace(/^\//, "")}`;
  }
  if (item.type === "reasoning") {
    if (status === "running") return translate("activity.thinking");
    const elapsed = formatElapsedMs(item.part.elapsedMs);
    return elapsed ? translate("activity.thoughtElapsed", { elapsed }) : translate("activity.thought");
  }
  if (item.type === "approval") {
    const label = approvalLabel(item.part);
    if (item.part.approvalStatus === "pending") {
      return translate("activity.waitingConfirmLabel", { label });
    }
    if (item.part.approvalStatus === "completed") return label;
    if (item.part.approvalStatus === "approved") {
      return translate("activity.confirmedLabel", { label });
    }
    if (item.part.approvalStatus === "canceled") {
      return translate("activity.canceledLabel", { label });
    }
    if (approvalTimedOut(item.part)) {
      return translate("activity.timeoutLabel", { label });
    }
    return translate("activity.rejectedLabel", { label });
  }
  if (item.type === "question") {
    const questionTitle = item.part.title || translate("activity.question");
    if (item.part.questionStatus === "pending") {
      return translate("activity.waitingAnswerTitle", { title: questionTitle });
    }
    if (item.part.questionStatus === "answered") {
      return translate("activity.answeredTitle", { title: questionTitle });
    }
    return item.part.questionStatus === "canceled"
      ? translate("activity.canceledTitle", { title: questionTitle })
      : translate("activity.skippedTitle", { title: questionTitle });
  }

  const tool = item.call || item.result;
  const kind = activityItemKind(item);
  const target = activityTargetLabel(item);
  if (kind === "skill") {
    return statusAwareTitle(
      status,
      translate("activity.loadingPrefix"),
      translate("activity.usedPrefix"),
      target || "skill",
    );
  }
  if (kind==="knowledge" && tool?.nativeType!=="contextCompaction") {
    const id=tool?.toolId.replace(/^Run /,"").toLowerCase();
    const action=stringValue(recordValue(tool?.input).action);
    return translate(id==="session_search"?"activity.history":id==="skill"?"activity.loadSkill":
      action==="read"?"activity.readMemory":"activity.updateMemory");
  }
  if (kind==="background") return translate(/schedule|proactive_work/.test(tool?.toolId||"")?"activity.schedule":"activity.background");
  if (kind==="collab" && tool?.toolId==="channel") return translate("activity.channel");
  if (kind === "monitor") {
    return statusAwareTitle(
      status,
      translate("activity.monitoringPrefix"),
      translate("activity.monitoredPrefix"),
      target || translate("activity.backgroundTask"),
    );
  }
  const partnerTitle = partnerActivityTitle(item);
  if (partnerTitle) return partnerTitle.text;
  const codexTitle = codexNativeActivityTitle(item, status);
  if (codexTitle) return codexTitle;
  if (kind === "search")
    return statusAwareTitle(
      status,
      translate("activity.searchingPrefix"),
      translate("activity.searchedPrefix"),
      target || translate("activity.fileWith", { preview: toolPreview(tool) }),
    );
  if (kind === "read")
    return statusAwareTitle(
      status,
      translate("activity.readingPrefix"),
      translate("activity.readPrefix"),
      target || translate("activity.fileWith", { preview: filePreview(item) }),
    );
  if (kind === "command") {
    // The sentence the kernel's model wrote for its command says what it is for; the command says only how.
    const said = commandDescription(tool);
    if (said) return said;
    return statusAwareTitle(
      status,
      translate("activity.runningPrefix"),
      translate("activity.ranPrefix"),
      target || translate("activity.commandWith", { preview: toolPreview(tool) }),
    );
  }
  if (kind === "edit")
    return statusAwareTitle(
      status,
      translate("activity.editingPrefix"),
      translate("activity.editedPrefix"),
      target || translate("activity.fileWith", { preview: filePreview(item) }),
    );
  if (kind === "browser")
    return statusAwareTitle(
      status,
      translate("activity.browsingPrefix"),
      translate("activity.browsedPrefix"),
      target || translate("activity.webWith", { preview: toolPreview(tool) }),
    );
  if (kind === "agent" || kind==="collab") return claudeAgentActivityTitle(item, status);
  if (kind === "reasoning") {
    if (status === "running") return translate("activity.thinking");
    const elapsed = formatElapsedMs(activityItemElapsedMs(item));
    return elapsed ? translate("activity.thoughtElapsed", { elapsed }) : translate("activity.thought");
  }
  if (kind === "memory")
    return statusAwareTitle(
      status,
      translate("activity.processingPrefix"),
      translate("activity.processedPrefix"),
      translate("activity.memoryWith", { preview: toolPreview(tool) }),
    );
  if (kind === "artifact")
    return statusAwareTitle(
      status,
      translate("activity.generatingPrefix"),
      translate("activity.generatedPrefix"),
      translate("activity.resultWith", { preview: toolPreview(tool) }),
    );
  if (kind === "planning")
    return statusAwareTitle(
      status,
      translate("activity.planningPrefix"),
      translate("activity.plannedPrefix"),
      toolPreview(tool),
    );
  return statusAwareTitle(
    status,
    translate("activity.callingPrefix"),
    translate("activity.calledPrefix"),
    cleanToolLabel(tool?.title, tool?.toolId, translate("activity.tool")),
  );
}


/** The files a row of reads names: "Read billing.py, test_billing.py". */
function readClusterTitle(items: ActivityItem[]): string {
  const names = uniqueStrings(items.map(activityTargetLabel).filter(Boolean));
  const shown = names.slice(0, 3).join(translate("activity.listSeparator"));
  const label = names.length > 3 ? translate("activity.listMore", { items: shown, total: names.length, more: names.length - 3 }) : shown;
  const running = items.some((item) => activityItemStatus(item) === "running");
  const incomplete = items.some(unfinished);
  return statusAwareTitle(incomplete ? "incomplete" : running ? "running" : "complete", translate("activity.readingPrefix"), translate("activity.readPrefix"),
    label || translate("activity.file"));
}

/**
 * What a row shows when it is opened, where that is more than the caller's record of the call: a thought and a
 * partner's message as they were written, a command with what it printed.
 */
function activityItemOpened(item: ActivityItem): string {
  if (item.type === "reasoning") return "";
  if (item.type === "approval") {
    const asked = approvalCommand(item.part);
    return asked.command ? `${asked.cwd ? `${asked.cwd} ` : ""}$ ${asked.command}` : "";
  }
  if (item.type !== "tool") return "";
  const kind = activityItemKind(item);
  if (kind === "partner" || kind==="collab") return partnerCall(item)?.text ?? "";
  if(kind==="tool") return oneLine(item.call?.summary || item.result?.summary || "",160);
  if (kind !== "command" && kind!=="background" && item.result?.exitCode===undefined) return "";
  const command = commandText(item.call || item.result);
  if (!command) return "";
  // Codex reports the command twice: as it started, and as it ended with what it printed.
  const ended = recordValue(item.result?.result), native = isCodexNativeItem(ended) ? ended : codexNativeItemFromActivity(item);
  const printed = native.type === "commandExecution"
    ? stringValue(native.aggregatedOutput) || stringValue(recordValue(item.call?.input).aggregatedOutput)
    : readableResultText(item.result?.result);
  // The directory it ran in stands before the prompt, as a shell shows it.
  const cwd = stringValue(native.cwd);
  return [`${cwd ? `${cwd} ` : ""}$ ${command}`, [item.result?.exitCode ? "exit "+item.result.exitCode : "",formatElapsedMs(item.result?.durationMs)].filter(Boolean).join(" · "),printed.trim().slice(0,32000)].filter(Boolean).join("\n\n");
}

function statusAwareTitle(status: string, runningPrefix: string, completedPrefix: string, label: string): string {
  const normalized = status.toLowerCase();
  if (normalized === "running") {
    return `${runningPrefix} ${label}`;
  }
  if (!["complete", "completed", "success", "succeeded"].includes(normalized)) {
    return translate("activity.incompleteLabel", { label });
  }
  return `${completedPrefix} ${label}`;
}


function activityItemDetail(item: ActivityItem): string {
  return activityItemDetailDisplay(item)?.label || "";
}


function artifactCardsFromItem(item: ActivityItem): ActivityArtifactCard[] {
  if (item.type !== "tool") {
    return [];
  }
  // Monitor inputs often contain shell commands and absolute paths. They are runtime
  // plumbing, not user deliverables, so never turn them into artifact cards.
  if (activityItemKind(item) === "monitor") {
    return [];
  }
  // Edits already surface their file(s) via the dedicated edit row (editActivityInfo / editResources).
  // Running the generic artifact extractor over an edit's tool result also picks up incidental fields
  // (e.g. the tool-call id) and renders a stray "文件" card — suppress it here.
  if (activityItemKind(item) === "edit") {
    return [];
  }
  if (failedWorkflowCreateItem(item)) {
    return [];
  }
  const workflowCard = workflowCreateArtifactCard(item);
  if (workflowCard) {
    return [workflowCard];
  }
  const values = [item.result?.result, item.call?.result, item.result?.input, item.call?.input].filter(
    (value) => value !== undefined,
  );
  const cards = uniqueArtifactCards(values.flatMap((value) => extractArtifactCardsFromValue(value)));
  if (cards.length) {
    return cards.slice(0, 6);
  }
  if (activityItemKind(item) !== "artifact") {
    return [];
  }
  return activityItemFileHints(item)
    .slice(0, 6)
    .map((path, index) => ({
      id: `file:${path}:${index}`,
      title: pathBaseName(path) || path,
      kind: translate("activity.file"),
      summary: path,
      uri: "",
      imageUri: "",
      path,
    }));
}


function activityItemDetailDisplay(
  item: ActivityItem,
  options: { full?: boolean } = {},
): { label: string; title?: string } | null {
  if (item.type === "skill") {
    const text = item.part.description || item.part.contentPreview || item.part.source || "";
    const label = options.full ? compactMultilineDetail(text) : summarize(text, 150);
    return label ? { label } : null;
  }
  if (item.type === "reasoning") return null;
  if (item.type === "approval") {
    const workflowSummary = workflowCreateApprovalSummary(item.part);
    if (approvalTimedOut(item.part)) {
      const suffix = workflowSummary?.label ? ` · ${workflowSummary.label}` : "";
      return {
        label: `${translate("activity.approvalTimeoutDetail")}${suffix}`,
        title: workflowSummary?.title,
      };
    }
    if (workflowSummary) {
      return workflowSummary;
    }
    const text = approvalCommand(item.part).command || item.part.approvalReason || structuredTargetLabel(item.part);
    const label = options.full ? compactMultilineDetail(text) : summarize(text, 150);
    return label ? { label } : null;
  }
  if (item.type === "question") {
    const text = item.part.questionPrompt || formatMessageValue(item.part.questionInput ?? item.part.input);
    const label = options.full ? compactMultilineDetail(text) : summarize(text, 150);
    return label ? { label } : null;
  }

  const kind = activityItemKind(item);
  const readable = activityItemReadableDetail(item);
  if (kind === "planning") {
    const value = recordValue(item.call?.result ?? item.call?.input ?? item.result?.result ?? item.result?.input);
    const text = stringValue(value.text) || stringValue(value.summary) || formatMessageValue(value);
    const label = options.full ? compactMultilineDetail(text) : summarize(text, 160);
    return label ? { label } : null;
  }
  if (["command", "monitor", "search", "read", "browser"].includes(kind)) {
    const compacted = compactActivityDetailPaths(readable);
    const label = summarize(compacted, 160);
    return label ? { label, title: readable === label ? undefined : readable } : null;
  }
  if (kind === "agent") {
    const label = claudeAgentActivityDetail(item);
    return label ? { label } : null;
  }
  if (kind === "partner" || kind === "collab") {
    // What the partner was told, or what it is responsible for; the arguments stay in the row's full detail.
    const text = partnerCall(item)?.text ?? "";
    const label = options.full ? compactMultilineDetail(text) : summarize(compactSingleLine(text), 160);
    return label ? { label } : null;
  }
  if (kind === "reasoning" || kind==="tool" || kind==="knowledge" || kind==="background") return null;
  const text = readable || activityItemRawText(item);
  const label = options.full ? compactMultilineDetail(text) : summarize(text, 160);
  return label ? { label } : null;
}


function compactMultilineDetail(text: string): string {
  return String(text || "")
    .split(/\r?\n/g)
    .map((line) => line.replace(/[ \t]+/g, " ").trim())
    .filter(Boolean)
    .join("\n");
}


function compactSingleLine(text: string): string {
  return compactMultilineDetail(text)
    .replace(/\s*\n+\s*/g, " ")
    .trim();
}


function activityItemTitleTooltip(item: ActivityItem): string {
  if (item.type === "skill") {
    return item.part.source || item.part.skillId || item.part.skillName || "";
  }
  if (item.type === "question") {
    return item.part.questionPrompt || item.part.title || "";
  }
  if (item.type === "approval") {
    return item.part.approvalReason || commandText(item.part) || structuredTargetLabel(item.part);
  }
  if (item.type === "reasoning") return "";
  if (activityItemKind(item) === "agent") {
    return claudeAgentActivityDetail(item);
  }
  if (activityItemKind(item) === "monitor" || ["partner", "collab"].includes(activityItemKind(item))) {
    return "";
  }
  const fileHints = activityItemFileHints(item);
  if (fileHints.length) {
    return fileHints.join("\n");
  }
  const tool = item.call || item.result;
  if (!tool) {
    return "";
  }
  const structured = structuredTargetLabel(tool);
  if (structured) {
    return structured;
  }
  return commandText(tool);
}


function activityItemReadableDetail(item: ActivityItem): string {
  if (item.type !== "tool") {
    if (item.type === "question") {
      return item.part.questionPrompt || formatMessageValue(item.part.questionInput ?? item.part.input);
    }
    return "";
  }
  const native = codexNativeItemFromActivity(item);
  if (stringValue(native.type) === "commandExecution") {
    const cwd = stringValue(native.cwd);
    const exitCode = numberValue(native.exitCode);
    return [cwd ? `cwd: ${cwd}` : "", exitCode !== undefined && exitCode !== 0 ? `exit ${exitCode}` : ""]
      .filter(Boolean)
      .join(" · ");
  }
  const kind = activityItemKind(item);
  if (kind === "agent") {
    return claudeAgentActivityDetail(item);
  }
  if (kind === "monitor") {
    const resultText = readableResultText(item.result?.result);
    const error = item.result?.error || item.call?.error || "";
    return [resultText, error].filter(Boolean).join(" · ");
  }
  if (!["command", "search", "read", "browser"].includes(kind)) {
    return "";
  }
  const input = recordValue(item.call?.input || item.result?.input);
  const cwd = stringValue(input.cwd) || stringValue(input.workdir);
  const resultText = readableResultText(item.result?.result);
  const error = item.result?.error || item.call?.error || "";
  return [cwd ? `cwd: ${cwd}` : "", resultText, error].filter(Boolean).join(" · ");
}


function activityItemRawText(item: ActivityItem): string {
  if (item.type === "skill") {
    return [item.part.description, item.part.contentPreview, item.part.result].filter(Boolean).join("\n");
  }
  if (item.type === "approval") {
    return [item.part.approvalReason, commandText(item.part), structuredTargetLabel(item.part)]
      .filter(Boolean)
      .join("\n");
  }
  if (item.type === "question") {
    return [item.part.questionPrompt, formatMessageValue(item.part.questionInput ?? item.part.input)]
      .filter(Boolean)
      .join("\n");
  }
  if (item.type === "reasoning") return "";
  if (activityItemKind(item) === "agent") {
    return claudeAgentActivityDetail(item);
  }
  const text = [
    item.call ? formatMessageValue(item.call.input) : "",
    item.result ? formatMessageValue(item.result.result) : "",
    item.result?.error || item.call?.error || "",
  ]
    .filter(Boolean)
    .join("\n");
  return text;
}


function activityItemError(item: ActivityItem, options: { full?: boolean } = {}): string {
  if (item.type !== "tool") {
    return "";
  }
  const error = item.result?.error || item.call?.error || "";
  if (!error) {
    return "";
  }
  const compact = compactMultilineDetail(error);
  return options.full ? compact : summarize(compact, 180);
}


function activityItemStatus(item: ActivityItem): string {
  if (item.type === "skill") {
    if (item.part.status === "invoked" || item.part.status === "started") return "running";
    return item.part.status || "complete";
  }
  if (item.type === "reasoning") {
    return item.part.status || "running";
  }
  if (item.type === "approval") {
    return item.part.status || "requires-action";
  }
  if (item.type === "question") {
    return item.part.status || "requires-action";
  }
  return item.result?.status || item.call?.status || "running";
}


function activityItemKind(item: ActivityItem): string {
  if (item.type === "skill") return "skill";
  if (item.type === "reasoning") return "reasoning";
  if (item.type === "question") return "question";
  if (item.type === "approval") return "approval";
  const nativeType = stringValue(codexNativeItemFromActivity(item).type);
  if (nativeType === "reasoning") return "reasoning";
  if (nativeType === "commandExecution") return commandActivityKind(item.call || item.result) || "command";
  if (nativeType === "fileChange") return "edit";
  if (nativeType === "webSearch") return "search";
  if (nativeType === "imageView") return "read";
  if (nativeType === "imageGeneration") return "artifact";
  if (nativeType === "contextCompaction") return "knowledge";
  if (nativeType === "subAgentActivity" || nativeType === "collabAgentToolCall") return "collab";
  const tool = item.call || item.result;
  const toolId = String(tool?.toolId || "").toLowerCase();
  if (isPartnersToolId(toolId)) return "collab";
  const id=toolId.replace(/^run /,"").replace(/^(?:mcp_agent-host_|mcp__agent_host__|mau\.)/,"");
  if(tool?.server==="cua_repl") return "browser";
  if(tool?.server && !["agent_host","agent-host"].includes(tool.server)) return "tool";
  if (isSkillInvokeToolId(id)) return "skill";
  if (["session_search","memory","skill"].includes(id)) return "knowledge";
  if (["partners","threads","channel","agent","task","claude.agent","claude.task"].includes(id)) return "collab";
  if (["schedule","proactive_work","manage_task","taskoutput","taskstop","bashoutput","killshell"].includes(id)
    || isMonitorToolLabel(id) || recordValue(tool?.input).run_in_background===true) return "background";
  const said=KERNEL_KIND[stringValue(tool?.kind)];
  if(said) return said;
  if(["filechange","file_change","apply_patch","write_file","edit_file","replace","write","edit"].includes(id)) return "edit";
  if(["command","commandexecution","codex.commandexecution","exec","execute","shell","run_command"].includes(id)) return commandActivityKind(tool);
  if(["search","websearch","web_search","grep","rg","glob","find"].includes(id)) return "search";
  if(["read_file","list_files","list_directory","ls","imageview"].includes(id)) return "read";
  if(["browser","computer","fetch","webfetch","web_fetch"].includes(id)) return "browser";
  if(["codex.reasoning","reasoning"].includes(id)) return "reasoning";
  return claudeNativeToolKind(tool?.toolId) || "tool";
}

function claudeNativeToolKind(toolId: unknown): string {
  const name = claudeNativeToolName(toolId).toLowerCase();
  return name ? CLAUDE_NATIVE_TOOL_KIND[name] || "" : "";
}


function oneLine(text:string,max:number) {
  const line=text.replace(/[\u0000-\u001f\u007f\u202a-\u202e\u2066-\u2069\s]+/g," ").trim();
  return line.length>max?line.slice(0,max-1)+"…":line;
}
function cleanToolLabel(title: unknown, toolId: unknown, fallback: string): string {
  const name=(stringValue(title)||stringValue(toolId)).replace(/^Run\s+/i,"").replace(/^(?:mcp_agent-host_|mcp__[^ ]+?__)/,"");
  return /^[\p{L}\p{N}_.:/-]+$/u.test(name)?oneLine(name,40):fallback;
}

function approvalTimedOut(part: ToolPart): boolean {
  return /approval request timed out/i.test(part.error || "");
}


function failedWorkflowCreateItem(item: ActivityItem): boolean {
  if (item.type !== "tool") {
    return false;
  }
  const toolId = item.result?.toolId || item.call?.toolId;
  if (toolId !== "workflow.create") {
    return false;
  }
  const result = recordValue(item.result?.result ?? item.call?.result);
  const knowledgeId = stringValue(result.knowledgeId);
  const error = item.result?.error || item.call?.error || "";
  return Boolean(error) && !knowledgeId;
}


function workflowCreateArtifactCard(item: ActivityItem): ActivityArtifactCard | null {
  if (item.type !== "tool") {
    return null;
  }
  const toolId = item.result?.toolId || item.call?.toolId;
  if (toolId !== "workflow.create") {
    return null;
  }
  const result = recordValue(item.result?.result ?? item.call?.result);
  const input = recordValue(item.call?.input ?? item.result?.input);
  const knowledgeId = stringValue(result.knowledgeId);
  if (!knowledgeId) {
    return null;
  }
  const title = stringValue(result.title) || stringValue(input.title) || knowledgeId;
  const stepCount = numberValue(result.stepCount);
  const description = stringValue(input.description);
  return {
    id: `workflow:${knowledgeId}`,
    title,
    kind: translate("activity.kindWorkflow"),
    summary: [stepCount !== undefined ? translate("activity.stepCount", { count: stepCount }) : "", description]
      .filter(Boolean)
      .join(" · "),
    uri: "",
    imageUri: "",
    path: "",
    knowledgeId,
  };
}


function workflowCreateApprovalSummary(part: ToolPart): { label: string; title?: string } | null {
  if (part.toolId !== "workflow.create") {
    return null;
  }
  const input = recordValue(part.approvalInput ?? part.input);
  const title = stringValue(input.title);
  const steps = Array.isArray(input.steps) ? input.steps : [];
  const stepTitles = steps
    .map((step, index) => stringValue(recordValue(step).title) || translate("activity.stepN", { index: index + 1 }))
    .filter(Boolean);
  const stepSummary = stepTitles.length
    ? translate("activity.workflowSteps", {
        count: stepTitles.length,
        steps: stepTitles.map((step, index) => `${index + 1}. ${step}`).join(" / "),
      })
    : translate("activity.workflowWillCreate");
  const label = title ? translate("activity.createWorkflow", { title, summary: stepSummary }) : stepSummary;
  const raw = formatMessageValue(input);
  return {
    label: summarize(label, 220),
    title: raw && raw !== label ? raw : undefined,
  };
}


/** The Claude tool a tool id names: `claude.Bash` and, as the Host reports Claude's calls, `Bash`. */
function claudeNativeToolName(value: unknown): string {
  const text = stringValue(value);
  const match = text.match(/^claude\.(.+)$/i);
  if (match) return match[1]?.trim() || "";
  return Object.hasOwn(CLAUDE_NATIVE_TOOL_KIND, text.toLowerCase()) || text === "ToolSearch" ? text : "";
}


function claudeAgentActivityTitle(item: ActivityItem, status: string): string {
  const label = claudeAgentTitleLabel(item);
  const completedPrefix =
    item.type === "tool" && item.result ? translate("activity.completedPrefix") : translate("activity.delegatedPrefix");
  return statusAwareTitle(status, translate("activity.delegatingPrefix"), completedPrefix, label);
}


function claudeAgentTitleLabel(item: ActivityItem): string {
  const meta = claudeAgentMetadata(item);
  const toolLabel = claudeAgentToolLabel(item);
  return meta.description ? `${toolLabel} · ${summarize(meta.description, 72)}` : toolLabel;
}


function claudeAgentActivityDetail(item: ActivityItem): string {
  const meta = claudeAgentMetadata(item);
  const toolLabel = claudeAgentToolLabel(item);
  const type = meta.agentType || toolLabel;
  const detail = [type, meta.description ? summarize(meta.description, 96) : ""].filter(Boolean).join(" · ");
  return detail || toolLabel;
}


function claudeAgentMetadata(item: ActivityItem): { agentType: string; description: string; status: string } {
  if (item.type !== "tool") {
    return { agentType: "", description: "", status: "" };
  }
  const native = codexNativeItemFromActivity(item);
  if (stringValue(native.type) === "subAgentActivity") {
    return { agentType: translate("activity.subagentLabel"), description: codexSubagentName(native), status: stringValue(native.kind) };
  }
  const input = recordValue(item.call?.input ?? item.result?.input);
  const result = recordValue(item.result?.result ?? item.call?.result);
  return {
    agentType:
      stringValue(input.subagent_type) ||
      stringValue(input.agentType) ||
      stringValue(input.agent_type) ||
      stringValue(result.agentType) ||
      stringValue(result.agent_type) ||
      stringValue(result.subagent_type),
    description: compactSingleLine(
      stringValue(input.description) ||
        stringValue(input.task) ||
        stringValue(input.title) ||
        stringValue(result.description) ||
        stringValue(result.title),
    ),
    status: stringValue(result.status),
  };
}


function claudeAgentToolLabel(item: ActivityItem): string {
  if (item.type !== "tool") {
    return "Agent";
  }
  const name = claudeNativeToolName(item.call?.toolId || item.result?.toolId).toLowerCase();
  return name === "task" ? "Task" : "Agent";
}


function isPartnersToolId(toolId: string): boolean {
  return /^(?:mau\.|mcp__agent_host__|(?:run )?mcp_agent-host_)?(?:partners|threads)$/.test(toolId);
}


/** A product tool's answer: the JSON its text item carries, or the value itself when the adapter already read it. */
function productToolResult(value: unknown): Record<string, unknown> {
  const outer = recordValue(value);
  const items = Array.isArray(outer.contentItems) ? outer.contentItems : Array.isArray(outer.content) ? outer.content : null;
  const text = items ? stringValue(recordValue(items[0]).text) : typeof value === "string" ? value : "";
  if (!items && typeof value !== "string") return outer;
  try {
    return recordValue(JSON.parse(text));
  } catch {
    return {};
  }
}


/**
 * Topic operations use the threads tool. Older sessions recorded them as partners actions.
 */
function partnerCall(
  item: ActivityItem,
): { action: string; name: string; text: string; replies: string[] } | null {
  if (item.type !== "tool") return null;
  const tool = item.call || item.result;
  if (!isPartnersToolId(String(tool?.toolId || "").toLowerCase())) return null;
  const rawInput = item.call?.input ?? item.result?.input;
  const args = typeof rawInput === "string" ? productToolResult(rawInput) : recordValue(rawInput);
  const result = productToolResult(item.result?.result ?? item.call?.result);
  const legacy = stringValue(args.action);
  const action = legacy || (args.open ? "thread" : Object.keys(args)[0]);
  // New partner calls group their arguments under the operation. Previous transcripts use action.
  const input = !legacy && action && ["recruit", "configure", "message", "discuss", "dismiss"].includes(action)
    ? recordValue(args[action]) : args;
  if (action === "recruit") {
    return {
      action: stringValue(result.status) === "restored" ? "restore" : "recruit",
      name: stringValue(input.name) || stringValue(recordValue(result.partner).name),
      text: stringValue(input.message) || stringValue(input.duty),
      replies: [],
    };
  }
  if (action === "message") {
    const intent = stringValue(input.intent);
    return {
      action: input.inform === true || intent === "inform" ? "inform" : intent === "ask" ? "ask" : "relay",
      name: stringValue(input.to),
      text: stringValue(input.text),
      replies: [],
    };
  }
  if (action === "discuss") return { action, name: "", text: stringValue(input.title), replies: [] };
  if (action === "thread" || action === "rename" || action === "steer" || action === "status") {
    const title = recordValue(input.open).title ?? input.rename ?? input.title ?? result.title;
    return { action, name: "", text: stringValue(title), replies: [] };
  }
  if (action === "wait") {
    const replies = Array.isArray(result.results)
      ? result.results.map((entry) => stringValue(recordValue(entry).to)).filter(Boolean)
      : [];
    return { action, name: "", text: "", replies };
  }
  if (action === "dismiss" || action === "configure") return { action, name: stringValue(input.name), text: "", replies: [] };
  return { action: "roster", name: "", text: "", replies: [] };
}


function partnerActivityTitle(item: ActivityItem): PartnerActivityTitle | null {
  const call = partnerCall(item);
  if (!call) return null;
  const status = activityItemStatus(item).toLowerCase();
  if (call.action === "steer" && item.type === "tool") {
    const outcome = productToolResult(item.result?.result ?? item.call?.result).status;
    if (["unconfirmed", "uncertain", "unknown"].includes(String(outcome))) {
      const text = translate("activity.threadSteerUnknown");
      return { text, before: text, after: "", name: "" };
    }
  }
  const labels = PARTNER_ACTION_LABELS[call.action] ?? PARTNER_ACTION_LABELS.roster!;
  const running = status === "running";
  const failed = ["blocked", "incomplete", "rejected", "failed", "error", "interrupted", "canceled", "cancelled", "unknown"].includes(status);
  let key = running ? labels[0] : failed ? labels[2] : labels[1];
  let name = call.name;
  const values: Record<string, string | number> = {};
  if (call.action === "wait" && !running && !failed && call.replies.length) {
    key = call.replies.length === 1 ? "activity.partnerWaited" : "activity.partnerWaitedCount";
    name = call.replies.length === 1 ? call.replies[0]! : "";
    values.count = call.replies.length;
  }
  // The name is placed by the label, so the text around it can be shown beside a link to the partner.
  const mark = "\u0000";
  const [before = "", after = ""] = translate(key, { ...values, name: mark }).split(mark);
  return name ? { text: `${before}${name}${after}`, before, name, after } : { text: `${before}${after}`.trim(), before: `${before}${after}`.trim(), name: "", after: "" };
}


function codexNativeActivityTitle(item: ActivityItem, status: string): string {
  if (item.type !== "tool") return "";
  const native = codexNativeItemFromActivity(item);
  const type = stringValue(native.type);
  if (type === "mcpToolCall") {
    const label =
      [stringValue(native.server), stringValue(native.tool)].filter(Boolean).join(".") || translate("activity.mcpTool");
    return statusAwareTitle(status, translate("activity.callingPrefix"), translate("activity.calledPrefix"), label);
  }
  if (type === "subAgentActivity") {
    const name = codexSubagentName(native);
    const phase = stringValue(native.kind);
    if (phase === "completed") return translate("activity.subagentCompleted", { name });
    if (phase === "interacted") return translate("activity.subagentContinued", { name });
    return translate("activity.subagentStarted", { name });
  }
  if (type === "collabAgentToolCall") {
    const tool = stringValue(native.tool).toLowerCase();
    if (tool.includes("wait")) {
      return statusAwareTitle(status, translate("activity.subagentWaitingPrefix"), translate("activity.subagentWaitedPrefix"),
        translate("activity.subagentLabel"));
    }
    if (tool.includes("followup") || tool.includes("send")) {
      return translate("activity.subagentMessaged");
    }
    return statusAwareTitle(
      status,
      translate("activity.runningPrefix"),
      translate("activity.ranPrefix"),
      stringValue(native.tool) || translate("activity.collabTask"),
    );
  }
  if (type === "webSearch") {
    const query = stringValue(native.query);
    return statusAwareTitle(
      status,
      translate("activity.searchingPrefix"),
      translate("activity.searchedPrefix"),
      query ? `"${oneLine(query, 36)}"` : translate("activity.web"),
    );
  }
  if (type === "imageView") {
    return statusAwareTitle(
      status,
      translate("activity.viewingPrefix"),
      translate("activity.viewedPrefix"),
      stringValue(native.path) || translate("activity.kindImage"),
    );
  }
  if (type === "imageGeneration") {
    return statusAwareTitle(
      status,
      translate("activity.generatingPrefix"),
      translate("activity.generatedPrefix"),
      translate("activity.kindImage"),
    );
  }
  if (type === "contextCompaction") {
    return status === "running" ? translate("activity.compacting") : translate("activity.compacted");
  }
  if (type === "plan") {
    return status === "running" ? translate("activity.updatingPlan") : translate("activity.updatedPlan");
  }
  return "";
}


function toolPreview(tool: ToolPart | undefined): string {
  if (!tool) return translate("activity.tool");
  const input = recordValue(tool.input);
  const command = commandText(tool);
  const title = stringValue(input.title);
  return summarize(command || title || cleanToolLabel(tool.title, tool.toolId, translate("activity.tool")), 72);
}


function activityTargetLabel(item: ActivityItem | undefined): string {
  if (!item) {
    return "";
  }
  if (item.type === "skill") {
    return item.part.skillName ? `/${item.part.skillName.replace(/^\//, "")}` : item.part.title || "";
  }
  if (item.type === "approval") {
    return item.part.title || item.part.toolId || "";
  }
  if (item.type === "question") {
    return item.part.title || item.part.questionPrompt || "";
  }
  if (item.type === "reasoning") {
    return "";
  }
  const kind = activityItemKind(item);
  if (kind === "skill") {
    const name = activitySkillName(item);
    return name ? `/${name.replace(/^\//, "")}` : "skill";
  }
  if (kind === "edit") {
    return filePreview(item);
  }
  const tool = item.call || item.result;
  if (!tool) {
    return "";
  }
  if (kind === "search") {
    return searchTargetLabel(tool);
  }
  if (kind === "read") {
    return readTargetLabel(tool);
  }
  if (kind === "command") {
    return commandTargetLabel(tool);
  }
  if (kind === "monitor") {
    return monitorTargetLabel(item);
  }
  if (kind === "agent") {
    return claudeAgentTitleLabel(item);
  }
  if (kind === "browser") {
    return browserTargetLabel(tool);
  }
  return "";
}


function activitySkillName(item: ActivityItem): string {
  if (item.type === "skill") {
    return item.part.skillName || item.part.title || item.part.skillId;
  }
  if (item.type !== "tool") return "";
  const values = [item.call?.input, item.result?.result].map(recordValue);
  for (const value of values) {
    const name = stringValue(value.skillName) || stringValue(value.skill) || stringValue(value.name);
    if (name) return name.replace(/^skill\./, "");
  }
  return "";
}


function isSkillInvokeToolId(toolId: string): boolean {
  const normalized = toolId
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, ".");
  return normalized === "skill.invoke" || normalized.endsWith(".skill.invoke");
}


function searchTargetLabel(tool: ToolPart): string {
  const query = stringValue(recordValue(tool.input).query ?? recordValue(tool.input).pattern) || stringValue(codexNativeItemFromTool(tool).query) || commandActions(tool).map((action) => stringValue(action.query)).find(Boolean) || "";
  if (query) {
    return `"${oneLine(query, 36)}"`;
  }
  const command = commandText(tool);
  const tokens = shellWords(command);
  const executable = commandExecutable(tokens);
  if (!tokens.length || !["rg", "grep", "ag", "fd", "find"].includes(executable)) {
    return structuredTargetLabel(tool) || "";
  }
  const positional = commandPositionals(tokens.slice(1));
  if (executable === "find") {
    return summarizePathTargets(positional.length ? positional : ["."]);
  }
  if (tokens.includes("--files")) {
    return summarizePathTargets(positional) || translate("activity.file");
  }
  const pathTargets = positional.slice(1).filter(isPathLikeToken);
  if (pathTargets.length) {
    return summarizePathTargets(pathTargets);
  }
  const fallbackPaths = positional.filter(isPathLikeToken);
  if (fallbackPaths.length) {
    return summarizePathTargets(fallbackPaths);
  }
  return positional[0] ? `"${summarize(positional[0], 36)}"` : translate("activity.file");
}


function readTargetLabel(tool: ToolPart): string {
  // What the kernel named comes first: Codex's reading of its own command, then the files an ACP agent points at.
  const named = commandActions(tool).flatMap((action) => stringValue(action.name) || []);
  if (named.length || tool.paths?.length) return summarizePathTargets(named.length ? named : tool.paths!);
  const command = commandText(tool);
  const tokens = shellWords(command);
  const positional = commandPositionals(tokens.slice(1));
  const paths = positional.filter(isPathLikeToken);
  if (paths.length) {
    return summarizePathTargets(paths.slice(-2));
  }
  return structuredTargetLabel(tool) || cleanToolLabel(tool.title, tool.toolId, "");
}


/** A command is named by the programs it ran: the command itself is one click away. */
function commandTargetLabel(tool: ToolPart): string {
  const argv=recordValue(tool.input).argv;
  const literal=Array.isArray(argv)?argv.filter(x=>typeof x==="string").join(" "):commandText(tool);
  return oneLine(programsLabel(literal)||translate("activity.kindCommand"),48);
}

/** "git status、git log 等 4 个": the first programs of a command, and how many there are. */
function programsLabel(command: string): string {
  const programs = commandPrograms(command);
  const shown = programs.slice(0, 3).join(translate("activity.listSeparator"));
  return programs.length > 3 ? translate("activity.listMore", { items: shown, total: programs.length, more: programs.length - 3 }) : shown;
}

/**
 * The programs of a shell command in the order they run, each once: `cd`, variable assignments and the body of an
 * inline script are not programs, and a separator inside quotes separates nothing.
 */
function commandPrograms(command:string):string[] {
  // Read literal command heads only. No command substitutions, expansion or execution.
  const programs:string[]=[];
  let start=0, quote="";
  const add=(end:number)=>{
    const words=command.slice(start,end).trim().split(/\s+/);
    while(words[0] && /^(?:env$|[A-Za-z_]\w*=)/.test(words[0])) words.shift();
    const head=pathBaseName(words.shift()??"");
    if (!/^[\w][\w.+-]{0,28}$/.test(head) || head==="cd") return;
    let label=head;
    if(/^(?:node|python[23]?|ruby|perl|deno|bun|bash|sh|zsh)$/.test(head) &&
       words.some(w=>/^(?:-|-[ec]|-lc|<<.*|--eval)$/.test(w))) label=translate("activity.inlineScript",{program:head});
    else if(PROGRAMS_WITH_SUBCOMMAND.has(head)){
      while(words[0]?.startsWith("-")) words.splice(0,/^(-C|--prefix|--cwd|-w|--workspace)$/.test(words[0])?2:1);
      if(words[0] && /^[a-z][\w:-]{0,24}$/.test(words[0])) label+=" "+words[0];
    } else if(/^python[23]?$/.test(head) && words.includes("-m") && /^[\w.]{1,32}$/.test(words[words.indexOf("-m")+1]??"")) label+=" -m "+words[words.indexOf("-m")+1];
    if(!programs.includes(label)) programs.push(label);
  };
  for(let i=0;i<command.length && i<4096;i++){
    const c=command[i]!;
    if(c==="\\" && quote!=="'"){i++;continue}
    if(quote){if(c===quote) quote="";continue}
    if(c==="'"||c==='"'){quote=c;continue}
    if(command.startsWith("<<",i)){add(i+2);return programs}
    if(c==="\n" || c===";" || c==="|" || c==="&"){add(i);start=i+1}
    if(programs.length>=32) return programs;
  }
  add(Math.min(command.length,4096));
  return programs;
}

/** What Codex read its own command as: `read` with the file's name, `listFiles`, `search` with a query, or `unknown`. */
function commandActions(tool: ToolPart | undefined): Record<string, unknown>[] {
  const actions = recordValue(tool?.input).commandActions;
  return Array.isArray(actions) ? actions.map(recordValue) : [];
}

/** The sentence a kernel's model wrote for a command it ran (Claude's `description`), on one line. */
/** The command an approval asks about, as the kernel's request carries it: Codex's own fields, or the input of Claude's tool. */
function approvalCommand(part: ToolPart): { command: string; said: string; cwd: string } {
  const asked = recordValue(recordValue(part.input).params), input = recordValue(asked.input);
  const said = (stringValue(asked.description) || stringValue(input.description)).trim();
  return {
    command: cleanShellCommand(stringValue(asked.command) || stringValue(input.command)),
    said: said && !said.includes("\n") ? summarize(said, 96) : "",
    cwd: stringValue(asked.cwd),
  };
}


/** What an approval is about, in the words of a step: the sentence written for the command, else its programs. */
function approvalLabel(part: ToolPart): string {
  const asked = approvalCommand(part);
  return asked.said || programsLabel(asked.command) || cleanToolLabel(part.title, part.toolId, translate("activity.action"));
}


function commandDescription(tool: ToolPart | undefined): string {
  const said = oneLine(tool?.summary || stringValue(recordValue(tool?.input).toolSummary) || stringValue(recordValue(tool?.input).description),80);
  return said && !said.includes("\n") ? summarize(said, 96) : "";
}


function browserTargetLabel(tool: ToolPart): string {
  const input = recordValue(tool.input);
  const result = recordValue(tool.result);
  return (
    stringValue(input.url) ||
    stringValue(result.url) ||
    stringValue(input.title) ||
    stringValue(result.title) ||
    structuredTargetLabel(tool)
  );
}


function structuredTargetLabel(tool: ToolPart): string {
  const input = recordValue(tool.input);
  const result = recordValue(tool.result);
  return (
    [
      stringValue(input.path),
      stringValue(input.file),
      stringValue(input.filePath),
      stringValue(input.target),
      stringValue(result.path),
      stringValue(result.file),
      stringValue(result.filePath),
      stringValue(result.target),
    ].find(Boolean) || ""
  );
}


function commandText(tool: ToolPart | undefined): string {
  if (!tool) return "";
  const input = recordValue(tool.input);
  const result = recordValue(tool.result);
  return cleanShellCommand(
    stringValue(input.cmd) ||
      stringValue(input.command) ||
      stringValue(input.shellCommand) ||
      stringValue(input.args) ||
      stringValue(result.command) ||
      // An ACP agent may keep the command under a name of its own; its title for a command is the command.
      (tool.kind === "execute" ? stringValue(input.CommandLine) || tool.title : "") ||
      "",
  );
}


function isMonitorToolLabel(value: unknown): boolean {
  const normalized = stringValue(value).trim().toLowerCase();
  if (!normalized) return false;
  const segments = normalized.split(/[.:/_-]+/g).filter(Boolean);
  return segments.at(-1) === "monitor";
}


function monitorTargetLabel(item: ActivityItem): string {
  if (item.type !== "tool") return "";
  const values = [item.call?.input, item.result?.input, item.call?.result, item.result?.result].map(recordValue);
  for (const value of values) {
    const label = compactSingleLine(
      stringValue(value.description) || stringValue(value.label) || stringValue(value.title) || stringValue(value.task),
    );
    if (label) return summarize(label, 72);
  }
  return "";
}


function cleanShellCommand(command: string): string {
  let value = command.trim();
  value = value.replace(/^\/bin\/(?:zsh|bash|sh)\s+-lc\s+/, "").trim();
  if ((value.startsWith("'") && value.endsWith("'")) || (value.startsWith('"') && value.endsWith('"'))) {
    value = value.slice(1, -1);
  }
  return value.replace(/\\"/g, '"').replace(/\\'/g, "'");
}


function shellWords(command: string): string[] {
  const words: string[] = [];
  const pattern = /"((?:\\.|[^"\\])*)"|'((?:\\.|[^'\\])*)'|(\S+)/g;
  for (const match of command.matchAll(pattern)) {
    const value = match[1] ?? match[2] ?? match[3] ?? "";
    if (value) {
      words.push(value.replace(/\\(["'\\])/g, "$1"));
    }
  }
  return words;
}


function commandExecutable(tokens: string[]): string {
  const first = tokens[0] || "";
  return pathBaseName(first);
}


function commandPositionals(tokens: string[]): string[] {
  const positionals: string[] = [];
  const optionsWithValues = new Set([
    "-e",
    "-f",
    "-g",
    "--glob",
    "--type",
    "--type-add",
    "--context",
    "--after-context",
    "--before-context",
    "--max-depth",
    "--ignore-file",
  ]);
  for (let index = 0; index < tokens.length; index += 1) {
    const token = tokens[index];
    if (!token || isShellOperator(token)) {
      continue;
    }
    if (token.startsWith("-")) {
      if (optionsWithValues.has(token) && index + 1 < tokens.length) {
        index += 1;
      }
      continue;
    }
    positionals.push(token);
  }
  return positionals;
}


// forwarding-boundary: names the shell-token classification used by command presentation.
function isShellOperator(token: string): boolean {
  return ["|", "||", "&&", ";", ">", ">>", "<", "2>", "2>>"].includes(token);
}


function isPathLikeToken(token: string): boolean {
  const value = token.trim();
  if (!value || value.startsWith("$")) {
    return false;
  }
  return (
    value === "." ||
    value === ".." ||
    value.startsWith("/") ||
    value.startsWith("~/") ||
    value.includes("/") ||
    /\.[A-Za-z0-9]{1,8}$/.test(value) ||
    ["src", "web", "extension", "scripts", "test", "tests", "docs"].includes(value)
  );
}


function summarizePathTargets(paths: string[]): string {
  const cleaned = uniqueStrings(paths.map(cleanPathToken).filter(Boolean));
  if (!cleaned.length) {
    return "";
  }
  if (cleaned.length === 1) {
    return displayPathTarget(cleaned[0]!);
  }
  const first = displayPathTarget(cleaned[0]!);
  return translate("activity.moreLocations", { first, count: cleaned.length });
}


function cleanPathToken(path: string): string {
  return path
    .replace(/^['"]|['"]$/g, "")
    .replace(/[,:;]+$/g, "")
    .trim();
}


function displayPathTarget(path: string): string {
  if (path === ".") {
    return translate("activity.currentDirectory");
  }
  if (path === "..") {
    return translate("activity.parentDirectory");
  }
  const normalized = path.replace(/\\/g, "/");
  const base = pathBaseName(normalized);
  if (/\.[A-Za-z0-9]{1,8}$/.test(base)) {
    return base;
  }
  if (normalized.startsWith("/") && base) {
    return base;
  }
  return normalized;
}


function compactActivityDetailPaths(detail: string): string {
  return detail
    .split(" · ")
    .map((segment) => {
      const cwdMatch = segment.match(/^cwd:\s*(.+)$/);
      if (cwdMatch?.[1]) {
        return `cwd: ${compactPathLabel(cwdMatch[1])}`;
      }
      return segment;
    })
    .join(" · ");
}


function compactPathLabel(path: string): string {
  const cleaned = cleanPathToken(path).replace(/[\\/]+$/g, "");
  if (!cleaned) {
    return path;
  }
  if (cleaned === ".") {
    return translate("activity.currentDirectory");
  }
  if (cleaned === "..") {
    return translate("activity.parentDirectory");
  }
  return pathBaseName(cleaned) || cleaned;
}


function commandActivityKind(tool: ToolPart | undefined): string {
  // Codex says what it read its command as; only where it says nothing is the command's first word a guess.
  const read = commandActions(tool).map((action) => stringValue(action.type));
  if (read.length) {
    if (read.every((type) => type === "read" || type==="listFiles")) return "read";
    return read.every((type) => type === "read" || type === "search" || type === "listFiles") ? "search" : "command";
  }
  const command = commandText(tool);
  if (!command) return "command";
  if (/[;&|\n]/.test(command)) return "command";
  const searchesFiles =
    /^(rg|grep|ag|fd|find)\b/.test(command) ||
    (/\b(rg|grep|ag|fd|find)\b/.test(command) && /\b(-n|--files|--glob|--hidden)\b/.test(command));
  if (searchesFiles) {
    return "search";
  }
  if (/^(sed|cat|nl|head|tail|wc|ls|tree)\b/.test(command)) {
    return "read";
  }
  if (/^(apply_patch|patch)\b/.test(command)) {
    return "edit";
  }
  return "command";
}


function readableResultText(value: unknown): string {
  const preferredKeys = ["output", "stdout", "stderr", "text", "message", "summary", "observation", "title"];
  const lines: string[] = [];
  visitSafeJsonValues(value, ({ value: current }) => {
    if (typeof current === "string") {
      if (current) lines.push(current);
      return false;
    }
    if (Array.isArray(current)) return true;
    if (!current || typeof current !== "object") return false;
    const record = current as Record<string, unknown>;
    lines.push(
      ...preferredKeys
        .map((key) => record[key])
        .filter((item): item is string => typeof item === "string" && Boolean(item.trim())),
    );
    return false;
  });
  return lines.join("\n");
}


function extractArtifactCardsFromValue(value: unknown, depth = 0): ActivityArtifactCard[] {
  if (depth > 4 || value === undefined || value === null) {
    return [];
  }
  if (typeof value === "string") {
    return [];
  }
  if (Array.isArray(value)) {
    return value.flatMap((item) => extractArtifactCardsFromValue(item, depth + 1));
  }
  if (typeof value !== "object") {
    return [];
  }
  const record = value as Record<string, unknown>;
  const direct = artifactCardFromRecord(record);
  const nestedKeys = [
    "artifact",
    "artifacts",
    "artifact_ref",
    "artifact_refs",
    "artifactRef",
    "artifactRefs",
    "outputArtifact",
    "outputArtifacts",
    "assets",
    "files",
    "outputs",
  ];
  const nested = nestedKeys.flatMap((key) =>
    key in record ? extractArtifactCardsFromValue(record[key], depth + 1) : [],
  );
  return [...(direct ? [direct] : []), ...nested];
}


function artifactCardFromRecord(record: Record<string, unknown>): ActivityArtifactCard | null {
  const preview = recordValue(record.preview);
  const data = recordValue(record.data);
  const embeddedImageUri =
    stringValue(record.imageUri) ||
    stringValue(record.image_url) ||
    stringValue(record.imageUrl) ||
    stringValue(preview.imageUri) ||
    stringValue(data.imageUri) ||
    imageUriFromAssets(record.assets);
  const uri =
    stringValue(record.uri) ||
    stringValue(record.url) ||
    stringValue(record.href) ||
    stringValue(preview.uri) ||
    stringValue(data.uri);
  const path =
    stringValue(record.path) ||
    stringValue(record.filePath) ||
    stringValue(record.file_path) ||
    stringValue(data.filePath) ||
    stringValue(data.path);
  const type = stringValue(record.type) || stringValue(record.kind) || stringValue(data.type);
  const mimeType =
    stringValue(record.mimeType) ||
    stringValue(record.mime_type) ||
    stringValue(preview.mimeType) ||
    stringValue(data.mimeType);
  const title =
    stringValue(record.title) ||
    stringValue(record.name) ||
    stringValue(record.fileName) ||
    stringValue(data.fileName) ||
    pathBaseName(path || uri || embeddedImageUri) ||
    stringValue(record.id);
  const id = stringValue(record.id) || stringValue(record.artifactId) || stringValue(record.artifact_id) || title;
  const imageUri =
    embeddedImageUri ||
    (id && /image/i.test(`${type} ${mimeType}`) ? (options.resolveArtifactUrl?.(id) ?? "") : "");
  const summary =
    stringValue(record.summary) ||
    stringValue(record.description) ||
    stringValue(preview.text) ||
    stringValue(data.summary) ||
    path ||
    uri ||
    imageUri;
  const hasSignal = Boolean(
    title &&
      (imageUri ||
        uri ||
        path ||
        summary ||
        /artifact|asset|image|file|document|diff|patch|snapshot/i.test(type) ||
        /image|text|pdf|json|markdown|zip|octet-stream/i.test(mimeType) ||
        stringValue(record.artifactId) ||
        stringValue(record.artifact_id)),
  );
  if (!hasSignal) {
    return null;
  }
  return {
    id,
    title,
    kind: artifactKindLabel(type, mimeType, imageUri),
    summary,
    uri,
    imageUri,
    path,
    mimeType,
  };
}


function imageUriFromAssets(value: unknown): string {
  if (!Array.isArray(value)) {
    return "";
  }
  for (const item of value) {
    const record = recordValue(item);
    const kind =
      `${stringValue(record.kind)} ${stringValue(record.type)} ${stringValue(record.mimeType)}`.toLowerCase();
    const uri = stringValue(record.uri) || stringValue(record.url);
    if (uri && (kind.includes("image") || /^data:image\//.test(uri))) {
      return uri;
    }
  }
  return "";
}


// kind 是展示文案，会随语言变化且可能被持久化为中英任一版本；判断是否图片一律走这里。
const IMAGE_KIND_LABELS = ["Image", "图片", translate("activity.kindImage")];


function isImageArtifactKind(kind: string): boolean {
  return IMAGE_KIND_LABELS.includes(kind);
}


function artifactKindLabel(type: string, mimeType: string, imageUri: string): string {
  const value = `${type} ${mimeType}`.toLowerCase();
  if (imageUri || value.includes("image")) {
    return translate("activity.kindImage");
  }
  if (value.includes("diff") || value.includes("patch")) {
    return translate("activity.kindDiff");
  }
  if (value.includes("markdown") || value.includes("text") || value.includes("document")) {
    return translate("activity.kindDocument");
  }
  if (value.includes("file") || value.includes("pdf") || value.includes("zip")) {
    return translate("activity.file");
  }
  return translate("activity.kindArtifact");
}


function uniqueArtifactCards(cards: ActivityArtifactCard[]): ActivityArtifactCard[] {
  const seen = new Set<string>();
  const output: ActivityArtifactCard[] = [];
  for (const card of cards) {
    const key = [card.id, card.title, card.uri, card.path, card.imageUri].filter(Boolean).join("|");
    if (!key || seen.has(key)) {
      continue;
    }
    seen.add(key);
    output.push(card);
  }
  return output;
}


function codexNativeItemFromActivity(item: ActivityItem): Record<string, unknown> {
  if (item.type !== "tool") return {};
  if(isCodexNativeItem(recordValue(item.result?.result))) return recordValue(item.result?.result);
  const resultItem = item.result ? codexNativeItemFromTool(item.result) : {};
  if (stringValue(resultItem.type)) return resultItem;
  return item.call ? codexNativeItemFromTool(item.call) : {};
}


/** Codex reports a subagent by its task path, for example `/root/trip_plan`. */
function codexSubagentName(native: Record<string, unknown>): string {
  const path = stringValue(native.agentPath);
  return path.split("/").filter(Boolean).pop() || translate("activity.subagentLabel");
}


// One delegated agent can start, receive follow-ups and complete; count it once.
function countDelegatedAgents(items: ActivityItem[]): number {
  const agents = new Set<string>();
  items.forEach((item, index) => {
    if (!["agent","collab"].includes(activityItemKind(item)) || partnerCall(item) || (item.type==="tool" && item.call?.toolId==="channel")) return;
    const native = codexNativeItemFromActivity(item);
    const type = stringValue(native.type);
    if (type === "collabAgentToolCall") return;
    agents.add(type === "subAgentActivity" ? stringValue(native.agentThreadId) || stringValue(native.agentPath) : `item:${index}`);
  });
  return agents.size;
}


function activityItemElapsedMs(item: ActivityItem): number | undefined {
  if (item.type === "reasoning") return item.part.elapsedMs;
  if (item.type !== "tool") return undefined;
  if(item.result?.durationMs!=null) return item.result.durationMs;
  const fromResult =
    numberValue(recordValue(item.result?.result).elapsedMs) ?? numberValue(recordValue(item.result?.input).elapsedMs);
  if (fromResult !== undefined) return fromResult;
  return numberValue(recordValue(item.call?.input).elapsedMs) ?? numberValue(recordValue(item.call?.result).elapsedMs);
}


function formatElapsedMs(elapsedMs: number | undefined): string {
  if (elapsedMs === undefined || elapsedMs < 0) return "";
  if (elapsedMs >= 0 && elapsedMs < 1000) return "<1s";
  const totalSeconds = Math.round(elapsedMs / 1000);
  if (totalSeconds <= 0) return "";
  if (totalSeconds < 60) return `${totalSeconds}s`;
  const minutes = Math.floor(totalSeconds / 60);
  const seconds = totalSeconds % 60;
  if (minutes < 60) return seconds ? `${minutes}m ${seconds}s` : `${minutes}m`;
  const hours = Math.floor(minutes / 60);
  const remMinutes = minutes % 60;
  return remMinutes ? `${hours}h ${remMinutes}m` : `${hours}h`;
}


function codexNativeItemFromTool(tool: ToolPart | undefined): Record<string, unknown> {
  if (!tool) return {};
  const input = recordValue(tool.input);
  if (isCodexNativeItem(input)) return input;
  const result = recordValue(tool.result);
  if (isCodexNativeItem(result)) return result;
  return {};
}


function isCodexNativeItem(value: Record<string, unknown>): boolean {
  return ["reasoning","commandExecution","webSearch","fileChange","imageGeneration","imageView","subAgentActivity","collabAgentToolCall","contextCompaction","mcpToolCall","plan"].includes(stringValue(value.type));
}


function numberValue(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value) ? value : undefined;
}


function filePreview(item: ActivityItem): string {
  const files = activityItemFileHints(item);
  if (files.length === 1) return summarize(files[0]!, 54);
  if (files.length > 1) return translate("activity.files", { count: files.length });
  return translate("activity.fileChanges");
}


function editActivityInfo(
  item: ActivityItem,
): { label: string; fullPaths: string[]; added?: number; removed?: number } | null {
  const fullPaths = activityItemFileHints(item);
  const stats = editStatsFromItem(item);
  if (fullPaths.length > 1) {
    return {
      label: translate("activity.files", { count: fullPaths.length }),
      fullPaths,
      ...stats,
    };
  }
  const fullPath = fullPaths[0] || filePreview(item);
  return {
    label: pathBaseName(fullPath),
    fullPaths: fullPaths.length ? fullPaths : [fullPath],
    ...stats,
  };
}


// Build a renderable line-level diff for an edit activity, source-agnostic:
//   1. an explicit unified `diff`/`patch` string (codex apply_patch style), parsed by leading +/-/@@;
//   2. otherwise reconstructed from old/new strings (Claude Edit) or per-edit pairs (MultiEdit).
// Returns null when there's nothing diff-like to show (caller falls back to no expandable block).
const changes = new WeakMap<ActivityItem,{lines:EditDiffLine[];exact:boolean}>();
function editDiffFromItem(item:ActivityItem):EditDiffLine[] | null {
  if(item.type!=="tool" || activityItemStatus(item)!=="complete") return null;
  const cached=changes.get(item);
  if(cached) return cached.lines.length?cached.lines:null;
  const result={lines:[] as EditDiffLine[],exact:true};
  const {lines}=result;
  const input=recordValue(item.call?.input??item.result?.input);
  const output=recordValue(item.result?.result);
  const blocks = item.result?.diffs ?? item.call?.diffs;
  const files = Array.isArray(output.changes)?output.changes:input.changes;
  const values=blocks?.length?blocks:Array.isArray(files)&&files.length?files:
    output.diff || output.patch || output.oldText!==undefined ? [output] :
    Array.isArray(input.Edits)?input.Edits:Array.isArray(input.edits)?input.edits:[input];
  for(const entry of values){
    const row=recordValue(entry);
    const diff=stringValue(row.diff ?? row.patch);
    if(diff && /^(?:@@|diff |--- |\*\*\* |[+-])/m.test(diff)){
      lines.push(...parseUnifiedDiffLines(diff));continue;
    }
    const before=row.oldText??row.old_string??row.oldString??row.Target??row.old;
    const after=row.newText??row.new_string??row.newString??row.Replacement??row.new;
    if(typeof after!=="string" && typeof before!=="string") continue;
    if(typeof before!=="string" || typeof after!=="string") result.exact=false;
    if(values.length>1) lines.push({kind:"meta",text:stringValue(row.path)});
    const chunks=diffLines(stringValue(before),stringValue(after),{maxEditLength:4000,timeout:150});
    if(!chunks){ result.exact=false; continue; }
    for(const chunk of chunks){
      const kind=chunk.added?"add":chunk.removed?"del":"context";
      const rows=chunk.value.replace(/\r?\n$/,"").split(/\r?\n/);
      for(let i=0;i<rows.length;i++){
        if(kind==="context" && rows.length>8 && i===3){ lines.push({kind:"meta",text:"…"}); i=rows.length-3; }
        lines.push({kind,text:rows[i]!});
      }
    }
  }
  changes.set(item,result);
  return lines.length?lines:null;
}

function parseUnifiedDiffLines(text: string): EditDiffLine[] {
  const out: EditDiffLine[] = [];
  for (const raw of String(text || "").split(/\r?\n/)) {
    if (/^(?:diff |index |--- |\+\+\+ |@@)/.test(raw)) {
      out.push({ kind: "meta", text: raw });
      continue;
    }
    if (raw.startsWith("+")) {
      out.push({ kind: "add", text: raw.slice(1) });
    } else if (raw.startsWith("-")) {
      out.push({ kind: "del", text: raw.slice(1) });
    } else {
      out.push({ kind: "context", text: raw.replace(/^ /, "") });
    }
  }
  // Drop a leading/trailing run of blank context lines so the block hugs its content.
  while (out.length && out[0]?.kind === "context" && out[0].text === "") out.shift();
  while (out.length && out.at(-1)?.kind === "context" && out.at(-1)?.text === "") out.pop();
  return out;
}


function activityItemFileHints(item: ActivityItem): string[] {
  if(item.type!=="tool") return [];
  const input=recordValue(item.call?.input??item.result?.input), output=recordValue(item.result?.result);
  const paths=[...item.call?.paths??[],...item.result?.paths??[]];
  for(const row of [input,output,...(item.result?.diffs??[]).map(recordValue)]){
    for(const field of ["path","Path","file","file_path","filePath","filepath","filename","target_path"]){
      const name=stringValue(row[field]);
      if(name && !/[\r\n\0]/.test(name)) paths.push(name);
    }
    if(Array.isArray(row.changes)) for(const file of row.changes) paths.push(stringValue(recordValue(file).path));
    if(typeof row.patch==="string") for(const m of row.patch.matchAll(/^\*\*\* (?:Add|Delete|Update) File: ([^\r\n]+)/gm)) paths.push(m[1]!);
  }
  return uniqueStrings(paths.filter(Boolean));
}
function editStatsFromItem(item:ActivityItem) {
  const lines=editDiffFromItem(item);
  if(!lines || !changes.get(item)?.exact) return {};
  return {added:lines.filter(x=>x.kind==="add").length,removed:lines.filter(x=>x.kind==="del").length};
}

function aggregateReasoningElapsedMs(items: ActivityItem[]): number | undefined {
  let total = 0;
  let found = false;
  for (const item of items) {
    if (activityItemKind(item) !== "reasoning") {
      continue;
    }
    const elapsed = activityItemElapsedMs(item);
    if (elapsed !== undefined) {
      total += elapsed;
      found = true;
    }
  }
  return found ? total : undefined;
}


function pathBaseName(path: string): string {
  return path.split(/[\\/]/).filter(Boolean).pop() || path;
}


function uniqueStrings(values: string[]): string[] {
  return [...new Set(values.map((value) => value.trim()).filter(Boolean))];
}


function recordValue(value: unknown): Record<string, unknown> {
  return value && typeof value === "object" && !Array.isArray(value) ? (value as Record<string, unknown>) : {};
}


function stringValue(value: unknown): string {
  return typeof value === "string" ? value : "";
}


function formatMessageValue(value: unknown): string {
  if (typeof value === "string") return value;
  if (value === undefined) return "";
  return formatJson(value);
}


function questionPromptLabel(part: ToolPart): string {
  const input = recordValue(part?.questionInput);
  const params = recordValue(input.params);
  return (
    part.questionPrompt ||
    stringValue(params.title) ||
    stringValue(params.prompt) ||
    stringValue(params.message) ||
    translate("activity.answer")
  );
}


function buildQuestionResponse(
  part: ToolPart,
  answer: string | Record<string, string | string[]>,
): Record<string, unknown> {
  if (part.interaction?.questions) return {answers: answer};
  const input = recordValue(part?.questionInput);
  const isAskUserQuestion = stringValue(input.toolName) === "AskUserQuestion";
  const ids = isAskUserQuestion ? askUserQuestionAnswerKeysFromInput(input) : questionIdsFromInput(input);
  const firstQuestionId = ids[0] || "";
  const fallbackAnswer = typeof answer === "string" ? answer.trim() : "";
  const answersById =
    typeof answer === "string"
      ? firstQuestionId
        ? { [firstQuestionId]: fallbackAnswer }
        : {}
      : Object.fromEntries(
          Object.entries(answer).map(([key, value]) => [key, Array.isArray(value) ? value : value.trim()]),
        );

  if (isAskUserQuestion) {
    const answersByQuestion = canonicalAskUserQuestionAnswers(
      input,
      Object.fromEntries(
        Object.entries(answersById).map(([id, value]) => [id, Array.isArray(value) ? value.join(", ") : value]),
      ),
    );
    return Object.keys(answersByQuestion).length
      ? { answers: answersByQuestion }
      : { answers: firstQuestionId ? { [firstQuestionId]: fallbackAnswer } : { answer: fallbackAnswer } };
  }

  if (stringValue(input.method) === "mcpServer/elicitation/request") {
    if (Object.keys(answersById).length) {
      return { content: answersById };
    }
    return {
      content: firstQuestionId ? { [firstQuestionId]: fallbackAnswer } : { answer: fallbackAnswer },
    };
  }
  if (Object.keys(answersById).length) {
    return {
      answers: Object.fromEntries(
        Object.entries(answersById).map(([id, value]) => [
          id,
          { answers: Array.isArray(value) ? value : value ? [value] : [] },
        ]),
      ),
    };
  }
  return {
    answers: firstQuestionId
      ? { [firstQuestionId]: { answers: fallbackAnswer ? [fallbackAnswer] : [] } }
      : { answer: fallbackAnswer },
  };
}


function questionIdsFromInput(input: Record<string, unknown>): string[] {
  const containers = [
    input,
    recordValue(input.params),
    recordValue(input.input),
    recordValue(recordValue(input.params).input),
  ];
  for (const container of containers) {
    const ids = questionIdsFromParams(container);
    if (ids.length) {
      return ids;
    }
  }
  return [];
}


function questionIdsFromParams(params: Record<string, unknown>): string[] {
  const questions = Array.isArray(params.questions)
    ? params.questions
    : Array.isArray(params.fields)
      ? params.fields
      : [];
  return questions
    .map((question) => {
      const value = recordValue(question);
      return (
        stringValue(value.id) || stringValue(value.name) || stringValue(value.header) || stringValue(value.question)
      );
    })
    .filter(Boolean);
}


function askUserQuestionAnswerKeysFromInput(input: Record<string, unknown>): string[] {
  const questions = askUserQuestionItemsFromInput(input);
  return questions
    .map((question, questionIndex) => {
      const value = recordValue(question);
      return (
        stringValue(value.question) ||
        stringValue(value.header) ||
        stringValue(value.id) ||
        stringValue(value.name) ||
        `question_${questionIndex + 1}`
      );
    })
    .filter(Boolean);
}


function canonicalAskUserQuestionAnswers(
  input: Record<string, unknown>,
  answers: Record<string, string>,
): Record<string, string> {
  const questions = askUserQuestionItemsFromInput(input);
  if (!questions.length) {
    return answers;
  }
  const aliases = new Map<string, string>();
  questions.forEach((question, questionIndex) => {
    const value = recordValue(question);
    const canonical =
      stringValue(value.question) ||
      stringValue(value.header) ||
      stringValue(value.id) ||
      stringValue(value.name) ||
      `question_${questionIndex + 1}`;
    [
      value.id,
      value.name,
      value.header,
      value.question,
      value.title,
      value.label,
      value.prompt,
      value.message,
      value.text,
      `question_${questionIndex + 1}`,
    ].forEach((alias) => {
      const key = stringValue(alias);
      if (key) {
        aliases.set(key, canonical);
      }
    });
  });
  return Object.fromEntries(
    Object.entries(answers)
      .filter(([, value]) => value.trim())
      .map(([key, value]) => [aliases.get(key) || key, value.trim()]),
  );
}


function askUserQuestionItemsFromInput(input: Record<string, unknown>): unknown[] {
  const containers = [
    input,
    recordValue(input.input),
    recordValue(input.params),
    recordValue(recordValue(input.params).input),
  ];
  for (const container of containers) {
    if (Array.isArray(container.questions)) {
      return container.questions;
    }
  }
  return [];
}
return { stageTitle, partnerActivityTitle, readClusterTitle, activityItemOpened, buildActivityRenderNodes, buildActivityItems, choiceFormFromItem, summarizeActivityItems, primaryActivityKind, activityItemTitle, activityItemDetail, artifactCardsFromItem, activityItemDetailDisplay, activityItemTitleTooltip, activityItemError, activityItemStatus, activityItemKind, isImageArtifactKind, formatElapsedMs, editActivityInfo, editDiffFromItem, questionPromptLabel, buildQuestionResponse };
}
