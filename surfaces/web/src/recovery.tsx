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
  status, detail, onResend, resendLabel = '重新发送', resendDisabled, onOpenPrivacy, onOpenLink, children,
}: {
  status: 'unknown' | 'failed' | 'blocked'; detail?: string | undefined; onResend?: (() => void) | undefined;
  resendLabel?: string; resendDisabled?: boolean | undefined; onOpenPrivacy?: (() => void) | undefined;
  onOpenLink?: ((href: string) => void) | undefined; children?: ReactNode;
}) {
  const rawSummary = readableDetail(detail);
  const friendlyDetail = detail ? formatLearnerError(detail, '') : '';
  const modelIssue = status !== 'blocked' && isModelOrNetworkDetail(detail);
  const target = modelIssue ? MODELS_HREF : PRIVACY_HREF;
  const text = status === 'unknown'
    ? '刚才的执行尚未收到确认，请重新发送或检查设置。'
    : status === 'blocked'
      ? '这项任务已暂停，核对权限并放行后再继续。'
      : modelIssue
        ? '模型或网络暂时没能完成回复，你的输入已保留，可以直接重试或切换模型。'
        : '这一轮没有顺利完成，你的输入已保留，可以直接重新发送。';
  return (
    <div className="notice problem recovery-guide" role="alert">
      <p>{text}{friendlyDetail && <span className="recovery-detail">原因：{friendlyDetail}</span>}</p>
      {rawSummary && rawSummary !== friendlyDetail && (
        <details className="m3-error-boundary-details"><summary>技术详情</summary><p>{rawSummary}</p></details>
      )}
      {children}
      <div className="recovery-actions">
        {onResend && (
          <button type="button" className="tonal-button" onClick={onResend} disabled={resendDisabled}>{resendLabel}</button>
        )}
        <a
          className="text-button" href={target}
          onClick={event => {
            if (onOpenLink) { event.preventDefault(); onOpenLink(target); }
            else if (onOpenPrivacy && !modelIssue) { event.preventDefault(); onOpenPrivacy(); }
          }}
        >
          {modelIssue ? '去切换或检查模型' : '前往检查工作区权限'}
        </a>
      </div>
    </div>
  );
}
