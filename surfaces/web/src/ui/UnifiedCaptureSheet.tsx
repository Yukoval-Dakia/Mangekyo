import { useEffect, useRef, useState, type ClipboardEvent, type DragEvent, type FormEvent } from 'react';
import { markdownHeading } from '../../../shared/presentation/intake-title.ts';
import { apiFetch, ApiError, formatLearnerError, submissionId } from '../api';
import { Dictation } from '../classroom-voice';
import { bindDeletionWatermark, subscribeDeletionWatermark, synchronizeDeletion, verifyGenerationReceipt } from '../deletion-watermark';
import { Icon } from '../icons';
import type { IntakeMetadata } from '../intake';
import { isTransientPurpose, purposePresets, readStoredPurpose, rememberPurpose, type IntakePurpose, type TemporaryIntakeReceipt,
} from '../intake-purpose';
import { enqueue } from '../offline-queue';
import { PurposeCapsule } from '../purpose-capsule';
import { SpeechDictationButton } from '../shared/SpeechControls';
import { Button } from './Button';
import { CaptureReceipt } from './CaptureReceipt';
import { Chip } from './Chip';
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
  readonly metadata?: IntakeMetadata;
  readonly state: 'stored-local' | 'synced';
  readonly id?: string; readonly href?: string;
  readonly recognizeOffline?: boolean; readonly pageCount: number | null; readonly note?: string; readonly title: string;
};

export interface UnifiedCaptureSheetProps {
  progress?: IntakeMetadata | undefined;
  open?: boolean; embedded?: boolean; initialTitle?: string; initialSealedBox?: boolean;
  defaultPurpose?: IntakePurpose; onPurposeChange?: (purpose: IntakePurpose) => void;
  draftKey?: string; titleDraftKey?: string; showTitleInput?: boolean;
  onClose?: () => void; onSaved?: (result: UnifiedCaptureResult) => void; onNavigate?: (href: string) => void;
}

export function suggestedCaptureTitle(text: string, file?: File): string {
  if (file) return /\.(?:txt|md|markdown)$/i.test(file.name) ? '' : file.name.replace(/\.[^.]+$/, '');
  if (LINK_RE.test(text)) return text.slice(0, 240).toWellFormed();
  return markdownHeading(text) ?? text.trimStart().split(/[\r\n]/, 1)[0]!.slice(0, 60).toWellFormed();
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

async function postVoice<T>(path: string, input: object, watermark: string, signal: AbortSignal): Promise<T> {
  const current = await synchronizeDeletion();
  if (current !== watermark) throw new Error('删除状态已变化，请重新录制。');
  const response = await apiFetch(path, {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ ...input, deletionWatermark: watermark }), signal,
  });
  verifyGenerationReceipt(response, watermark);
  const value = await response.json();
  if (!response.ok) throw new ApiError(response.status, value.error ?? '口述交入暂未完成，请重试。', value.code);
  return value as T;
}

export async function submitIntake({
  id, purposePreset, extraction, title, note, files, text, signal,
}: {
  id: string; purposePreset: IntakePurpose; extraction: 'vision_llm' | 'local'; title: string;
  note?: string | undefined; files: readonly File[]; text: string; signal: AbortSignal;
}) {
  const watermark = bindDeletionWatermark(id);
  await synchronizeDeletion();
  const form = new FormData();
  form.set('extraction', extraction);
  form.set('purposePreset', purposePreset);
  form.set('requestId', id);
  form.set('deletionWatermark', watermark);
  form.set('title', title);
  if (note) form.set('learnerNote', note);
  if (files.length > 1) for (const f of files) form.append('files', f);
  else form.set('file', files[0] ?? new File([text], '交入文本.txt', { type: 'text/plain' }));
  const response = await apiFetch('/api/intake', { method: 'POST', body: form, signal });
  verifyGenerationReceipt(response, watermark);
  if (!response.ok) {
    const failure = await response.json().catch(() => null);
    if (response.status === 410 || failure?.code === 'deletion_watermark_stale') {
      throw new ApiError(response.status, '删除状态已变化，请重新确认后再交入。', failure?.code);
    }
    throw new Error(typeof failure?.error === 'string' ? failure.error : '交入尚未确认，草稿已保留，请重试。');
  }
  const value = (await response.json()) as IntakeMetadata | TemporaryIntakeReceipt;
  if (
    value.purposePreset !== purposePreset ||
    (value.purposePreset === 'ephemeral_24h' ? !value.shredded : !value.id || (files.length > 1 && value.pageCount !== files.length))
  ) throw new Error('还不能确认这次交入是否成功，草稿已保留。');

  return value;
}

