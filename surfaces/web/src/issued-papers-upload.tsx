import { useEffect, useRef, useState } from 'react';
import { api, apiFetch, ApiError, formatLearnerError, sanitizeLearnerText } from './api';
import { readPaperPage } from './issued-paper-marker';
import { Button, ConnectedGroup } from './ui';
import { EraseOriginal, ErasureProgress, readErasure } from './erasure';
import {
  bindUpload,
  forgetUpload,
  returnPurposes,
  submitUpload,
  type ReturnPurpose,
  type ReturnReceipt,
  type UploadIntent,
} from './issued-papers-upload-request';

function OriginalReceipt({ receipt, onReset }: { receipt: ReturnReceipt; onReset: () => void }) {
  const id = receipt.source.id;
  const [erasure, setErasure] = useState(() => readErasure(id));
  const [start, setStart] = useState(false);
  useEffect(() => {
    const restore = () => setErasure(readErasure(id));
    window.addEventListener('storage', restore);
    return () => window.removeEventListener('storage', restore);
  }, [id]);
  if (erasure) return <ErasureProgress id={id} initial={erasure} start={start} onReset={onReset} />;
  return (
    <>
      <p role="status">已回收第 {receipt.page} 页，尚未判分，独立性未知。</p>
      <p>
        {sanitizeLearnerText(receipt.title) || '答卷'} · 原件第 {receipt.source.rev} 版
      </p>
      <div className="study-actions">
        <Button size="sm" variant="tonal" onClick={() => {
          const link = document.createElement('a');
          link.href = `/api/materials/${encodeURIComponent(id)}/original`;
          link.download = '';
          link.click();
        }}>下载原件</Button>
        <EraseOriginal
          id={id}
          revision={receipt.source.rev}
          onConfirmed={() => {
            setStart(true);
            setErasure(readErasure(id));
          }}
        />
      </div>
    </>
  );
}

export type ReturnSource = {
  title: string; source: { id: string; rev: number }; originals: { index: number; name: string }[];
};
type Original = { source: ReturnSource['source']; original: number; name: string };
type Selection = { input: File | Original; page: number | 'unknown' };

