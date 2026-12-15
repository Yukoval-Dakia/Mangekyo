import { useLayoutEffect, useRef, useState } from 'react';
import { apiFetch, ApiError, formatLearnerError, sanitizeLearnerText } from '../api';
import { synchronizeDeletion, verifyGenerationReceipt, watermarkHeader } from '../deletion-watermark';
import { Button } from '../ui';
import { INK_LAYER_OPTIONS, PaperImage, resolveInkLayerStack, type InkLayerMode, type PaperInkSlot } from './paper-overlay';

async function checkPdfResponse(response: Response) {
  if (response.ok) return;
  const detail = await response.json().catch(() => null) as { error?: string } | null;
  throw new ApiError(response.status, detail?.error);
}

type PdfSource = { readonly paperId: string } | { readonly issuanceId: string } | { readonly classroomId: string };

export function PdfExportButton({ onExported, accessSignal, onDenied, ...source }: PdfSource & {
  onExported?: () => void;
  accessSignal?: AbortSignal;
  onDenied?: () => void;
}) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const pending = useRef<AbortController | null>(null);
  useLayoutEffect(() => () => { pending.current?.abort(); }, [accessSignal]);

  async function download() {
    if (pending.current || accessSignal?.aborted) return;
    const controller = new AbortController();
    pending.current = controller;
    const signal = AbortSignal.any([controller.signal, AbortSignal.timeout(30_000), ...(accessSignal ? [accessSignal] : [])]);
    setBusy(true);
    setError('');
    try {
      const response = await apiFetch('/api/papers/export-pdf', {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(source), signal,
      });
      if (!signal.aborted && (response.status === 403 || response.status === 404)) onDenied?.();
      await checkPdfResponse(response);
      const blob = await response.blob();
      signal.throwIfAborted();
      const url = URL.createObjectURL(blob);
      Object.assign(document.createElement('a'), { download: 'Mangekyo-paper.pdf', href: url }).click();
      window.setTimeout(() => URL.revokeObjectURL(url), 30_000);
      onExported?.();
    } catch (failure) {
      setError(formatLearnerError(failure, '未能导出 PDF，请重试。'));
    } finally {
      pending.current = null;
      setBusy(false);
    }
  }

  return (
    <>
      <Button variant="tonal" size="sm" loading={busy} onClick={() => void download()}>
        {'issuanceId' in source ? '导出锚定 PDF' : '导出手写 PDF'}
      </Button>
      {error && <p role="alert">{error}</p>}
    </>
  );
}

type PdfReceipt = {
  readonly issuanceId: string;
  readonly pages: readonly {
    readonly page: number;
    readonly correctionPass?: boolean;
    readonly slots: readonly PaperInkSlot[];
  }[];
};

const previewModes = INK_LAYER_OPTIONS.filter(opt => opt.mode !== 'hotspots');

