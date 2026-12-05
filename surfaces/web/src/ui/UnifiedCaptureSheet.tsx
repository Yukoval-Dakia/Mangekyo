import { useEffect, useRef, useState, type ClipboardEvent, type DragEvent, type FormEvent } from 'react';
import { ApiError, formatLearnerError, submissionId } from '../api';
import { Dictation } from '../classroom-voice';
import { bindDeletionWatermark, synchronizeDeletion, verifyGenerationReceipt } from '../deletion-watermark';
import { Icon } from '../icons';
import type { IntakeMetadata } from '../intake';
import { purposeChoices, purposePresets, readStoredPurpose, type IntakePurpose, type TemporaryIntakeReceipt } from '../intake-purpose';
import { enqueue } from '../offline-queue';
import { Button } from './Button';
import { Chip } from './Chip';
import { ConnectedGroup } from './ConnectedGroup';
import { DialogHost } from './DialogHost';
import { Disclosure } from './Disclosure';
import { isImeComposing, usePersistentDraft } from './ime';
import { Banner } from './StateBlock';
import './unified-capture.css';

export interface UnifiedCaptureResult {
  readonly id?: string; readonly href?: string; readonly metadata?: IntakeMetadata;
  readonly temporary?: TemporaryIntakeReceipt; readonly offlineQueued?: boolean; readonly sealedBox?: boolean;
}

type BatchReceipt = {
  readonly state: 'stored-local' | 'synced';
  readonly id?: string; readonly href?: string;
  readonly pageCount: number; readonly note?: string; readonly title: string;
};

export interface UnifiedCaptureSheetProps {
  open?: boolean; embedded?: boolean; initialTitle?: string; initialSealedBox?: boolean;
  defaultPurpose?: IntakePurpose; onPurposeChange?: (purpose: IntakePurpose) => void;
  draftKey?: string; titleDraftKey?: string; showTitleInput?: boolean;
  onClose?: () => void; onSaved?: (result: UnifiedCaptureResult) => void; onNavigate?: (href: string) => void;
}

const ACCEPTED = '.pdf,.png,.jpg,.jpeg,.webp,.heic,.heif,.avif,.tif,.tiff,.txt,.md,.markdown';
const LIMIT_BYTES = 25 * 1024 * 1024;
const MAX_PAGES = 6;
const MAX_MULTI_BYTES = 60 * 1024 * 1024;
const VISION_TYPES = new Set(['image/png', 'image/jpeg', 'image/heic', 'image/heif', 'image/avif', 'image/tiff', 'image/webp']);
const IMAGE_EXT = /\.(?:png|jpe?g|webp|heic|heif|avif|tiff?)$/i;
const LINK_RE = /^https?:\/\/\S+$/i;
const isPhoto = (f: File) => f.type.startsWith('image/') || IMAGE_EXT.test(f.name);
const needsVision = (f: File) => VISION_TYPES.has(f.type) || f.type === 'application/pdf' || /\.pdf$/i.test(f.name) || IMAGE_EXT.test(f.name);

