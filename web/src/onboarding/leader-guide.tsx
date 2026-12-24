import { ChatProvider, QuestionForm } from "@olorinm/agent-ui";
import { Button } from "@olorinm/agent-ui/app";
import type { PartnerRef } from "../api/http";
import { useI18n } from "../i18n";
import "./onboarding.css";

/**
 * The Leader's opening line in the conversation. The three interactive starters sit right above the composer
 * in Mau's native `<QuestionForm immediate>` (`allowCustom: false`, direct click fills the composer).
 */
export function LeaderGuide({ leader }: { leader: PartnerRef }) {
  const { language } = useI18n(), zh = language === "zh-CN";
  return (
    <div className="mau-onb-guide">
      <p>{zh ? `嗨！我是 ${leader.name}，有事先找我就行。` : `Hi! I'm ${leader.name}. Start with me.`}</p>
    </div>
  );
}

export function LeaderGuideQuestion({ teammates, thread, discuss, permission, onTry, onSkip, skipping }: {
  onSkip(): void;
  skipping: boolean;
  permission: {
    mutate(choice: "default" | "bypass"): void;
    isPending: boolean;
    isError: boolean;
  } | undefined;
  teammates: readonly PartnerRef[];
  thread: boolean;
  discuss: boolean;
  onTry(text: string, delegate: boolean): void;
}) {
  const { language } = useI18n(), zh = language === "zh-CN";
  const mate = teammates[teammates.length - 1]?.name ?? (zh ? "伙伴" : "a teammate");
  const drafts: Record<string, string> = {
    delegate: zh
      ? `帮我想三个周末能做完的小项目，再让${mate}挑一个最容易动手的。`
      : `Think of three projects I could finish in a weekend, then have ${mate} pick the easiest to start.`,
    thread: zh
      ? "/thread 把周末做一个记账小工具的想法拆成今晚就能开工的步骤"
      : "/thread Break a weekend expense tracker project into steps I can start tonight",
    discuss: zh
      ? "/discuss 周末小项目：做个小工具，还是写篇长文？"
      : "/discuss Weekend project: build a small tool, or write a long post?",
  };
  const options = [
    { value: "delegate", label: zh ? "派活" : "Hand it off", description: zh ? "丢给我一件事，该谁干我来分" : "Give me a job; I decide who does it" },
    ...(thread ? [{ value: "thread", label: zh ? "开话题" : "Open a thread", description: zh ? "要深聊的事单开一条，这里不乱" : "Deep dives get their own lane; this one stays tidy" }] : []),
    ...(discuss ? [{ value: "discuss", label: "/discuss", description: zh ? "拉大家各说各的，再互相挑刺" : "Everyone answers alone, then picks at each other" }] : []),
  ];
  return (
    <div className="mau-question-dock mau-onb-qdock">
      <ChatProvider Button={Button}>
        <QuestionForm immediate
          key={permission ? "permission" : "start"}
          onDecline={onSkip}
          pending={skipping || !!permission?.isPending}
          error={permission?.isError && <div className="thread-approval-error" role="alert">
            {zh ? "权限未能全部保存，请检查伙伴权限后重试，或保持默认确认。" : "Could not save all changes. Check partner permissions and retry or keep defaults."}
          </div>}
          questions={[permission ? {
            id: "onboarding-permission",
            title: zh
              ? "伙伴执行操作前，要先问你吗？\n本机模式无隔离，跳过审批后可直接执行命令和读写文件。"
              : "Should partners ask before acting?\nLocal mode has no isolation. Skipping approvals lets partners run commands and read or write files directly.",
            allowCustom: false,
            options: [
              { value: "bypass", label: zh ? "全部跳过审批（更流畅）· 推荐" : "Skip all approvals · Recommended" },
              { value: "default", label: zh ? "按需询问" : "Ask when needed" },
            ],
          } : {
            id: "onboarding-start",
            title: zh ? "先试哪一招？" : "Which move first?",
            allowCustom: false,
            options,
          }]}
          onChoose={(value) => {
            if (permission) {
              if (value === "bypass" || value === "default") permission.mutate(value);
              return;
            }
            const draft = drafts[value];
            if (draft) onTry(draft, value === "delegate");
          }}
          onWrite={() => undefined}
        />
      </ChatProvider>
    </div>
  );
}