export function PaperReturnUpload({ issuanceId, pageCount, originals, retryId, busy, setBusy, reload }: {
  issuanceId: string;
  pageCount: number;
  originals: ReturnSource[];
  retryId: string;
  busy: boolean;
  setBusy: (busy: boolean) => void;
  reload: () => void;
}) {
  const [selection, setSelection] = useState<Selection>();
  const [purpose, setPurpose] = useState<ReturnPurpose>('storage');
  const [receipt, setReceipt] = useState<ReturnReceipt>();
  const [collected, setCollected] = useState<number>();
  const [intent, setIntent] = useState<UploadIntent>();
  const [rejected, setRejected] = useState(false);
  const [error, setError] = useState('');
  const sending = useRef(false);
  const camera = useRef<HTMLInputElement>(null);
  const picker = useRef<HTMLInputElement>(null);
  const locked = busy || rejected;

  function reset() {
    setSelection(undefined);
    setPurpose('storage');
    setIntent(undefined);
    setRejected(false);
    setError('');
  }

  async function choose(input?: File | Original) {
    if (!input || locked) return;
    reset();
    setReceipt(undefined);
    setCollected(undefined);
    if (input instanceof File && (!input.size || input.size > 25 * 1024 * 1024)) {
      setError('请选择一份非空且不超过 25 MB 的照片或 PDF。');
      return;
    }
    setBusy(true);
    try {
      let photo: Blob | undefined;
      if (input instanceof File) photo = input;
      else if (originals.find(item => item.source.id === input.source.id)?.originals.length === 1) {
        // 原件下载接口只支持单图来源，多图来源保留选中索引，交由本人确认页码。
        const response = await apiFetch('/api/materials/' + encodeURIComponent(input.source.id) + '/original');
        if (!response.ok) throw new ApiError(response.status);
        photo = await response.blob();
      }
      const page = photo ? await readPaperPage(photo, issuanceId, pageCount).catch(() => 'unknown' as const) : 'unknown';
      if (page === 'mismatch') setError('照片与这份纸卷不符。请核对发行记录，或用下方「交回手写 PDF」按标记回收。');
      else {
        if (page === 'unknown' && pageCount === 1 && photo?.type.startsWith('image/'))
          setError('未能核对图片上的页码。可缩小照片或重拍，或自行核对后交回。');
        setSelection({ input, page: pageCount === 1 ? 1 : page });
      }
    } catch (failure) {
      setError(formatLearnerError(failure, '暂时无法读取这份原图。'));
    } finally {
      setBusy(false);
    }
  }

  function pick(input: HTMLInputElement) {
    void choose(input.files?.[0]);
    input.value = '';
  }

  async function send(page: number) {
    if (sending.current || !selection || locked) return;
    sending.current = true;
    setBusy(true);
    setError('');
    const { input } = selection;
    const target = { issuanceId, page, ...(retryId ? { retryId } : {}) };
    setSelection({ input, page });
    try {
      if (input instanceof File) {
        const upload = { ...target, purpose, file: input };
        const binding = intent ?? await bindUpload(upload);
        setIntent(binding);
        setReceipt(await submitUpload(upload, binding));
      } else {
        await api('/capture/papers/collect', {
          method: 'POST', body: { ...target, source: input.source, original: input.original },
        });
        setCollected(page);
      }
      reset();
      reload();
    } catch (failure) {
      if (input instanceof File && failure instanceof ApiError && [409, 410].includes(failure.status)) {
        setRejected(true);
        setError(failure.status === 410 ? '这份原件已永久删除，原请求无法恢复它。'
          : failure.code === 'deletion_watermark_stale' ? '设备上的删除状态已过期。请放弃旧请求，再重新选择文件和用途。'
          : '回收请求发生冲突，请核对试卷、页码和作答。' + failure.message);
      } else {
        setError(formatLearnerError(failure, '未能确认回收结果，请用原请求重试。'));
      }
    } finally {
      sending.current = false;
      setBusy(false);
    }
  }

  return (
    <section className="issued-upload" aria-label="拍照或上传答卷" aria-busy={busy}>
      <div className="study-actions">
        <input hidden ref={camera} type="file" accept="image/*" capture="environment"
          aria-label="拍摄答卷照片" onChange={e => pick(e.currentTarget)} />
        <input hidden ref={picker} type="file" accept="image/*,application/pdf,.pdf"
          aria-label="上传答卷文件" onChange={e => pick(e.currentTarget)} />
        <Button size="sm" disabled={locked} onClick={() => camera.current?.click()}>拍照</Button>
        <Button size="sm" variant="outlined" disabled={locked} onClick={() => picker.current?.click()}>选择照片或 PDF</Button>
      </div>
      {originals.length > 0 && (
        <details>
          <summary>使用已交入的原图</summary>
          <div className="study-actions">
            {originals.flatMap(({ source, title, originals: images }, i) => images.map(({ name, index }) => (
              <Button key={source.id + ':' + index} size="sm" variant="outlined" disabled={locked}
                onClick={() => void choose({ source, original: index, name })}>
                {sanitizeLearnerText(title) || '答卷'} · {sanitizeLearnerText(name)} · 第 {i + 1} 份 · 图 {index + 1}
              </Button>
            )))}
          </div>
        </details>
      )}
      {selection && (
        <>
          <span>{sanitizeLearnerText(selection.input.name) || '答卷'}</span>
          {selection.input instanceof File && (
            <ConnectedGroup size="sm" ariaLabel="原件用途" value={purpose}
              options={Object.entries(returnPurposes).map(([value, label]) => ({ value, label, disabled: locked || !!intent }))}
              onChange={next => setPurpose(next as ReturnPurpose)} />
          )}
          {selection.page === 'unknown' ? (
            <>
              <span>未识别出页码。可缩小照片或重拍，也可手选页码交回。</span>
              <ConnectedGroup size="sm" role="group" ariaLabel="选择页码并交回" value="" onChange={next => void send(Number(next))}
                options={Array.from({ length: pageCount }, (_, i) => ({
                  value: String(i + 1), label: `第 ${i + 1} 页`, disabled: locked,
                }))} />
            </>
          ) : !rejected && (
            <Button size="sm" disabled={busy} onClick={() => void send(Number(selection.page))}>
              {intent ? '用原请求重试' : `交回第 ${selection.page} 页`}
            </Button>
          )}
        </>
      )}
      {error && <p role="alert">{error}</p>}
      {rejected && (
        <Button variant="tonal" size="sm" onClick={() => {
          if (intent) forgetUpload(intent);
          reset();
        }}>放弃旧请求并重新选择</Button>
      )}
      {collected && <p role="status">已回收第 {collected} 页，独立性未知。</p>}
      {receipt && <OriginalReceipt receipt={receipt} onReset={() => { setReceipt(undefined); reload(); }} />}
    </section>
  );
}