export function PdfExportReturnControls({ onReturned }: { readonly onReturned: (issuanceId: string) => void }) {
  const picker = useRef<HTMLInputElement>(null);
  const tracePicker = useRef<HTMLInputElement>(null);
  const pending = useRef(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [file, setFile] = useState<File>();
  const [traceFile, setTraceFile] = useState<{ readonly name: string; readonly json: string }>();
  const [correctionPass, setCorrectionPass] = useState(false);
  const [receipt, setReceipt] = useState<PdfReceipt>();
  const [previewLayer, setPreviewLayer] = useState<InkLayerMode>('overlay');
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

  async function chooseTrace(value: File | undefined) {
    if (!value || pending.current) return;
    setError('');
    if (!value.size || value.size > 3 * 1024 * 1024) {
      setTraceFile(undefined);
      setError('笔迹文件不能超过 3 MiB。');
      return;
    }
    try {
      const text = await value.text();
      const parsed = JSON.parse(text) as { version?: unknown; pages?: unknown };
      if (parsed?.version !== 1 || !Array.isArray(parsed.pages)) throw new Error('invalid');
      setTraceFile({ name: value.name, json: text });
    } catch {
      setTraceFile(undefined);
      setError('读不到笔迹，请重新导出笔迹文件后再试。');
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
      if (traceFile) body.append('strokeTrace', traceFile.json);
      if (correctionPass) body.append('pass', 'correction');
      const response = await apiFetch('/api/papers/return-pdf', {
        method: 'POST', body, headers: { [watermarkHeader]: watermark }, signal: AbortSignal.timeout(60_000),
      });
      await checkPdfResponse(response);
      verifyGenerationReceipt(response, watermark);
      const result: PdfReceipt = await response.json();
      setReceipt(result);
      setPreviewLayer(result.pages.some(p => p.correctionPass) ? 'red' : 'overlay');
      setBound(undefined);
      setFile(undefined);
      setTraceFile(undefined);
      onReturned(result.issuanceId);
    } catch (failure) {
      setError(formatLearnerError(failure, '还不能确认是否交回成功，请重试。'));
    } finally {
      setBusy(false);
      pending.current = false;
    }
  }

  const firstSlot = receipt?.pages[0]?.slots[0];
  const previewLayers = firstSlot ? resolveInkLayerStack(firstSlot, previewLayer, 1) : [];

  return (
    <section className="issued-panel" aria-labelledby="pdf-return-heading"
      onDragOver={e => e.preventDefault()} onDrop={e => { e.preventDefault(); choose(e.dataTransfer.files[0]); }}>
      <div className="issued-panel-heading">
        <h2 id="pdf-return-heading">交回手写 PDF</h2>
        <p>把批注过的 PDF 或完整卷面照片拖到这里。不同日期的红笔订正会分开显示，也可以附上笔迹文件。</p>
      </div>
      <div className="study-actions">
        <input hidden ref={picker} type="file" accept="application/pdf,.pdf,image/png,image/jpeg,image/heic,image/heif,image/webp"
          aria-label="回传卷面" onChange={e => { choose(e.currentTarget.files?.[0]); e.currentTarget.value = ''; }} />
        <input hidden ref={tracePicker} type="file" accept="application/json,.json"
          aria-label="笔迹文件" onChange={e => { void chooseTrace(e.currentTarget.files?.[0]); e.currentTarget.value = ''; }} />
        <Button variant="tonal" size="sm" disabled={busy} onClick={() => picker.current?.click()}>选择卷面</Button>
        <Button variant="text" size="sm" disabled={busy} onClick={() => tracePicker.current?.click()}>
          {traceFile ? '更换笔迹文件' : '附上笔迹文件（可选）'}
        </Button>
        {file && <Button size="sm" loading={busy} onClick={() => void submit()}>交回试卷</Button>}
      </div>
      {file && (
        <label style={{ display: 'inline-flex', alignItems: 'center', gap: 6, fontSize: 'var(--type-body-sm, 0.875rem)' }}>
          <input type="checkbox" checked={correctionPass} disabled={busy} onChange={e => setCorrectionPass(e.currentTarget.checked)} />
          本次为跨日红笔订正回传（保留首做黑笔层）
        </label>
      )}
      {file && <p>{sanitizeLearnerText(file.name)}{traceFile ? ` · 轨迹：${sanitizeLearnerText(traceFile.name)}` : ''}</p>}
      {traceFile && (
        <button type="button" className="text-button" disabled={busy} onClick={() => setTraceFile(undefined)}>移除笔迹轨迹</button>
      )}
      {error && <p role="alert">{error}</p>}
      {receipt && (
        <div style={{ display: 'grid', gap: 10 }}>
          <p role="status">
            已回收 {receipt.pages.length} 页{receipt.pages.some(p => p.correctionPass) ? '（红笔订正层已分离保存）' : ''}。{' '}
            <Button size="sm" variant="text" onClick={() => {
              onReturned(receipt.issuanceId);
              requestAnimationFrame(() => document.getElementById('paper-review')?.scrollIntoView({ behavior: 'smooth' }));
            }}>进入四层墨水复盘</Button>
          </p>
          {firstSlot && previewLayers.length > 0 && (
            <div style={{ display: 'grid', gap: 8 }}>
              <div role="group" aria-label="交回后的笔迹预览" style={{ display: 'flex', flexWrap: 'wrap', gap: 6 }}>
                {previewModes.map(opt => (
                  <button key={opt.mode} type="button" className="tonal-button" aria-pressed={previewLayer === opt.mode}
                    onClick={() => setPreviewLayer(opt.mode)}>
                    {opt.label}
                  </button>
                ))}
              </div>
              <div style={{
                position: 'relative', borderRadius: 'var(--shape-md, 12px)', overflow: 'hidden',
                border: '1px solid var(--outline-variant)', background: 'var(--surface-container-lowest, #fff)',
              }}>
                {previewLayers.map((layer, idx) => (
                  <PaperImage key={layer.key} src={layer.src} alt={layer.alt} loading="lazy" style={{
                    display: 'block', width: '100%', height: 'auto',
                    ...(idx > 0 ? { position: 'absolute', inset: 0, height: '100%', objectFit: 'contain' } : {}),
                    opacity: layer.opacity, ...(layer.blendMode ? { mixBlendMode: layer.blendMode } : {}),
                  }} />
                ))}
              </div>
            </div>
          )}
        </div>
      )}
    </section>
  );
}
