import { ChatProvider, QuestionForm } from "@olorinm/agent-ui";
import { Button } from "@olorinm/agent-ui/app";
import type { PartnerRef } from "../api/http";
import { useI18n } from "../i18n";
import type { KernelInfo } from "./starter-team";
import "./onboarding.css";

/**
 * The one next step offered after a teammate answers: rendered with Mau's native `<QuestionForm immediate>` in direct-click
 * mode (`allowCustom: false`). Picking `/discuss` fills an editable line into the composer; nothing sends on its own.
 */
export function DiscussNextStep({ reviewers, missing, onPrefill, onLogin, onDismiss }: {
  leader: PartnerRef;
  reviewers: readonly PartnerRef[];
  missing?: KernelInfo | undefined;
  onPrefill(text: string): void;
  onLogin(kernel: KernelInfo): void;
  onDismiss(): void;
}) {
  const { language } = useI18n(), zh = language === "zh-CN";
  const names = reviewers.map((item) => item.name);
  const listed = names.join(zh ? "和" : " and ");
  const mentions = names.map((name) => "@" + name).join(" ");
  const draft = zh ? `/discuss ${mentions} 请各自独立评审上面的方案：最大的风险是什么？有没有更简单的做法？`
    : `/discuss ${mentions} Review the plan above independently: what is the biggest risk, and is there a simpler way?`;
  const title = missing
    ? (zh ? "只有一个模型在场，挑刺得再来一位～" : "Only one model here. A second opinion needs a second one.")
    : (zh ? `要不要拉${listed}来挑挑刺？` : `Want ${listed} to poke holes in this?`);
  const options = missing
    ? [
      { value: "login", label: zh ? `登录 ${missing.product}` : `Sign in to ${missing.product}` },
      { value: "dismiss", label: zh ? "先不用" : "Not now" },
    ]
    : [
      { value: "prefill", label: zh ? "预填 /discuss" : "Fill in /discuss" },
      { value: "dismiss", label: zh ? "先不用" : "Not now" },
    ];
  return (
    <div className="mau-question-dock mau-onb-qdock">
      <ChatProvider Button={Button}>
        <QuestionForm immediate
          pending={false}
          questions={[{ id: "onboarding-discuss", title, allowCustom: false, options }]}
          onChoose={(choice) => {
            if (choice === "prefill") onPrefill(draft);
            else if (choice === "login" && missing) onLogin(missing);
            else onDismiss();
          }}
          onWrite={() => undefined}
        />
      </ChatProvider>
    </div>
  );
}