export function UnifiedCaptureSheet({
  open = true, embedded = false, initialTitle = '', initialSealedBox = false, defaultPurpose,
  onPurposeChange, draftKey = 'draft:quick-capture:text', titleDraftKey, showTitleInput = false,
  onClose, onSaved, onNavigate, progress,
}: UnifiedCaptureSheetProps) {
  const [savedText, setSavedText, clearText] = usePersistentDraft(draftKey);
  const [savedTitle, setSavedTitle, clearTitle] = usePersistentDraft(titleDraftKey ?? 'draft:quick-capture:title', initialTitle);
  const [temporaryDraft, setTemporaryDraft] = useState<{ text: string; title: string } | null>(null);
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

  const [devicePurpose, setDevicePurpose] = useState(readStoredPurpose);
  const savedPurpose = defaultPurpose ?? devicePurpose;
  const hasImage = files.length > 1 || (files[0] ? needsVision(files[0]) : false);
  const effectivePurpose: IntakePurpose = sealedBox ? 'save_only' : (purposeOverride ?? savedPurpose);

  const ephemeral = effectivePurpose === 'ephemeral_24h';
  const text = temporaryDraft?.text ?? savedText;
  const title = temporaryDraft?.title ?? savedTitle;
  function setText(next: string) {
    if (ephemeral) setTemporaryDraft({ text: next, title });
    else setSavedText(next);
  }
  function setTitle(next: string) {
    if (ephemeral) setTemporaryDraft({ text, title: next });
    else setSavedTitle(next);
  }
  useEffect(() => {
    if (ephemeral && (savedText || savedTitle)) {
      setTemporaryDraft({ text, title });
      clearText();
      clearTitle();
    } else if (!ephemeral && temporaryDraft) {
      setSavedText(text);
      setSavedTitle(title);
      setTemporaryDraft(null);
    }
  }, [ephemeral, savedText, savedTitle, temporaryDraft, text, title, clearText, clearTitle, setSavedText, setSavedTitle]);

  useEffect(() => () => reqRef.current?.abort(), []);
  useEffect(() => subscribeDeletionWatermark(() => setReceipt(null)), []);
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

  function moveFile(idx: number, delta: -1 | 1) {
    setFiles(cur => {
      const target = idx + delta;
      if (target < 0 || target >= cur.length) return cur;
      const next = [...cur];
      [next[idx], next[target]] = [next[target]!, next[idx]!];
      return next;
    });
  }

  function onDrag(kind: 'enter' | 'leave' | 'drop', e: DragEvent<HTMLElement>) {
    e.preventDefault();
    if (kind === 'enter') {
      dragDepth.current += 1;
      setDragOver(true);
    } else if (kind === 'leave') {
      dragDepth.current = Math.max(0, dragDepth.current - 1);
      if (dragDepth.current === 0) setDragOver(false);
    } else {
      dragDepth.current = 0;
      setDragOver(false);
      addFiles(Array.from(e.dataTransfer?.files ?? []));
    }
  }

  function clearDraft() {
    setTemporaryDraft(null);
    setPurposeOverride(null);
    setFiles([]);
    clearText();
    if (titleDraftKey) clearTitle();
  }

  function showReceipt(value: IntakeMetadata, title: string, pageCount: number | null, note?: string) {
    const blockId = value.blocks?.[0]?.id;
    const hash = blockId ? `#${encodeURIComponent(blockId)}` : '';
    const href = `/materials/saved/${encodeURIComponent(value.id)}${hash}`;
    setReceipt({
      state: 'synced', id: value.id, href, metadata: value, pageCount: value.pageCount ?? pageCount,
      title: value.title || title, ...(note ? { note } : {}),
    });
    return { id: value.id, href, metadata: value, sealedBox };
  }

  async function confirmVoice({ audioRef, watermark }: { audioRef: string; watermark: string }, transcript: string) {
    if (busy || isTransientPurpose(effectivePurpose)) return false;
    setBusy(true);
    setError('');
    setNotice('');
    setReceipt(null);
    const ctrl = new AbortController();
    reqRef.current = ctrl;
    try {
      const value = await postVoice<IntakeMetadata>('/api/intake/voice/confirm', {
        audioRef, transcript, transcriptConfirmed: true, purposePreset: effectivePurpose,
      }, watermark, ctrl.signal);
      if (value.kind !== 'voice' || value.purposePreset !== effectivePurpose || !value.captureReceipt || !value.id) {
        throw new Error('还不能确认这次口述是否保存成功，草稿已保留。');
      }
      const result = showReceipt(value, '口述', null);
      if (embedded) onSaved?.(result);
      return true;
    } catch (failure) {
      setError(formatLearnerError(failure, '口述尚未确认，转写草稿已保留。'));
      return false;
    } finally {
      setBusy(false);
    }
  }

  async function runSubmit(purposePreset: IntakePurpose) {
    const useVision = purposePreset === 'learning' && hasImage;
    const extraction = useVision ? 'vision_llm' : 'local';
    const trimmed = text.trim();
    if (busy || (!trimmed && !files.length)) return;
    if (files.length > 1 && files.reduce((s, f) => s + f.size, 0) > MAX_MULTI_BYTES) {
      return setError('多页合并总大小超过 60 MB，请分批交入。');
    }
    const note = files.length > 0 && trimmed && !LINK_RE.test(trimmed) ? text : undefined;
    if (note && note.length > 240) return setError('附带备注最多 240 字，请精简后再交入（不自动截断）。');

    setBusy(true);
    setError('');
    setNotice('');
    setTemporaryText(null);
    setReceipt(null);
    const ctrl = new AbortController();
    reqRef.current = ctrl;

    const rawTitle = (showTitleInput ? title.trim() : '') || suggestedCaptureTitle(trimmed, files[0]);
    const displayTitle = rawTitle || files[0]?.name || '课后速记';
    const finalTitle = sealedBox && !rawTitle.startsWith('【考后封存】') ? `【考后封存】${displayTitle}` : rawTitle;
    const fingerprint = JSON.stringify([purposePreset, extraction, trimmed, finalTitle, files.map(f => [f.name, f.size, f.lastModified])]);
    if (!batchRef.current || batchRef.current.fingerprint !== fingerprint) batchRef.current = { fingerprint, id: submissionId() };
    const id = batchRef.current.id;
    const finish = (result: UnifiedCaptureResult) => {
      batchRef.current = null;
      if (embedded) onSaved?.(result);
    };

    try {
      if (!navigator.onLine) {
        if (purposePreset === 'ephemeral_24h') throw new Error('阅后即焚的内容不会保存在本机，请联网后使用。');
        if (purposePreset !== 'save_only' && purposePreset !== 'learning') throw new Error('当前用途需要联网。');
        const pending = { id, title: finalTitle, purposePreset, extraction } as const;
        const learnerNote = note ? { learnerNote: note } : {};
        await enqueue(files.length > 1 ? { ...pending, ...learnerNote, kind: 'paper-capture', files }
          : files[0] ? { ...pending, ...learnerNote, kind: 'file', file: files[0] }
            : { ...pending, kind: 'material', text: trimmed },
        );
        clearDraft();
        setReceipt({ state: 'stored-local', recognizeOffline: useVision, pageCount: files.length || 1,
          title: finalTitle || displayTitle, ...(note ? { note } : {}),
        });
        finish({ id, offlineQueued: true, sealedBox });
        return;
      }
      const value = await submitIntake({
        id, purposePreset, extraction, title: finalTitle, note, files, text: trimmed, signal: ctrl.signal,
      });
      clearDraft();
      if (value.purposePreset === 'ephemeral_24h') {
        setTemporaryText(value.text);
        setNotice('临时原件已销毁。');
        finish({ temporary: value, sealedBox });
        if (!embedded) onSaved?.({ temporary: value, sealedBox });
      } else {
        const pageCount = value.original.mediaType === 'application/pdf' ? null : files.length || 1;
        finish(showReceipt(value, finalTitle, pageCount, note));
      }
    } catch (failure) {
      setError(formatLearnerError(failure, '交入尚未确认，草稿与附件已保留，请重试。'));
    } finally {
      setBusy(false);
    }
  }

  const formId = embedded ? 'unified-capture-embedded' : 'unified-capture-sheet';
  const canSubmit = !busy && (Boolean(text.trim()) || files.length > 0);
  const submitButtons = (
    <Button variant="filled" type="submit" form={formId} loading={busy} disabled={!canSubmit}>
      {busy ? '正在交入…' : sealedBox ? '安全封存' : '按此用途交入'}
    </Button>
  );

  const body = (
    <form
      id={formId}
      className={`m3-capture-form${dragOver ? ' is-drag-over' : ''}${sealedBox ? ' is-sealed' : ''}`}
      data-purpose-mode={isTransientPurpose(effectivePurpose) ? effectivePurpose : undefined}
      onSubmit={(e: FormEvent) => { e.preventDefault(); void runSubmit(effectivePurpose); }}
      onDragEnter={e => onDrag('enter', e)} onDragOver={e => e.preventDefault()}
      onDragLeave={e => onDrag('leave', e)} onDrop={e => onDrag('drop', e)}
    >
      <div className="m3-capture-slot1" aria-label="课后 60 秒速记入口">
        <div className="m3-capture-slot1-head">
          <Chip tone="sage">课后 60 秒速记</Chip>
          <span className="m3-capture-slot1-copy">先开口说两句，或拍黑板 / 作业单 / 目录 · 选择学习用途后可同步校内进度与划题</span>
        </div>
        <div className="m3-capture-slot1-actions">
          <Dictation append={spoken => setText((text ? `${text}\n` : '') + spoken)} />
          <Button variant="tonal" size="sm" icon={<Icon name="document" />} disabled={busy} onClick={() => camRef.current?.click()}>
            拍黑板 / 作业单 / 目录
          </Button>
          <Button variant="tonal" size="sm" icon={<Icon name="plus" />} disabled={busy} onClick={() => fileRef.current?.click()}>{files.length ? `已选 ${files.length} 份` : '选图 / PDF'}</Button>
          <button type="button" className="m3-chip m3-chip--interactive" aria-pressed={sealedBox} disabled={busy} onClick={() => setSealedBox(v => !v)}>
            {sealedBox ? '考后情绪封存盒 · 已开启' : '考后情绪封存盒'}
          </button>
          {(open || embedded) && <SpeechDictationButton disabled={busy || isTransientPurpose(effectivePurpose)} source={{
            transcribe: (audio, watermark, signal) =>
              postVoice('/api/intake/voice', { audio, mimeType: 'audio/wav' }, watermark, signal),
            confirm: confirmVoice,
          }} />}
        </div>
      </div>
      {sealedBox && <Banner tone="sage">已切为情绪安全封存盒：仅私人保存，不评分、不催练、不触发后台教研，等你心情平复再打开。</Banner>}
      {showTitleInput && (
        <input className="m3-capture-title" value={title} disabled={busy} maxLength={240} placeholder="给这份材料起个标题（可留空自动生成）" aria-label="材料标题" onChange={e => setTitle(e.target.value)} />
      )}
      <textarea
        className="m3-capture-input" rows={embedded ? 3 : 4} autoFocus={!embedded} value={text} disabled={busy} maxLength={4000}
        onChange={e => setText(e.target.value)}
        onPaste={(e: ClipboardEvent<HTMLTextAreaElement>) => {
          const pasted = Array.from(e.clipboardData?.files ?? []);
          if (pasted.length) { e.preventDefault(); addFiles(pasted); }
        }}
        onKeyDown={e => {
          if (!isImeComposing(e) && (e.metaKey || e.ctrlKey) && e.key === 'Enter' && canSubmit) {
            e.preventDefault();
            void runSubmit(effectivePurpose);
          }
        }}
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
              {files.length > 1 && (
                <button type="button" disabled={busy || idx === 0} aria-label={`上移第 ${idx + 1} 页`} onClick={() => moveFile(idx, -1)}>↑</button>
              )}
              {files.length > 1 && (
                <button type="button" disabled={busy || idx === files.length - 1} aria-label={`下移第 ${idx + 1} 页`} onClick={() => moveFile(idx, 1)}>↓</button>
              )}
              <button type="button" disabled={busy} aria-label="移除文件" onClick={() => setFiles(cur => cur.filter((_, i) => i !== idx))}>×</button>
            </div>
          ))}
        </div>
      )}
      {hasImage && effectivePurpose === 'learning' && (
        <p className="m3-capture-hint">
          拍黑板 / 作业单 / 目录 · 选择学习用途后可同步校内进度与划题（识别后自动减免校内已练章节并生成纸质页码划题路线）
        </p>
      )}
      {!sealedBox && (
        <>
          <PurposeCapsule value={effectivePurpose} disabled={busy} onChange={setPurposeOverride} />
          <p className="m3-capture-privacy">{purposePresets[effectivePurpose].privacy}</p>
          <Button variant="text" type="button" disabled={busy || effectivePurpose === savedPurpose} onClick={() => {
            rememberPurpose(effectivePurpose);
            setDevicePurpose(effectivePurpose);
            onPurposeChange?.(effectivePurpose);
          }}>设为默认</Button>
        </>
      )}
      {temporaryText !== null && (
        <Disclosure defaultOpen variant="card" summary="临时原件已销毁 · 本次识别结果">
          <p className="m3-capture-temp">{temporaryText || '本机没有识别出文字。'}</p>
        </Disclosure>
      )}
      {receipt?.metadata?.captureReceipt && (!sealedBox || receipt.metadata.kind === 'voice') &&
        receipt.metadata.purposePreset !== 'turn_only' ? (
        <CaptureReceipt key={receipt.id} initial={receipt.metadata} embedded={embedded} progress={progress}
          dismiss={() => { setReceipt(null); if (!embedded) onClose?.(); }}
          openOriginal={receipt.metadata.kind === 'voice' && receipt.href ? () => {
            if (embedded) onNavigate?.(receipt.href!);
            else onSaved?.({ id: receipt.metadata!.id, href: receipt.href!, metadata: receipt.metadata!, sealedBox });
          } : undefined}
          updated={metadata => {
            if (embedded) onSaved?.({ id: metadata.id, href: receipt.href!, metadata, sealedBox });
          }}
        />
      ) : receipt && (
        <div className="m3-capture-receipt" role="status" aria-live="polite" data-state={receipt.state}>
          <strong>{receipt.state === 'synced' ? receipt.pageCount ? `已收到 ${receipt.pageCount} 页` : '已收到原件'
              : receipt.recognizeOffline ? '已保存在本机 · 联网后自动识别' : '已保存在本机 · 待同步'}</strong>
          <span className="m3-capture-receipt-copy">
            {receipt.pageCount && receipt.pageCount > 1 ? `${receipt.pageCount} 页` : '1 份'}「{receipt.title}」
            {receipt.state === 'synced' ? '已收进材料库。' : '联网后会自动同步，可以放心锁屏。'}
          </span>
          {receipt.note && <span className="m3-capture-receipt-note">你的原话已存：{receipt.note}</span>}
          <span className="m3-capture-receipt-actions">
            {receipt.href && onNavigate && (
              <Button variant="text" size="sm" onClick={() => {
                if (!embedded) onSaved?.({ ...(receipt.id ? { id: receipt.id } : {}), href: receipt.href!, sealedBox });
                else onNavigate(receipt.href!);
              }}>打开材料</Button>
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
          <div className="m3-capture-footer-right">{submitButtons}</div>
        </div>
      )}
    </form>
  );

  if (embedded) return body;
  return (
    <DialogHost
      open={open} variant="bottom" dismissible={!busy} onClose={() => { if (!busy) onClose?.(); }}
      title={sealedBox ? '考后情绪封存盒' : '快速交入'}
      subtitle={sealedBox ? '先安全收好，不评分也不打扰。' : '课后 60 秒口述或拍黑板 / 作业单 / 目录，选择学习用途后可同步校内进度与划题，无需选学科。'}
      className="m3-capture-sheet"
      footer={
        <div className="m3-capture-footer">
          {onNavigate && (
            <Button variant="text" size="sm" disabled={busy} onClick={() => onNavigate('/intake')}>完整交入页</Button>
          )}
          <div className="m3-capture-footer-right">
            <Button variant="text" disabled={busy} onClick={() => !busy && onClose?.()}>取消</Button>
            {submitButtons}
          </div>
        </div>
      }
    >
      {body}
    </DialogHost>
  );
}