export function UnifiedCaptureSheet({
  open = true, embedded = false, initialTitle = '', initialSealedBox = false, defaultPurpose,
  onPurposeChange, draftKey = 'draft:quick-capture:text', titleDraftKey, showTitleInput = false,
  onClose, onSaved, onNavigate,
}: UnifiedCaptureSheetProps) {
  const [text, setText, clearText] = usePersistentDraft(draftKey);
  const [title, setTitle, clearTitle] = usePersistentDraft(titleDraftKey ?? 'draft:quick-capture:title', initialTitle);
  const [files, setFiles] = useState<File[]>([]);
  const [previews, setPreviews] = useState<string[]>([]);
  const [sealedBox, setSealedBox] = useState(initialSealedBox);
  const [purposeOverride, setPurposeOverride] = useState<IntakePurpose | null>(null);
  const [dragOver, setDragOver] = useState(false);
  const [busy, setBusy] = useState(false);
  const [notice, setNotice] = useState('');
  const [error, setError] = useState('');
  const [temporaryText, setTemporaryText] = useState<string | null>(null);
  const [receipt, setReceipt] = useState<BatchReceipt | null>(null);
  const reqRef = useRef<AbortController | null>(null);
  const batchRef = useRef<{ fingerprint: string; id: string } | null>(null);
  const fileRef = useRef<HTMLInputElement>(null);
  const camRef = useRef<HTMLInputElement>(null);
  const dragDepth = useRef(0);

  const savedPurpose = defaultPurpose ?? readStoredPurpose();
  const effectivePurpose: IntakePurpose = sealedBox ? 'save_only' : (purposeOverride ?? savedPurpose);

  useEffect(() => () => reqRef.current?.abort(), []);
  useEffect(() => {
    const urls = files.map(f => (isPhoto(f) ? URL.createObjectURL(f) : ''));
    setPreviews(urls);
    return () => { for (const u of urls) if (u) URL.revokeObjectURL(u); };
  }, [files]);

  function addFiles(incoming: readonly File[]) {
    setError('');
    setNotice('');
    if (!incoming.length) return;
    const valid = incoming.filter(f => f.size > 0 && f.size <= LIMIT_BYTES);
    if (valid.length < incoming.length) setError('空文件或超过 25 MB 的文件已略过。');
    if (!valid.length) return;
    if (valid.length === 1 && !isPhoto(valid[0]!)) return setFiles([valid[0]!]);
    const photos = valid.filter(isPhoto);
    if (!photos.length) return setError('多份材料合并仅支持照片；PDF 或文本请单份交入。');
    setFiles(prev => {
      const base = prev.every(isPhoto) ? prev : [];
      if (base.length + photos.length > MAX_PAGES) setError(`单次最多合并 ${MAX_PAGES} 页照片，已保留前 ${MAX_PAGES} 张。`);
      return [...base, ...photos].slice(0, MAX_PAGES);
    });
  }

  function onDrag(kind: 'enter' | 'leave' | 'drop', e: DragEvent<HTMLElement>) {
    e.preventDefault();
    if (kind === 'enter') { dragDepth.current += 1; setDragOver(true); }
    else if (kind === 'leave') { dragDepth.current = Math.max(0, dragDepth.current - 1); if (dragDepth.current === 0) setDragOver(false); }
    else { dragDepth.current = 0; setDragOver(false); addFiles(Array.from(e.dataTransfer?.files ?? [])); }
  }

  async function runSubmit(e?: FormEvent) {
    e?.preventDefault();
    const trimmed = text.trim();
    if (busy || (!trimmed && !files.length)) return;
    if (files.length > 1 && files.reduce((s, f) => s + f.size, 0) > MAX_MULTI_BYTES) return setError('多页合并总大小超过 60 MB，请分批交入。');
    setBusy(true);
    setError('');
    setNotice('');
    setTemporaryText(null);
    setReceipt(null);
    const ctrl = new AbortController();
    reqRef.current = ctrl;
    // The learner's verbatim note never mashes into the title: with files attached it rides
    // as an explicit learnerNote field; the title stays neutral (explicit input or filename).
    const note = files.length > 0 && trimmed && !LINK_RE.test(trimmed) ? trimmed.slice(0, 240) : undefined;
    const rawTitle = (showTitleInput ? title.trim() : '')
      || (files.length === 0 && trimmed ? (LINK_RE.test(trimmed) ? trimmed.slice(0, 240) : trimmed.slice(0, 60)) : '')
      || files[0]?.name.replace(/\.[^.]+$/, '') || '课后速记';
    const finalTitle = sealedBox && !rawTitle.startsWith('【考后封存】') ? `【考后封存】${rawTitle}` : rawTitle;
    // Stable batch identity: retrying an unchanged batch reuses the same requestId, so an
    // interrupted upload can never duplicate the material; editing the draft starts a new batch.
    const fingerprint = JSON.stringify([trimmed, finalTitle, files.map(f => [f.name, f.size, f.lastModified])]);
    if (!batchRef.current || batchRef.current.fingerprint !== fingerprint) batchRef.current = { fingerprint, id: submissionId() };
    const id = batchRef.current.id;
    const finish = (result: UnifiedCaptureResult) => {
      batchRef.current = null;
      if (embedded) onSaved?.(result);
    };
    try {
      if (!navigator.onLine) {
        if (effectivePurpose !== 'save_only') throw new Error('当前用途需要联网，请切为「仅保存」或连网后重试。');
        if (files.length > 1) {
          // Blind-Drop 离线拍卷：多页照片按页序合并进本机 outbox，连网后合并为一份试卷。
          if (!files.every(isPhoto)) throw new Error('离线多页合并仅支持照片。');
          await enqueue({ kind: 'paper-capture', id, files, ...(note ? { learnerNote: note } : {}), title: finalTitle });
          clearText();
          if (titleDraftKey) clearTitle();
          setFiles([]);
          setReceipt({ state: 'stored-local', pageCount: files.length, title: finalTitle, ...(note ? { note } : {}) });
          finish({ id, offlineQueued: true, sealedBox });
          return;
        }
        await (files[0] ? enqueue({ kind: 'file', id, title: finalTitle, file: files[0], ...(note ? { learnerNote: note } : {}) }) : enqueue({ kind: 'material', id, title: finalTitle, text: trimmed }));
        clearText();
        if (titleDraftKey) clearTitle();
        setFiles([]);
        setReceipt({ state: 'stored-local', pageCount: files.length || 1, title: finalTitle, ...(note ? { note } : {}) });
        finish({ id, offlineQueued: true, sealedBox });
        return;
      }
      const watermark = bindDeletionWatermark(id);
      await synchronizeDeletion();
      const form = new FormData();
      const useVision = !sealedBox && effectivePurpose === 'learning' && (files.length > 1 || (files[0] ? needsVision(files[0]) : false));
      form.set('extraction', useVision ? 'vision_llm' : 'local');
      form.set('purposePreset', effectivePurpose);
      form.set('requestId', id);
      form.set('deletionWatermark', watermark);
      form.set('title', finalTitle);
      if (note) form.set('learnerNote', note);
      if (files.length > 1) for (const f of files) form.append('files', f);
      else form.set('file', files[0] ?? new File([trimmed], '交入文本.txt', { type: 'text/plain' }));
      const response = await fetch('/api/intake', { method: 'POST', body: form, signal: ctrl.signal });
      verifyGenerationReceipt(response, watermark);
      if (!response.ok) {
        const failure = await response.json().catch(() => null);
        if (response.status === 410 || failure?.code === 'deletion_watermark_stale') throw new ApiError(response.status, '删除状态已变化，请重新确认后再交入。', failure?.code);
        throw new Error(typeof failure?.error === 'string' ? failure.error : '交入尚未确认，草稿已保留，请重试。');
      }
      const value = (await response.json()) as IntakeMetadata | TemporaryIntakeReceipt;
      setPurposeOverride(null);
      setFiles([]);
      clearText();
      if (titleDraftKey) clearTitle();
      if (value.purposePreset === 'ephemeral_24h') {
        if (!value.shredded) throw new Error('临时销毁尚未确认。');
        setTemporaryText(value.text);
        setNotice('临时原件已销毁。');
        finish({ temporary: value, sealedBox });
        if (!embedded) onSaved?.({ temporary: value, sealedBox });
      } else {
        if (!value.id) throw new Error('服务端没有返回材料编号。');
        const href = `/materials/saved/${encodeURIComponent(value.id)}`;
        // 22:30 batch receipt: stay calmly where the learner is; navigation only on explicit tap.
        setReceipt({
          state: 'synced', id: value.id, href, pageCount: files.length || 1,
          title: value.title || finalTitle, ...(note ? { note } : {}),
        });
        finish({ id: value.id, href, metadata: value, sealedBox });
      }
    } catch (failure) {
      setError(formatLearnerError(failure, '交入尚未确认，草稿与附件已保留，请重试。'));
    } finally {
      setBusy(false);
    }
  }

  const formId = embedded ? 'unified-capture-embedded' : 'unified-capture-sheet';
  const canSubmit = !busy && (Boolean(text.trim()) || files.length > 0);
  const body = (
    <form
      id={formId}
      className={`m3-capture-form${dragOver ? ' is-drag-over' : ''}${sealedBox ? ' is-sealed' : ''}`}
      onSubmit={e => void runSubmit(e)}
      onDragEnter={e => onDrag('enter', e)}
      onDragOver={e => e.preventDefault()}
      onDragLeave={e => onDrag('leave', e)}
      onDrop={e => onDrag('drop', e)}
    >
      <div className="m3-capture-slot1" aria-label="课后 60 秒速记入口">
        <div className="m3-capture-slot1-head">
          <Chip tone="sage">课后 60 秒速记</Chip>
          <span className="m3-capture-slot1-copy">先开口说两句或拍黑板，下课趁热留档</span>
        </div>
        <div className="m3-capture-slot1-actions">
          <Dictation append={spoken => setText((text ? `${text}\n` : '') + spoken)} />
          <Button variant="tonal" size="sm" icon={<Icon name="document" />} disabled={busy} onClick={() => camRef.current?.click()}>拍黑板 / 拍卷</Button>
          <Button variant="text" size="sm" disabled={busy} onClick={() => fileRef.current?.click()}>{files.length ? `已选 ${files.length} 份` : '选图 / PDF'}</Button>
          <button type="button" className="m3-chip m3-chip--interactive" aria-pressed={sealedBox} disabled={busy} onClick={() => setSealedBox(v => !v)}>
            {sealedBox ? '考后情绪封存盒 · 已开启' : '考后情绪封存盒'}
          </button>
        </div>
      </div>
      {sealedBox && <Banner tone="sage">已切为情绪安全封存盒：仅私人保存，不评分、不催练、不触发后台教研，等你心情平复再打开。</Banner>}
      {showTitleInput && (
        <input className="m3-capture-title" value={title} disabled={busy} maxLength={240} placeholder="给这份材料起个标题（可留空自动生成）" aria-label="材料标题" onChange={e => setTitle(e.target.value)} />
      )}
      <textarea
        className="m3-capture-input" rows={embedded ? 3 : 4} autoFocus={!embedded} value={text} disabled={busy} maxLength={4000}
        onChange={e => setText(e.target.value)}
        onPaste={(e: ClipboardEvent<HTMLTextAreaElement>) => { const p = Array.from(e.clipboardData?.files ?? []); if (p.length) { e.preventDefault(); addFiles(p); } }}
        onKeyDown={e => { if (!isImeComposing(e) && (e.metaKey || e.ctrlKey) && e.key === 'Enter' && canSubmit) { e.preventDefault(); void runSubmit(); } }}
        placeholder={sealedBox ? '把考卷照片或此刻想封存的感受放进来，无需整理…' : '口述要点、贴链接、⌘V 粘图，或直接拖入多页照片 / PDF…'}
        aria-label="交入内容"
      />
      <input ref={camRef} type="file" hidden accept="image/*" capture="environment" multiple onChange={e => { addFiles(Array.from(e.target.files ?? [])); e.target.value = ''; }} />
      <input ref={fileRef} type="file" hidden accept={ACCEPTED} multiple onChange={e => { addFiles(Array.from(e.target.files ?? [])); e.target.value = ''; }} />
      {files.length > 0 && (
        <div className="m3-capture-files" aria-label="已附文件">
          {files.map((f, idx) => (
            <div key={`${f.name}-${idx}`} className="m3-capture-pill">
              {previews[idx] && <img src={previews[idx]} alt="" width={28} height={28} />}
              <span>{files.length > 1 ? `${idx + 1}. ` : ''}{f.name}</span>
              {files.length > 1 && <button type="button" disabled={busy || idx === 0} aria-label={`上移第 ${idx + 1} 页`} onClick={() => setFiles(cur => { const next = [...cur]; const item = next[idx]; const prev = next[idx - 1]; if (!item || !prev) return cur; next[idx - 1] = item; next[idx] = prev; return next; })}>↑</button>}
              {files.length > 1 && <button type="button" disabled={busy || idx === files.length - 1} aria-label={`下移第 ${idx + 1} 页`} onClick={() => setFiles(cur => { const next = [...cur]; const item = next[idx]; const follower = next[idx + 1]; if (!item || !follower) return cur; next[idx + 1] = item; next[idx] = follower; return next; })}>↓</button>}
              <button type="button" disabled={busy} aria-label="移除文件" onClick={() => setFiles(cur => cur.filter((_, i) => i !== idx))}>×</button>
            </div>
          ))}
        </div>
      )}
      {!sealedBox && (
        <Disclosure variant="card" summary={`本次用途：${purposePresets[effectivePurpose].label}`}>
          <div className="m3-capture-purpose">
            <ConnectedGroup
              size="sm" options={purposeChoices.map(c => ({ value: c, label: purposePresets[c].label }))} value={effectivePurpose} ariaLabel="切换本次用途"
              onChange={next => { if (!busy) { setPurposeOverride(next === savedPurpose ? null : next); onPurposeChange?.(next); setTemporaryText(null); } }}
            />
            <p className="m3-capture-privacy">{purposePresets[effectivePurpose].privacy}</p>
          </div>
        </Disclosure>
      )}
      {temporaryText !== null && (
        <Disclosure defaultOpen variant="card" summary="临时原件已销毁 · 本次识别结果"><p className="m3-capture-temp">{temporaryText || '本机没有识别出文字。'}</p></Disclosure>
      )}
      {receipt && (
        <div className="m3-capture-receipt" role="status" aria-live="polite" data-state={receipt.state}>
          <strong>{receipt.state === 'synced' ? '已同步' : '已存本机'}</strong>
          <span className="m3-capture-receipt-copy">
            {receipt.pageCount > 1 ? `${receipt.pageCount} 页` : '1 份'}「{receipt.title}」
            {receipt.state === 'synced' ? '已收进材料库。' : '在这台设备上，连网后自动同步，可以放心锁屏。'}
          </span>
          {receipt.note && <span className="m3-capture-receipt-note">你的原话已存：{receipt.note}</span>}
          <span className="m3-capture-receipt-actions">
            {receipt.href && onNavigate && (
              <Button variant="text" size="sm" onClick={() => { if (!embedded) onSaved?.({ ...(receipt.id ? { id: receipt.id } : {}), href: receipt.href!, sealedBox }); else onNavigate(receipt.href!); }}>
                打开材料
              </Button>
            )}
            <Button variant="text" size="sm" onClick={() => { setReceipt(null); if (!embedded) onClose?.(); }}>收好了</Button>
          </span>
        </div>
      )}
      {notice && <Banner tone="sage">{notice}</Banner>}
      {error && <Banner tone="danger">{error}</Banner>}
      {embedded && (
        <div className="m3-capture-footer">
          <span className="m3-capture-hint">⌘/Ctrl + Enter 提交 · 支持多页拍卷（≤{MAX_PAGES}页）</span>
          <Button variant="filled" type="submit" loading={busy} disabled={!canSubmit}>{busy ? '正在交入…' : sealedBox ? '安全封存' : '交入'}</Button>
        </div>
      )}
    </form>
  );

  if (embedded) return body;
  return (
    <DialogHost
      open={open} variant="bottom" dismissible={!busy} onClose={() => { if (!busy) onClose?.(); }}
      title={sealedBox ? '考后情绪封存盒' : '快速交入'}
      subtitle={sealedBox ? '先安全收好，不评分也不打扰。' : '课后 60 秒口述/拍黑板、多页拍卷、PDF 或一句话，无需选学科。'}
      className="m3-capture-sheet"
      footer={
        <div className="m3-capture-footer">
          {onNavigate && <Button variant="text" size="sm" disabled={busy} onClick={() => onNavigate('/intake')}>完整交入页</Button>}
          <div className="m3-capture-footer-right">
            <Button variant="text" disabled={busy} onClick={() => !busy && onClose?.()}>取消</Button>
            <Button variant="filled" type="submit" form={formId} loading={busy} disabled={!canSubmit} trailingIcon={<Icon name="plus" />}>{busy ? '正在交入…' : sealedBox ? '安全封存' : '交入'}</Button>
          </div>
        </div>
      }
    >
      {body}
    </DialogHost>
  );
}
