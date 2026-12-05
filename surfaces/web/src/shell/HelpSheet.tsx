import { useState } from "react";
import { Button, DialogHost, useLiveResource } from "../ui";

type SupportCard = {
  title: string; safetyQuestion: string; trustedContact: string; localEmergencyGuidance: string;
  regionQuestion: string; noAutomaticThirdPartyContact: boolean; noPermanentProfile: boolean;
};
type CarePauseState = { active: boolean; scope: string; expiresAt: string | null };
type SupportResponse = { card?: Partial<SupportCard>; pause?: Partial<CarePauseState>; carePause?: Partial<CarePauseState> };

const LOCAL_CARD: SupportCard = {
  title: "需要帮助",
  safetyQuestion: "你现在眼前安全吗？如果马上有危险，请先离开危险环境并联系当地紧急服务。",
  trustedContact: "可以的话，联系一位你信任的人，让对方现在陪在你身边。",
  localEmergencyGuidance: "如果眼前有危险或已经受伤，请联系你所在地区的急救或危机支持资源；这里不猜测也不编造热线号码。",
  regionQuestion: "需要寻找当地支持时，可以向信任的人或当地机构说明你所在的地区。",
  noAutomaticThirdPartyContact: true,
  noPermanentProfile: true,
};

const pickText = (v: unknown, fb: string) => (typeof v === "string" && v.trim() ? v.trim() : fb);
const mergeCard = (raw?: Partial<SupportCard>): SupportCard => !raw || typeof raw !== "object" ? LOCAL_CARD : {
  title: pickText(raw.title, LOCAL_CARD.title),
  safetyQuestion: pickText(raw.safetyQuestion, LOCAL_CARD.safetyQuestion),
  trustedContact: pickText(raw.trustedContact, LOCAL_CARD.trustedContact),
  localEmergencyGuidance: pickText(raw.localEmergencyGuidance, LOCAL_CARD.localEmergencyGuidance),
  regionQuestion: pickText(raw.regionQuestion, LOCAL_CARD.regionQuestion),
  noAutomaticThirdPartyContact: raw.noAutomaticThirdPartyContact !== false,
  noPermanentProfile: raw.noPermanentProfile !== false,
};
const parsePause = (raw?: Partial<CarePauseState>): CarePauseState | null => !raw || typeof raw !== "object" || typeof raw.active !== "boolean" ? null : {
  active: raw.active,
  scope: typeof raw.scope === "string" && raw.scope ? raw.scope : "nudges_and_paid_background",
  expiresAt: typeof raw.expiresAt === "string" && raw.expiresAt ? raw.expiresAt : null,
};
const formatExpiry = (v: string | null) => {
  const t = v ? Date.parse(v) : Number.NaN;
  return Number.isNaN(t) ? null : new Date(t).toLocaleString("zh-CN", { month: "numeric", day: "numeric", hour: "2-digit", minute: "2-digit" });
};

async function fetchSupport(signal: AbortSignal): Promise<{ card: SupportCard; pause: CarePauseState | null }> {
  const response = await fetch("/api/care/support", { cache: "no-store", signal });
  if (!response.ok) throw new Error("fallback");
  const payload = await response.json() as SupportResponse;
  return { card: mergeCard(payload.card), pause: parsePause(payload.pause ?? payload.carePause) };
}

