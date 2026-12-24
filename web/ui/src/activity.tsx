import { useState, type ReactNode } from "react";
import clsx from "clsx";
import { ChevronRight, Wrench } from "lucide-react";

/** Tool labels and semantics belong to the caller; this owns the shared layout. */
export function ActivityRow(props: {
  title: ReactNode;
  status?: string;
  icon?: ReactNode;
  className?: string;
  titleTooltip?: string;
  detail?: { label: ReactNode; title?: string };
  fullDetail?: string;
  header?: ReactNode;
  children?: ReactNode;
  error?: string;
  errorTitle?: string;
}) {
  const [open, setOpen] = useState(false);
  return (
    <div
      className={clsx(
        "thread-activity-row",
        `status-${props.status ?? "completed"}`,
        props.className,
      )}
    >
      <span className="thread-activity-row-icon" aria-hidden="true">
        {props.icon ?? <Wrench size={14} />}
      </span>
      <div className="thread-activity-row-body">
        {props.header ?? (
          <>
            {props.fullDetail ? (
              <button
                type="button"
                className="thread-activity-row-toggle"
                aria-expanded={open}
                title={props.titleTooltip}
                onClick={() => setOpen(!open)}
              >
                <span className="thread-activity-row-title-line">
                  <span className="thread-activity-row-title">
                    {props.title}
                  </span>
                  <ChevronRight
                    className="thread-activity-row-detail-chevron"
                    size={13}
                    strokeWidth={2.1}
                    aria-hidden="true"
                  />
                </span>
                {props.detail?.label ? (
                  <span className="thread-activity-row-detail">
                    {props.detail.label}
                  </span>
                ) : null}
              </button>
            ) : (
              <>
                <div
                  className="thread-activity-row-title"
                  title={props.titleTooltip}
                >
                  {props.title}
                </div>
                {props.detail ? (
                  <div
                    className="thread-activity-row-detail"
                    title={props.detail.title}
                  >
                    {props.detail.label}
                  </div>
                ) : null}
              </>
            )}
            {props.fullDetail && open ? (
              <pre className="thread-activity-row-full-detail">
                {props.fullDetail}
              </pre>
            ) : null}
          </>
        )}
        {props.children}
        {props.error ? (
          <div
            className="thread-activity-row-error"
            role="alert"
            title={props.errorTitle}
          >
            {props.error}
          </div>
        ) : null}
      </div>
    </div>
  );
}
export function EditDiff({
  lines,
  label = "Changes",
}: {
  lines: Array<{ kind: "add" | "del" | "meta" | "context"; text: string }>;
  label?: string;
}) {
  return (
    <pre className="thread-activity-edit-diff" aria-label={label}>
      {lines.map((line, index) => (
        <code
          key={index}
          className={`thread-activity-edit-diff-line is-${line.kind}`}
        >
          <span className="thread-activity-edit-diff-sign" aria-hidden="true">
            {line.kind === "add"
              ? "+"
              : line.kind === "del"
                ? "-"
                : line.kind === "meta"
                  ? ""
                  : " "}
          </span>
          <span className="thread-activity-edit-diff-text">{line.text}</span>
        </code>
      ))}
    </pre>
  );
}
