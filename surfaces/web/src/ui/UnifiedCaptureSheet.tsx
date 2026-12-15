import { useEffect, useRef, useState, type ClipboardEvent, type DragEvent, type FormEvent } from 'react';
import { markdownHeading } from '../../../shared/presentation/intake-title.ts';
import { apiFetch, ApiError, formatLearnerError, submissionId } from '../api';
import { Dictation } from '../classroom-voice';
import { bindDeletionWatermark, subscribeDeletionWatermark, synchronizeDeletion, verifyGenerationReceipt } from '../deletion-watermark';
import { captureTextFile, isLinkText } from '../intake-content';
import { formatFileSize } from '../today-v2/shared';
import { ConnectedGroup } from './ConnectedGroup';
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

type BatchReceipt =
  | { metadata: IntakeMetadata; href: string; sealedBox: boolean }
  | { title: string; recognizeOffline: boolean; link: boolean };

export interface UnifiedCaptureSheetProps {
  progress?: IntakeMetadata | undefined;
  open?: boolean; embedded?: boolean; defaultPurpose?: IntakePurpose; draftKey?: string;
  onClose?: () => void; onSaved?: (result: UnifiedCaptureResult) => void; onNavigate?: (href: string) => void;
}

export function suggestedCaptureTitle(text: string, file?: File): string {
  if (file) return /\.(?:txt|md|markdown)$/i.test(file.name) ? '' : file.name.replace(/\.[^.]+$/, '');
  if (isLinkText(text)) return text.slice(0, 240).toWellFormed();
  return markdownHeading(text, true) ?? '课后速记';
}

function previewKind(text: string, file?: File) {
  if (!file && isLinkText(text)) return '公开链接';
  const sample = file?.name ?? text.slice(0, 120);
  const topic = /错题|错因|订正/.test(sample) ? '错题'
    : /试卷|试题|考试|测试卷|模拟卷/.test(sample) ? '试卷'
      : /讲义|课件/.test(sample) ? '讲义' : /笔记|速记/.test(sample) ? '笔记' : '';
  const format = !file ? '' : isPhoto(file) ? '照片'
    : file.type === 'application/pdf' || /\.pdf$/i.test(file.name) ? 'PDF' : '文档';
  return [topic, format].filter(Boolean).join(' · ') || '笔记';
}

const ACCEPTED = '.pdf,.png,.jpg,.jpeg,.webp,.heic,.heif,.avif,.tif,.tiff,.txt,.md,.markdown';
const LIMIT_BYTES = 25 * 1024 * 1024;
const MAX_PAGES = 6;
const MAX_MULTI_BYTES = 60 * 1024 * 1024;
const VISION_TYPES = new Set(['image/png', 'image/jpeg', 'image/heic', 'image/heif', 'image/avif', 'image/tiff', 'image/webp']);
const IMAGE_EXT = /\.(?:png|jpe?g|webp|heic|heif|avif|tiff?)$/i;
const isPhoto = (f: File) => f.type.startsWith('image/') || IMAGE_EXT.test(f.name);
const needsVision = (f: File) => VISION_TYPES.has(f.type) || f.type === 'application/pdf' || /\.pdf$/i.test(f.name) || IMAGE_EXT.test(f.name);