export function HelpSheet({ onClose }: { onClose: () => void }) {
  const online = typeof navigator === "undefined" || navigator.onLine !== false;
  const support = useLiveResource({ fetcher: fetchSupport, enabled: online });
  const [pauseOverride, setPauseOverride] = useState<CarePauseState | null>(null);
  const [resuming, setResuming] = useState(false);
  const [resumeNotice, setResumeNotice] = useState("");
  const [resumeError, setResumeError] = useState("");

  const card = support.data?.card ?? LOCAL_CARD;
  const pause = pauseOverride ?? support.data?.pause ?? null;
  const connected = Boolean(support.data && !support.error);
  const fallback = !online || Boolean(support.error);
  const formattedExpiry = formatExpiry(pause?.expiresAt ?? null);

  async function handleResumePause() {
    if (resuming) return;
    setResuming(true);
    setResumeError("");
    setResumeNotice("");
    try {
      let response = await fetch("/api/care/pause/resume", { method: "POST" });
      if (response.status === 404 || response.status === 405) response = await fetch("/api/care/pause", { method: "DELETE" });
      if (!response.ok) throw new Error("暂时无法解除暂停，请联机后重试。");
      const payload = await response.json().catch(() => null) as { pause?: Partial<CarePauseState>; carePause?: Partial<CarePauseState> } | null;
      setPauseOverride(parsePause(payload?.pause ?? payload?.carePause) ?? { active: false, scope: pause?.scope ?? "nudges_and_paid_background", expiresAt: null });
      setResumeNotice("已解除短期关怀暂停，催练与后台教研可按你的设置恢复。");
    } catch (failure) {
      setResumeError(failure instanceof Error ? failure.message : "暂时无法解除暂停，请联机后重试。");
    } finally {
      setResuming(false);
    }
  }

  return (
    <DialogHost
      open
      variant="modal"
      onClose={onClose}
      title={card.title}
      subtitle="把常用操作、快捷键和安全说明放在一处；离线也能查看。"
      className="help-dialog"
      footer={<div className="dialog-actions"><Button variant="filled" onClick={onClose}>我知道了</Button></div>}
    >
      <div className="help-body">
        <section className="help-card help-quick-card" aria-labelledby="help-shortcuts-title">
          <h3 id="help-shortcuts-title">快捷键速查与快速上手</h3>
          <div className="help-columns">
            <div>
              <h4>全局与导航</h4>
              <ul>
                <li><kbd>⌘K</kbd> 打开快速搜索与命令</li>
                <li><kbd>⌘/</kbd> 打开或关闭帮助与快捷键</li>
                <li><kbd>Esc</kbd> 逐层关闭最顶层浮层</li>
                <li><kbd>⌘</kbd> + <kbd>Enter</kbd> 发送消息或提交当前表单</li>
                <li>课后 60 秒口述、拍黑板或传 PDF 快速交入</li>
              </ul>
            </div>
            <div>
              <h4>分拣、预览与主表面</h4>
              <ul>
                <li><kbd>A</kbd> / <kbd>L</kbd> / <kbd>Z</kbd> 单键分拣（纳入 / 稍后 / 归档）</li>
                <li><kbd>⌘</kbd> + 悬停 编辑态预览关联卡片</li>
                <li><kbd>⌘Z</kbd> 撤销刚完成的可回退操作</li>
                <li>今天 / 课堂 / 同伴 / 材料 / 我 五大主表面随时切换</li>
              </ul>
            </div>
          </div>
        </section>

        <section className="help-card" aria-label="基础安全支持">
          <h3>安全与离线支持</h3>
          <p>{card.safetyQuestion}</p>
          <p>{card.trustedContact}</p>
          <p>{card.localEmergencyGuidance}</p>
          <p>{card.regionQuestion}</p>
        </section>

        {connected && pause?.active && (
          <section className="help-pause-card" data-active="true" aria-label="短期关怀暂停状态">
            <div className="help-pause-copy">
              <strong>已短期暂停催练与付费后台教研</strong>
              <p>{formattedExpiry ? `预计 ${formattedExpiry} 到期后自动恢复；你也可以随时主动解除这项暂停。` : "这项暂停仅用于减少打扰，你随时可以主动解除。"}</p>
            </div>
            <Button variant="tonal" onClick={() => void handleResumePause()} disabled={resuming}>{resuming ? "正在解除…" : "解除暂停"}</Button>
          </section>
        )}

        {connected && pause && !pause.active && (
          <div className="help-pause-card" data-active="false" role="status"><p>{resumeNotice || "当前未开启短期关怀暂停。"}</p></div>
        )}

        {resumeError && <p className="error-text" role="alert">{resumeError}</p>}

        <p className="help-assurance">
          {card.noAutomaticThirdPartyContact ? "不会自动联系家长、老师、警方或其他第三方。" : ""}
          {card.noPermanentProfile ? "不会创建永久“高危学习者”档案，也不会调用模型处理这段求助。" : ""}
          {fallback ? "当前展示本地离线支持说明，无需联网即可随时打开。" : ""}
        </p>
      </div>
    </DialogHost>
  );
}
