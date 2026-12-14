import { useEffect, useState } from 'react';
import { api } from './api';
import type { IntakeMetadata } from './intake';
import { ModalDialog } from './ui';

type VisionOptions = { visionOcr: boolean; visionRecipient?: string; visionConsent: string };
export type UnsealChoice = { backgroundResearch: boolean; visionConsent?: string };

export function IntakeLearningConsent({ material, busy, onConfirm, onView }: {
  material: IntakeMetadata; busy: boolean; onConfirm: (choice: UnsealChoice) => void; onView: () => void;
}) {
  const [open, setOpen] = useState(false);
  const [research, setResearch] = useState(false);
  const [send, setSend] = useState(false);
  const [vision, setVision] = useState<VisionOptions | null>();
  const scan = material.needsVision;
  const files = material.originals?.map(page => page.name) ?? [material.original.name];
  useEffect(() => {
    if (!open || !scan) return;
    const controller = new AbortController();
    void api<VisionOptions>('/intake/options', { signal: controller.signal }).then(value => {
      if (!controller.signal.aborted) setVision(value.visionConsent && (!value.visionOcr || value.visionRecipient) ? value : null);
    }, () => { if (!controller.signal.aborted) setVision(null); });
    return () => controller.abort();
  }, [open, scan]);
  const close = () => {
    setOpen(false);
    setSend(false);
    setResearch(false);
    setVision(undefined);
  };
  const ready = material.materialRev !== undefined && scan !== undefined && (!scan || (vision && (!vision.visionOcr || send)));
  return (
    <div className="intake-retry-vision">
      <p className="field-help">仍在封存。你可以随时自己回看或下载原件，复盘前再选择用途。</p>
      <button type="button" className="tonal-button" disabled={busy} onClick={() => setOpen(true)}>
        {busy ? '正在更新…' : '查看解封选项'}
      </button>
      <ModalDialog open={open} onClose={close} title="解封后，谁可以使用？">
        <div className="intake-consent">
          <div><strong>{material.title}</strong><p>{files.join('、')}</p></div>
          <p>允许教学后，同伴和课堂可用这份原件、交入文档及其中的原文、识别或更正文字，帮你讲解和复盘。你仍可自己回看。</p>
          {scan && (vision === undefined ? <p role="status">正在核对识别接收方…</p>
            : !vision ? <p role="alert">暂时无法核对接收方，请关闭后重试。</p>
            : vision.visionOcr ? (
              <label><input type="checkbox" checked={send} onChange={e => setSend(e.target.checked)} />
                同意将原件页面、文件名和标题发送给 {vision.visionRecipient} 识别，内容可能离开本机。
              </label>
            ) : <p>没有已授权的识别模型。仅在本机尝试识别，不向模型发送原件。</p>)}
          <div>
            <label><input type="checkbox" checked={research} onChange={e => setResearch(e.target.checked)} />
              另允许后台教研（可选）
            </label>
            <p>勾选后，教研团可在后台用交入文档和其中的文字整理学习线索。原件不增加教研权限。
              {scan ? '本轮识别结束后可在原件详情撤回。' : '可在原件详情撤回。'}</p>
          </div>
          <div className="dialog-actions">
            <button type="button" className="text-button" onClick={close}>取消</button>
            <button type="button" className="tonal-button" onClick={() => { close(); onView(); }}>仅本人查看</button>
            <button type="button" className="primary-button" disabled={!ready || busy} onClick={() => {
              close();
              onConfirm({ backgroundResearch: research, ...(vision && { visionConsent: vision.visionConsent }) });
            }}>{research ? '允许教学和教研并解封' : '仅允许教学并解封'}</button>
          </div>
        </div>
      </ModalDialog>
    </div>
  );
}
