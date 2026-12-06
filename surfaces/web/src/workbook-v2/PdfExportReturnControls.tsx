import { useRef, useState } from 'react';
import { ApiError, formatLearnerError } from '../api';
import { synchronizeDeletion, verifyGenerationReceipt, watermarkHeader } from '../deletion-watermark';
import { Button } from '../ui';

async function checkPdfResponse(response: Response) {
  if (response.ok) return;
  const detail = await response.json().catch(() => null) as { error?: string } | null;
  throw new ApiError(response.status, detail?.error);
}

export function PdfExportButton(source: { readonly paperId: string } | { readonly issuanceId: string } | { readonly classroomId: string }) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const pending = useRef(false);

  async function download() {
    if (pending.current) return;
    pending.current = true;
    setBusy(true);
    setError('');
    try {
      const response = await fetch('/api/papers/export-pdf', {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(source), signal: AbortSignal.timeout(30_000),
      });
      await checkPdfResponse(response);
      const url = URL.createObjectURL(await response.blob());
      Object.assign(document.createElement('a'), { download: 'Mangekyo-paper.pdf', href: url }).click();
      window.setTimeout(() => URL.revokeObjectURL(url), 30_000);
    } catch (failure) {
      setError(formatLearnerError(failure, '未能导出 PDF，请重试。'));
    } finally {
      pending.current = false;
      setBusy(false);
    }
  }

  return (
    <>
      <Button variant="tonal" size="sm" loading={busy} onClick={() => void download()}>导出手写 PDF</Button>
      {error && <p role="alert">{error}</p>}
    </>
  );
}

type PdfReceipt = {
  readonly issuanceId: string;
  readonly reviewUrl: string;
  readonly pages: readonly {
    readonly page: number;
    readonly slots: readonly { readonly slotId: string; readonly itemId: string; readonly number: string; readonly inkMaskRef: string; readonly redInkRef: string; readonly compositeOverlayRef?: string }[];
  }[];
};

export function PdfExportReturnControls({ onReturned }: { readonly onReturned: (issuanceId: string) => void }) {
  const picker = useRef<HTMLInputElement>(null);
  const pending = useRef(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [file, setFile] = useState<File>();
  const [receipt, setReceipt] = useState<PdfReceipt>();
  const [bound, setBound] = useState<string>();

  function choose(value: File | undefined) {
    if (!value || pending.current) return;
    setError('');
    setBound(undefined);
    setReceipt(undefined);
    if (!value.size || value.size > 25 * 1024 * 1024) {
      setFile(undefined);
      setError('请选择不超过 25 MiB 的 PDF 或完整卷面照片。');
    } else {
      setFile(value);
    }
  }

  async function submit() {
    if (!file || pending.current) return;
    pending.current = true;
    setBusy(true);
    setError('');
    try {
      const watermark = bound ?? await synchronizeDeletion();
      setBound(watermark);
      const body = new FormData();
      body.append('file', file);
      const response = await fetch('/api/papers/return-pdf', {
        method: 'POST', body, headers: { [watermarkHeader]: watermark }, signal: AbortSignal.timeout(60_000),
      });
      await checkPdfResponse(response);
      verifyGenerationReceipt(response, watermark);
      const result: PdfReceipt = await response.json();
      setReceipt(result);
      setBound(undefined);
      setFile(undefined);
      onReturned(result.issuanceId);
    } catch (failure) {
      setError(formatLearnerError(failure, '未收到回收回执，请重试。'));
    } finally {
      setBusy(false);
      pending.current = false;
    }
  }

  return (
    <section className="issued-panel" aria-labelledby="pdf-return-heading"
      onDragOver={e => e.preventDefault()} onDrop={e => { e.preventDefault(); choose(e.dataTransfer.files[0]); }}>
      <div className="issued-panel-heading">
        <h2 id="pdf-return-heading">交回手写 PDF</h2>
        <p>把标注 PDF 或完整卷面照片拖到这里。系统会自动识别试卷和页码，并用于纸面复盘。</p>
      </div>
      <div className="study-actions">
        <input hidden ref={picker} type="file" accept="application/pdf,.pdf,image/png,image/jpeg,image/heic,image/heif,image/webp"
          aria-label="回传卷面" onChange={e => { choose(e.currentTarget.files?.[0]); e.currentTarget.value = ''; }} />
        <Button variant="tonal" size="sm" disabled={busy} onClick={() => picker.current?.click()}>选择卷面</Button>
        {file && <Button size="sm" loading={busy} onClick={() => void submit()}>交回试卷</Button>}
      </div>
      {file && <p>{file.name}</p>}
      {error && <p role="alert">{error}</p>}
      {receipt && (
        <>
          <p role="status">已回收 {receipt.pages.length} 页。<a href={receipt.reviewUrl}>打开纸面复盘</a></p>
          <details>
            <summary>查看按题裁图</summary>
            <ul>
              {receipt.pages.flatMap(page => page.slots.map(slot => (
                <li key={`${page.page}:${slot.itemId}:${slot.slotId}`}>
                  第 {page.page} 页 · {slot.number} 题 · <a href={slot.inkMaskRef}>作答</a> · <a href={slot.redInkRef}>红笔</a>
                  {slot.compositeOverlayRef && <> · <a href={slot.compositeOverlayRef}>图上作答</a></>}
                </li>
              )))}
            </ul>
          </details>
        </>
      )}
    </section>
  );
}
