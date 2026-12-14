import type { Session } from './api';

export function RecoveryGuide({ session, onResend, resendDisabled, onOpenLink }: {
  session: Session; onResend: () => void; resendDisabled: boolean; onOpenLink?: ((href: string) => void) | undefined;
}) {
  const unknown = session.status === 'unknown';
  const kind = unknown && session.failureKind !== 'transport' ? 'unconfirmed' : session.failureKind;
  const target = kind === 'workspace' ? '/me?section=privacy' : kind === 'model' ? '/me?section=models' : undefined;
  const text = kind === 'length' ? '回复达到长度上限。可以缩小问题范围，或指出希望同伴从哪里继续。'
    : kind === 'workspace' ? '这个模型的工作区访问已关闭。请核对权限后开始新对话。'
    : kind === 'model' ? '当前模型未能完成回复。可以检查模型配置或切换模型。'
    : kind === 'evidence' ? '本轮依据已变化，请重新核对后开始新对话。'
    : kind === 'transport' ? '这次模型调用未能完成。'
    : unknown ? '' : '这一轮没有顺利完成。';
  return (
    <div className="notice problem recovery-guide" role="alert">
      <p>{text}{unknown && '本轮结果尚未确认，不会自动重新发送。'}{session.pendingAnswer && '你的输入已保留。'}</p>
      <div className="recovery-actions">
        {session.pendingAnswer && kind !== 'workspace' && kind !== 'evidence' && kind !== 'length' && (
          <button type="button" className="tonal-button" onClick={onResend} disabled={resendDisabled}>重新发送</button>
        )}
        {target && <a className="text-button" href={target} onClick={event => {
          if (onOpenLink) { event.preventDefault(); onOpenLink(target); }
        }}>{kind === 'workspace' ? '检查工作区权限' : '切换或检查模型'}</a>}
      </div>
    </div>
  );
}
