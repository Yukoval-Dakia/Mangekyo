import { useEffect, useRef, useState, type FormEvent } from 'react';
import { submissionId } from '../api';
import { bindDeletionWatermark, observedDeletionWatermark, subscribeDeletionWatermark } from '../deletion-watermark';
import { purposePresets } from '../intake-purpose';
import { enqueue, synchronizeQueue } from '../offline-queue';
import { Banner, Button, ModalDialog } from '../ui';

const maxPages = 6;
const maxFileBytes = 25 * 1024 * 1024;
const maxTotalBytes = 60 * 1024 * 1024;
const photoTypes = /^image\/(?:png|jpeg|webp|heic|heif|avif|tiff)$/i;
const photoExtension = /\.(?:png|jpe?g|webp|heic|heif|avif|tiff?)$/i;
const staleMessage = '删除状态已变化，请重新选择照片。';

type Page = { readonly key: number; readonly file: File };

function PagePreview({ file }: { readonly file: File }) {
  const [url, setUrl] = useState('');
  useEffect(() => {
    let active = true;
    void createImageBitmap(file, { resizeWidth: 104, resizeHeight: 128 }).then(bitmap => {
      try {
        if (!active) return;
        const canvas = document.createElement('canvas');
        canvas.width = bitmap.width;
        canvas.height = bitmap.height;
        const context = canvas.getContext('2d');
        if (!context) return;
        context.drawImage(bitmap, 0, 0);
        setUrl(canvas.toDataURL('image/png'));
      } finally { bitmap.close(); }
    }).catch(() => { /* Unsupported preview formats still retain the file. */ });
    return () => { active = false; };
  }, [file]);
  return <span className="tv2-pages-thumb" aria-hidden="true">{url && <img src={url} alt="" />}</span>;
}

export function OfflinePaperCapture({ onClose, onQueued }: { onClose: () => void; onQueued: () => void }) {
  const input = useRef<HTMLInputElement>(null);
  const request = useRef<string>(undefined);
  const nextKey = useRef(0);
  const saving = useRef(false);
  const [pages, setPages] = useState<readonly Page[]>([]);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');

  function checkWatermark() {
    if (!request.current || bindDeletionWatermark(request.current) === observedDeletionWatermark()) return true;
    request.current = undefined;
    setPages([]);
    setError(staleMessage);
    return false;
  }

  useEffect(() => subscribeDeletionWatermark(checkWatermark), []);

  function addPages(files: readonly File[]) {
    if (saving.current || !files.length || !checkWatermark()) return;
    if (pages.length + files.length > maxPages) return setError(`一份试卷最多合并 ${maxPages} 页照片。`);
    if (files.some(file => !photoTypes.test(file.type) && !photoExtension.test(file.name))) {
      return setError('多页合并仅支持照片。');
    }
    if (files.some(file => file.size === 0 || file.size > maxFileBytes)) return setError('每张照片需大于 0 且不超过 25 MB。');
    const total = pages.reduce((sum, page) => sum + page.file.size, 0) + files.reduce((sum, file) => sum + file.size, 0);
    if (total > maxTotalBytes) return setError('照片总大小不能超过 60 MB。');
    try {
      request.current ??= submissionId();
      setPages([...pages, ...files.map(file => ({ key: ++nextKey.current, file }))]);
      setError('');
    } catch {
      setError('无法确认本机的删除状态，请重试。');
    }
  }

  function movePage(index: number, offset: -1 | 1) {
    const target = index + offset;
    const page = pages[index], neighbor = pages[target];
    if (saving.current || !page || !neighbor) return;
    const ordered = [...pages];
    ordered[index] = neighbor;
    ordered[target] = page;
    setPages(ordered);
  }

  async function save(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const id = request.current;
    if (saving.current || !id || pages.length < 2 || !checkWatermark()) return;
    saving.current = true;
    setBusy(true);
    setError('');
    try {
      await enqueue({ kind: 'paper-capture', id, files: pages.map(page => page.file) });
    } catch {
      setError('试卷未存入本机，照片仍在，请重试。');
      saving.current = false;
      setBusy(false);
      return;
    }
    onQueued();
    if (navigator.onLine) void synchronizeQueue().catch(() => {
      // The outbox still holds the photos. Today can retry synchronization.
    });
  }

  return <ModalDialog open onClose={() => { if (!saving.current) onClose(); }} title="离线拍卷"
    className="quick-capture-dialog" footer={<div className="quick-footer-right">
      <Button variant="text" disabled={busy} onClick={onClose}>取消</Button>
      <Button type="submit" form="offline-paper-capture" variant="filled" loading={busy} disabled={pages.length < 2}>
        仅保存并返回今天
      </Button>
    </div>}>
    <form id="offline-paper-capture" className="quick-capture-form" onSubmit={event => void save(event)}>
      <p className="quick-purpose-privacy">照片会先保存在本机，连网后按列表顺序合并为一份试卷。{purposePresets.save_only.privacy}</p>
      <input ref={input} aria-label="试卷照片" type="file" accept="image/png,image/jpeg,image/webp,image/heic,image/heif,image/avif,image/tiff,.heic,.heif,.tif,.tiff" multiple hidden
        onChange={event => { addPages(Array.from(event.target.files ?? [])); event.target.value = ''; }} />
      <div>
        <Button variant="tonal" disabled={busy || pages.length === maxPages} onClick={() => input.current?.click()}>
          {pages.length ? `继续拍照 / 选图（${pages.length}/${maxPages}）` : '拍照 / 选图（2–6 页）'}
        </Button>
      </div>
      {pages.length > 0 && <ol className="tv2-pages-list" aria-label="试卷页序">
        {pages.map(({ key, file }, index) => <li key={key} className="tv2-pages-item">
          <PagePreview file={file} />
          <span className="tv2-pages-copy"><strong>{index + 1}. {file.name}</strong></span>
          <span className="tv2-pages-tools">
            <button type="button" aria-label={`上移第 ${index + 1} 页`} disabled={busy || index === 0} onClick={() => movePage(index, -1)}>↑</button>
            <button type="button" aria-label={`下移第 ${index + 1} 页`} disabled={busy || index === pages.length - 1} onClick={() => movePage(index, 1)}>↓</button>
            <button type="button" aria-label={`移除第 ${index + 1} 页`} disabled={busy} onClick={() => {
              if (pages.length === 1) request.current = undefined;
              setPages(pages.filter(page => page.key !== key));
            }}>×</button>
          </span>
        </li>)}
      </ol>}
      {error && <Banner tone="danger">{error}</Banner>}
    </form>
  </ModalDialog>;
}