async function postVoice<T>(path: string, input: object, watermark: string, signal: AbortSignal): Promise<T> {
  const current = await synchronizeDeletion(signal);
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
  id, purposePreset, extraction, title, note, files, text, signal, question = false, examReturn = false,
}: {
  id: string; purposePreset: IntakePurpose; extraction: 'vision_llm' | 'local'; title: string;
  note?: string | undefined; files: readonly File[]; text: string; signal: AbortSignal; question?: boolean;
  examReturn?: boolean;
}) {
  const link = !question && !files.length && isLinkText(text);
  if (link && purposePreset === 'ephemeral_24h') throw new Error('阅后即焚不读取网页，请粘贴需要的正文。');
  const watermark = bindDeletionWatermark(id);
  await synchronizeDeletion(signal);
  signal.throwIfAborted();
  const form = new FormData();
  form.set('extraction', extraction);
  form.set('purposePreset', purposePreset);
  form.set('requestId', id);
  form.set('deletionWatermark', watermark);
  form.set('title', title);
  if (examReturn) form.set('intent', 'exam-return');
  if (note) form.set('learnerNote', note);
  if (files.length > 1) for (const f of files) form.append('files', f);
  else if (question) form.set('file', new File([text], '仅本轮提问.txt', { type: 'text/plain' }));
  else form.set('file', files[0] ?? captureTextFile(text));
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
    ('examReturn' in value && value.examReturn === true) !== examReturn ||
    (link && (!('kind' in value) || value.kind !== 'url' || value.text !== text)) ||
    (value.purposePreset === 'ephemeral_24h' ? !value.shredded : !value.id || (files.length > 1 && value.pageCount !== files.length))
  ) throw new Error('还不能确认这次交入是否成功，草稿已保留。');

  return value;
}

