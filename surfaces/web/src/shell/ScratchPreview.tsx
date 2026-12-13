import { useState } from 'react';
import { apiFetch, formatLearnerError, requestId } from '../api';
import { Icon } from '../icons';
import { Chip, IconButton, showUndoToast } from '../ui';
import type { ScratchAskPayload } from './desk-lens-events';
import { SmBtn } from './DeskLensParts';

async function saveScratchAsPaperDraft(scratch: ScratchAskPayload): Promise<void> {
  const { paperId, questionId } = scratch.context;
  if (!paperId) return;
  const blob = scratch.mimeType === 'image/png'
    ? new Blob([Uint8Array.from(atob(scratch.imageDataUrl.split(',')[1] ?? ''), c => c.charCodeAt(0))], { type: 'image/png' })
    : await new Promise<Blob>((resolve, reject) => {
        const img = new Image();
        img.onerror = () => reject(new Error('草稿渲染失败'));
        img.onload = () => {
          const c = Object.assign(document.createElement('canvas'), { width: Math.max(48, img.naturalWidth || scratch.bounds.width),
            height: Math.max(48, img.naturalHeight || scratch.bounds.height) });
          c.getContext('2d')?.drawImage(img, 0, 0, c.width, c.height);
          c.toBlob(png => {
            Object.assign(c, { width: 0, height: 0 });
            if (png) resolve(png);
            else reject(new Error('草稿转换失败'));
          }, 'image/png');
        };
        img.src = scratch.imageDataUrl;
      });
  const form = new FormData();
  for (const [k, v] of [['file', blob, 'scratch-draft.png'], ...(questionId ? [['itemId', questionId]] : []),
    ['scope', 'inherit'], ['requestId', requestId()]] as const) {
    if (v instanceof Blob) form.append(k, v, 'scratch-draft.png');
    else form.append(k, v);
  }
  if (!(await apiFetch(`/api/papers/${encodeURIComponent(paperId)}/attachments`,
    { method: 'POST', body: form })).ok) throw new Error('暂时无法保存本题草稿，请稍后重试。');
}

export const scratchDraftWire = (s: ScratchAskPayload) => ({
  cropMode: s.cropMode, route: s.context.route, title: s.context.title, strokeCount: s.strokeCount,
  bounds: { width: s.bounds.width, height: s.bounds.height },
  ...(s.context.questionId ? { questionId: s.context.questionId } : {}), ...(s.context.paperId ? { paperId: s.context.paperId } : {}),
  ...(s.context.blockId ? { blockId: s.context.blockId } : {}),
});

export function useScratchDraft(scratchAsk: ScratchAskPayload | null | undefined) {
  const [scratchUi, setScratchUi] = useState({ sending: false, saving: false, savedId: '', error: '' });
  async function keepScratchAsDraft() {
    if (!scratchAsk?.context.paperId || scratchUi.saving) return;
    setScratchUi(prev => ({ ...prev, saving: true, error: '' }));
    try {
      await saveScratchAsPaperDraft(scratchAsk);
      setScratchUi(prev => ({ ...prev, saving: false, savedId: scratchAsk.id }));
      showUndoToast({ phase: 'success', message: '已留作本题草稿（沿用本题数据用途）', durationMs: 3000 });
    } catch (error) { setScratchUi(prev => ({ ...prev, saving: false, error: formatLearnerError(error, '暂时无法保存本题草稿，请稍后重试。') })); }
  }

  return { scratchUi, setScratchUi, keepScratchAsDraft };
}

export function ScratchPreview({ scratchAsk, scratchUi, keepScratchAsDraft, onClearScratch }: {
  scratchAsk: ScratchAskPayload;
  scratchUi: ReturnType<typeof useScratchDraft>['scratchUi'];
  keepScratchAsDraft: () => Promise<void>;
  onClearScratch: (() => void) | undefined;
}) {
  const scratchKeepLabel = scratchUi.savedId === scratchAsk.id ? '已留作本题草稿' : scratchUi.saving ? '保存中…' : '留作本题草稿';
  return (
    <div className="pen-scratch-card" data-scratch-preview="true">
      <img src={scratchAsk.imageDataUrl} alt="临时手写草稿快照" className="pen-scratch-thumb" />
      <div className="pen-scratch-meta">
        <span className="pen-scratch-title">{scratchAsk.cropMode === 'lasso' ? '套索局部' : '草稿区域'} · {scratchAsk.context.title}</span>
        <span className="pen-scratch-tags"><Chip tone="neutral">临时草稿 · 不入原件库</Chip>{scratchAsk.context.paperId && (
          <SmBtn type="button" v="tonal" disabled={scratchUi.saving || scratchUi.savedId === scratchAsk.id}
            onClick={() => void keepScratchAsDraft()}>{scratchKeepLabel}</SmBtn>
        )}</span>
      </div>
      {onClearScratch && <div className="pen-scratch-actions"><IconButton label="移除临时草稿"
        size="sm" onClick={onClearScratch}><Icon name="close" /></IconButton></div>}
    </div>
  );
}
