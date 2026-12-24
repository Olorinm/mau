import { TextButton } from "@olorinm/agent-ui/app";
import { useI18n } from "../i18n";

/** A failed action, said in one line, with Retry where it can be repeated and Dismiss to let it go. */
export function InlineError({ message, onRetry, onDismiss, retryLabel }: {
  message: string;
  /** What Retry does, where saying so is clearer. */
  retryLabel?: string | undefined;
  onRetry?: (() => void) | undefined;
  onDismiss?: (() => void) | undefined;
}) {
  const { t } = useI18n();
  return (
    <span role="alert" className="thread-approval-error mau-inline-error">
      <span>{message}</span>
      {onRetry ? <TextButton onClick={onRetry}>{retryLabel ?? t("common.retry")}</TextButton> : null}
      {onDismiss ? <TextButton onClick={onDismiss}>{t("common.dismiss")}</TextButton> : null}
    </span>
  );
}