export function UnifiedCaptureSheet({
  open = true, embedded = false, defaultPurpose, draftKey = 'draft:quick-capture:text',
  onClose, onSaved, onNavigate, progress,
}: UnifiedCaptureSheetProps) {
  const [savedText, setSavedText, clearText] = usePersistentDraft(draftKey);
  const [temporaryDraft, setTemporaryDraft] = useState<string | null>(null);
  const [files, setFiles] = useState<File[]>([]);
  const [previews, setPreviews] = useState<string[]>([]);
  const [sealedBox, setSealedBox] = useState(false);
  const returnChoice = useRef<HTMLInputElement>(null);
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
  const text = temporaryDraft ?? savedText;
  const trimmed = text.trim();
  const link = !files.length && isLinkText(trimmed);
  const url = link && URL.canParse(trimmed) ? new URL(trimmed) : null;
  const domain = url && !url.username && !url.password ? url.hostname : '';
  const setText = ephemeral ? setTemporaryDraft : setSavedText;
  useEffect(() => {
    if (ephemeral && savedText) {
      setTemporaryDraft(text);
      clearText();
    } else if (!ephemeral && temporaryDraft !== null) {
      setSavedText(temporaryDraft);
      setTemporaryDraft(null);
    }
  }, [ephemeral, savedText, temporaryDraft, text, clearText, setSavedText]);

  useEffect(() => () => reqRef.current?.abort(), []);
  useEffect(() => subscribeDeletionWatermark(() => setReceipt(null)), []);
  useEffect(() => {
    const urls = files.map(f => (isPhoto(f) ? URL.createObjectURL(f) : ''));
    setPreviews(urls);
    return () => { for (const u of urls) if (u) URL.revokeObjectURL(u); };
  }, [files]);

  function addFiles(incoming: readonly File[]) {
    if (busy) return;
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
    if (returnChoice.current) returnChoice.current.checked = false;
    setTemporaryDraft(null);
    setPurposeOverride(null);
    setFiles([]);
    clearText();
  }

  function showReceipt(metadata: IntakeMetadata) {
    const block = metadata.blocks?.[0]?.id;
    const href = '/materials/saved/' + encodeURIComponent(metadata.id) + (block ? '#' + encodeURIComponent(block) : '');
    setReceipt({ metadata, href, sealedBox });
    onSaved?.({ id: metadata.id, href, metadata, sealedBox });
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
      showReceipt(value);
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
    if (busy || (!trimmed && !files.length)) return;
    if (files.length > 1 && files.reduce((s, f) => s + f.size, 0) > MAX_MULTI_BYTES) {
      return setError('多页合并总大小超过 60 MB，请分批交入。');
    }
    if (link && ephemeral) return setError('阅后即焚不读取网页，请粘贴需要的正文。');
    if (link && !domain) return setError('请检查链接地址。');
    const note = files.length > 0 && trimmed ? text : undefined;
    if (note && note.length > 240) return setError('附带备注最多 240 字，请精简后再交入（不自动截断）。');

    setBusy(true);
    setError('');
    setNotice('');
    setTemporaryText(null);
    setReceipt(null);
    const ctrl = new AbortController();
    reqRef.current = ctrl;

    const stopped = new Promise<never>((_, reject) => {
      ctrl.signal.addEventListener('abort', () => reject(ctrl.signal.reason), { once: true });
    });
    const timeout = link ? window.setTimeout(() => ctrl.abort(), 30_000) : undefined;
    try {
      const rawTitle = suggestedCaptureTitle(trimmed, files[0]);
      const displayTitle = rawTitle || files[0]?.name || '课后速记';
      const finalTitle = sealedBox && !rawTitle.startsWith('【考后封存】') ? `【考后封存】${displayTitle}` : rawTitle;
      const attachments = files.map(f => [f.name, f.size, f.lastModified]);
      const examReturn = returnChoice.current?.checked === true;
      const fingerprint = JSON.stringify([purposePreset, extraction, trimmed, finalTitle, attachments, examReturn]);
      if (batchRef.current?.fingerprint !== fingerprint) batchRef.current = { fingerprint, id: submissionId() };
      const id = batchRef.current.id;
      if (!navigator.onLine) {
        if (purposePreset === 'ephemeral_24h') throw new Error('阅后即焚的内容不会保存在本机，请联网后使用。');
        if (purposePreset !== 'save_only' && purposePreset !== 'learning') throw new Error('当前用途需要联网。');
        const pending = { id, title: finalTitle, purposePreset, extraction, examReturn } as const;
        const learnerNote = note ? { learnerNote: note } : {};
        const queued = enqueue(files.length > 1 ? { ...pending, ...learnerNote, kind: 'paper-capture', files }
          : files[0] ? { ...pending, ...learnerNote, kind: 'file', file: files[0] }
            : { ...pending, kind: 'material', text: trimmed },
        );
        await Promise.race([queued, stopped]);
        clearDraft();
        setReceipt({ title: finalTitle || displayTitle, recognizeOffline: useVision, link });
        batchRef.current = null;
        onSaved?.({ id, offlineQueued: true, sealedBox });
        return;
      }
      const upload = submitIntake({
        id, purposePreset, extraction, title: finalTitle, note, files, text: trimmed, signal: ctrl.signal, examReturn,
      });
      const value = await Promise.race([upload, stopped]);
      batchRef.current = null;
      clearDraft();
      if (value.purposePreset === 'ephemeral_24h') {
        setTemporaryText(value.text);
        setNotice('临时原件已销毁。');
        onSaved?.({ temporary: value, sealedBox });
      } else {
        showReceipt(value);
      }
    } catch (failure) {
      setError(ctrl.signal.aborted ? '已停止等待，草稿还在。可在材料库核对，或重试交入。'
        : formatLearnerError(failure, '交入尚未确认，草稿与附件已保留，请重试。'));
    } finally {
      window.clearTimeout(timeout);
      reqRef.current = null;
      setBusy(false);
    }
  }

  const formId = embedded ? 'unified-capture-embedded' : 'unified-capture-sheet';
  const canSubmit = !busy && !(link && ephemeral) && (Boolean(trimmed) || files.length > 0);
  const submitButtons = (<>
    {busy && navigator.onLine && <Button variant="text" onClick={() => reqRef.current?.abort()}>停止等待</Button>}
    <Button variant="filled" type="submit" form={formId} loading={busy} disabled={!canSubmit}>
      {busy ? '正在交入…' : sealedBox ? '安全封存' : '按此用途交入'}
    </Button>
  </>);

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
        <div className="m3-capture-slot1-actions">
          <Dictation append={spoken => setText((text ? `${text}\n` : '') + spoken)} />
          <Button variant="tonal" size="sm" icon={<Icon name="document" />} disabled={busy} onClick={() => camRef.current?.click()}>
            拍照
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
      {sealedBox && <Banner tone="sage">仅自己保存，不评分、不触发后台教研。感受和日记不会计入返卷。</Banner>}
      {sealedBox && !link && <label className="m3-capture-hint">
        <input type="checkbox" name="examReturn" ref={returnChoice} disabled={busy} />
        这是发回的试卷，计入 48 小时复盘窗。分析需另行授权。
      </label>}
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
      {(files.length > 0 || trimmed) && (
        <div className="m3-capture-preview" aria-live="polite">
          <Chip tone="sage">{sealedBox ? '仅自己保存' : previewKind(trimmed, files[0])}</Chip>
          {link ? <span>{domain || '请检查链接地址'} · 仅保存地址，不会自动读取网页</span>
            : files.length ? <span>{files.length > 1 ? '按页码合并，可用箭头调整顺序' : '可在上方附上备注'}</span>
              : <span>{suggestedCaptureTitle(trimmed)} · {trimmed.length} 字</span>}
        </div>
      )}
      {files.length > 0 && (
        <div className="m3-capture-files" aria-label="已附文件">
          {files.map((f, idx) => (
            <div key={`${f.name}-${idx}`} className="m3-capture-pill">
              {previews[idx] && <img src={previews[idx]} alt="" width={64} height={64} />}
              <span>{files.length > 1 ? `${idx + 1}. ` : ''}{f.name} · {formatFileSize(f.size)}</span>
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
          <ConnectedGroup<IntakePurpose> fill roving={!isTransientPurpose(effectivePurpose)}
            ariaLabel="交入用途" value={effectivePurpose} onChange={setPurposeOverride}
            options={(['save_only', 'learning'] as const).map(value => ({ value, label: purposePresets[value].label, disabled: busy }))}
          />
          <div className="m3-capture-footer">
            <PurposeCapsule value={effectivePurpose} disabled={busy} onChange={setPurposeOverride} />
            <Button variant="text" type="button" disabled={busy || effectivePurpose === savedPurpose} onClick={() => {
              rememberPurpose(effectivePurpose);
              setDevicePurpose(effectivePurpose);
            }}>设为默认</Button>
          </div>
          <p className="m3-capture-privacy">{link && ephemeral ? '阅后即焚不读取网页，请粘贴需要的正文。'
            : purposePresets[effectivePurpose].privacy}</p>
        </>
      )}
      {temporaryText !== null && (
        <Disclosure defaultOpen variant="card" summary="临时原件已销毁 · 本次识别结果">
          <p className="m3-capture-temp">{temporaryText || '本机没有识别出文字。'}</p>
        </Disclosure>
      )}
      {receipt && ('metadata' in receipt ? (
        <CaptureReceipt key={receipt.metadata.id} initial={receipt.metadata} embedded={embedded} progress={progress}
          dismiss={() => { setReceipt(null); if (!embedded) onClose?.(); }}
          onNavigate={onNavigate} sealedBox={receipt.sealedBox}
          updated={metadata => onSaved?.({ id: metadata.id, href: receipt.href, metadata, sealedBox: receipt.sealedBox })}
        />
      ) : (
        <div className="m3-capture-receipt" role="status" data-state="stored-local">
          <strong>{receipt.recognizeOffline ? '已保存在本机 · 联网后自动识别' : '已保存在本机 · 待同步'}</strong>
          <span>「{receipt.title}」{receipt.link ? '联网后只同步链接，不读取网页。' : '联网后会自动同步。'}</span>
          <Button variant="text" size="sm" onClick={() => { setReceipt(null); if (!embedded) onClose?.(); }}>收好了</Button>
        </div>
      ))}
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
      open={open} variant="modal" mobileMode="bottom-sheet" dismissible={!busy} onClose={() => { if (!busy) onClose?.(); }}
      title={sealedBox ? '考后情绪封存盒' : '快速交入'}
      className="m3-capture-sheet"
      footer={
        <div className="m3-capture-footer">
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
