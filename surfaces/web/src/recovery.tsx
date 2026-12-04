import type { ReactNode } from "react";
import { formatLearnerError } from "./api";

export const PRIVACY_HREF = "/me?section=privacy";
export const MODELS_HREF = "/me?section=models";

export function readableDetail(raw: string | undefined, max = 160) {
  const text = raw?.trim();
  if (!text) return "";
  return text.length > max ? `${text.slice(0, max)}…` : text;
}

function isModelOrNetworkDetail(detail: string | undefined): boolean {
  if (!detail) return false;
  return /model|provider|rate_limit|timeout|upstream|connect|fetch|502|503|504|模型|网络|繁忙|超时/i.test(detail);
}

export function RecoveryGuide({
  status,
  detail,
  onResend,
  resendLabel = "重新发送",
  resendDisabled,
  onOpenPrivacy,
  children,
}: {
  status: "unknown" | "failed" | "blocked";
  detail?: string | undefined;
  onResend?: (() => void) | undefined;
  resendLabel?: string;
  resendDisabled?: boolean | undefined;
  onOpenPrivacy?: (() => void) | undefined;
  children?: ReactNode;
}) {
  const rawSummary = readableDetail(detail);
  const friendlyDetail = detail ? formatLearnerError(detail, "") : "";
  const modelIssue = status !== "blocked" && isModelOrNetworkDetail(detail);
  const text = status === "unknown"
    ? "模型或工具执行尚未完成确认，已安全暂停自动继续：不会重复扣费，也不会误改你的内容。你可以重新发送上一条输入，或检查设置后再继续。"
    : status === "blocked"
      ? "这项任务已安全暂停：不会重复扣费，也不会继续改动你的内容。前往核对并重新放行后才会继续。"
      : modelIssue
        ? "模型或网络刚才没有顺利完成这一回合，已安全停下，草稿与历史记录完好无损。你可以直接重试，或去切换模型。"
        : "这一回合没有完成，已安全停下：不会重复扣费，也不会误改你的内容。你可以重新发送上一条输入，或先检查工作区权限。";
  return (
    <div className="notice problem recovery-guide" role="alert">
      <p>
        {text}
        {friendlyDetail && <span className="recovery-detail">原因：{friendlyDetail}</span>}
      </p>
      {rawSummary && rawSummary !== friendlyDetail && (
        <details className="m3-error-boundary-details">
          <summary>技术详情</summary>
          <p>{rawSummary}</p>
        </details>
      )}
      {children}
      <div className="recovery-actions">
        {onResend && (
          <button type="button" className="tonal-button" onClick={onResend} disabled={resendDisabled}>
            {resendLabel}
          </button>
        )}
        <a
          className="text-button"
          href={modelIssue ? MODELS_HREF : PRIVACY_HREF}
          onClick={event => {
            if (!onOpenPrivacy) return;
            event.preventDefault();
            onOpenPrivacy();
          }}
        >
          {modelIssue ? "去切换或检查模型" : "前往检查工作区权限"}
        </a>
      </div>
    </div>
  );
}
