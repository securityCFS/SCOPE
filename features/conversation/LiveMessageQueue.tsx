"use client";
import { ArrowRight, LoaderCircle, X } from "lucide-react";
import { useLocale } from "@/lib/i18n";

export type DeliveryMode = "queue" | "steer";

export type QueuedMessageItem = {
  id: string;
  prompt: string;
  createdAt?: number;
  pending?: boolean;
  steering?: boolean;
};

export function LiveMessageQueue({
  items,
  steeringItem = null,
  onSteer,
  onCancel,
  disabled = false,
}: {
  items: QueuedMessageItem[];
  steeringItem?: { id: string; prompt: string } | null;
  onSteer: (id: string) => void;
  onCancel?: (id: string) => void;
  disabled?: boolean;
}) {
  const { tr } = useLocale();
  if (!items.length && !steeringItem) return null;

  return (
    <div
      className="live-queue-panel"
      role="region"
      aria-label={tr("待发消息队列", "Queued messages")}
    >
      {steeringItem && (
        <div className="live-queue-steering" role="status">
          <LoaderCircle size={13} className="is-spinning" />
          <span className="live-queue-steering-badge">
            {tr("引导中", "Steering")}
          </span>
          <span className="live-queue-item-text" title={steeringItem.prompt}>
            {steeringItem.prompt}
          </span>
        </div>
      )}
      {items.length > 0 && (
        <>
          <div className="live-queue-head">
            <strong>
              {tr(`消息队列 (${items.length})`, `Message queue (${items.length})`)}
            </strong>
            <span>
              {tr(
                "按序发送，点击右侧 → 立即引导",
                "Runs next, tap → to steer now",
              )}
            </span>
          </div>
          <ul className="live-queue-list">
            {items.map((item, index) => (
              <li
                key={item.id}
                className={`live-queue-item${item.pending ? " is-pending" : ""}${item.steering ? " is-steering" : ""}`}
              >
                <span className="live-queue-index" aria-hidden="true">
                  {item.pending ? (
                    <LoaderCircle size={11} className="is-spinning" />
                  ) : (
                    index + 1
                  )}
                </span>
                <span className="live-queue-item-text" title={item.prompt}>
                  {item.prompt}
                </span>
                <span className="live-queue-actions">
                  {onCancel && !item.steering && (
                    <button
                      type="button"
                      className="live-queue-cancel-btn"
                      aria-label={tr("取消该排队消息", "Remove queued message")}
                      title={tr("取消排队", "Remove from queue")}
                      disabled={disabled || item.pending}
                      onClick={() => onCancel(item.id)}
                    >
                      <X size={13} />
                    </button>
                  )}
                  <button
                    type="button"
                    className="live-queue-steer-btn"
                    aria-label={tr("立即引导发送", "Steer now")}
                    title={tr("立即引导发送 (Steer)", "Steer now")}
                    disabled={disabled || item.pending || item.steering}
                    onClick={() => onSteer(item.id)}
                  >
                    {item.steering ? (
                      <LoaderCircle size={13} className="is-spinning" />
                    ) : (
                      <ArrowRight size={14} />
                    )}
                  </button>
                </span>
              </li>
            ))}
          </ul>
        </>
      )}
    </div>
  );
}

export function DeliveryModeToggle({
  mode,
  onChange,
  disabled = false,
}: {
  mode: DeliveryMode;
  onChange: (mode: DeliveryMode) => void;
  disabled?: boolean;
}) {
  const { tr } = useLocale();
  return (
    <div
      className="compose-delivery-toggle"
      role="group"
      aria-label={tr("实时发送模式", "Live send mode")}
    >
      <button
        type="button"
        className={mode === "steer" ? "is-active is-steer" : undefined}
        aria-pressed={mode === "steer"}
        disabled={disabled}
        title={
          mode === "steer"
            ? tr(
                "直接实时引导（当前默认，Enter 发送 / Alt+M 切换）",
                "Steer active turn directly (Enter / Alt+M to toggle)",
              )
            : tr(
                "立即中断/引导当前轮（Ctrl+Enter / Alt+M）",
                "Steer active turn immediately (Ctrl+Enter / Alt+M)",
              )
        }
        onClick={() => onChange("steer")}
      >
        {tr("引导", "Steer")}
      </button>
      <button
        type="button"
        className={mode === "queue" ? "is-active" : undefined}
        aria-pressed={mode === "queue"}
        disabled={disabled}
        title={
          mode === "queue"
            ? tr(
                "当前轮完成后按序发送（Enter）",
                "Queue after current turn finishes (Enter)",
              )
            : tr(
                "切换为排队模式：等待当前轮完成后按序发送（Alt+M）",
                "Switch to queue mode: send after current turn finishes (Alt+M)",
              )
        }
        onClick={() => onChange("queue")}
      >
        {tr("排队", "Queue")}
      </button>
    </div>
  );
}
