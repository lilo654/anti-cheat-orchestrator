import { useEffect } from "react";

/**
 * One-shot approval card.
 * Structure adapted from deepseek-harness
 * packages/client/ui-approval ApprovalCard and ApprovalPanel (MIT).
 * Copyright (c) 2026 DeepSeek
 * Commit 5cbf6b8d614020bb10f4c1343b0f26c61a40767f.
 * Allow applies to this call only. There is no "always allow".
 */
export function ApprovalCard(props: {
  title: string;
  description: string;
  detail: string | null;
  onAllow: () => void;
  onReject: () => void;
}) {
  const { onAllow, onReject } = props;
  useEffect(() => {
    const onKey = (event: KeyboardEvent): void => {
      const target = event.target;
      if (target instanceof HTMLElement && (target.tagName === "INPUT" || target.tagName === "TEXTAREA")) return;
      if (event.key === "Enter") {
        event.preventDefault();
        onAllow();
      } else if (event.key === "Escape") {
        event.preventDefault();
        onReject();
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [onAllow, onReject]);

  return (
    <section className="approval" aria-live="assertive">
      <div className="strip">等待决定</div>
      <div className="card-body">
        <h2>{props.title}</h2>
        <p>{props.description}</p>
        {props.detail ? <pre>{props.detail}</pre> : null}
        <div className="actions">
          <button type="button" className="reject" onClick={onReject}>拒绝</button>
          <button type="button" className="allow" onClick={onAllow}>仅此一次</button>
        </div>
      </div>
    </section>
  );
}
