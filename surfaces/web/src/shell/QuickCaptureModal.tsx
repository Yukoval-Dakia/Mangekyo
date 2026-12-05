import { useEffect, useMemo, useRef, useState, type ClipboardEvent, type DragEvent, type FormEvent, type KeyboardEvent } from 'react';
import { formatLearnerError, requestId } from '../api';
import { bindDeletionWatermark, synchronizeDeletion, verifyGenerationReceipt } from '../deletion-watermark';
import { Icon } from '../icons';
import type { IntakeMetadata } from '../intake';
import { purposeChoices, purposePresets, readStoredPurpose, type IntakePurpose, type TemporaryIntakeReceipt } from '../intake-purpose';
import { Banner, Button, ConnectedGroup, Disclosure, isImeComposing, ModalDialog, usePersistentDraft, type ConnectedOption } from '../ui';
import { chatPath, materialPath, type ChatLink, type Material } from '../workspace';
import { OfflinePaperCapture } from './OfflinePaperCapture';
import './QuickCaptureModal.css';

export type QuickModalMode = 'capture' | 'search';

const ACCEPTED_FILES = '.pdf,.png,.jpg,.jpeg,.webp,.heic,.heif,.avif,.tif,.tiff,.txt,.md,.markdown';
const LIMIT_BYTES = 25 * 1024 * 1024;
const VISION_TYPES = new Set(['image/png', 'image/jpeg', 'image/heic', 'image/heif', 'image/avif', 'image/tiff', 'image/webp']);
const IMAGE_EXT = /\.(?:png|jpe?g|webp|heic|heif|avif|tiff?)$/i;

const resolveExtraction = (file: File, purpose: IntakePurpose): 'local' | 'vision_llm' =>
  purpose === 'learning' && (VISION_TYPES.has(file.type) || file.type === 'application/pdf' || /\.(?:pdf|png|jpe?g|webp|heic|heif|avif|tiff?)$/i.test(file.name))
    ? 'vision_llm' : 'local';

const staticTargets = [
  { label: '今天', detail: '今日安排与节奏', href: '/today' },
  { label: '同伴', detail: '学习同伴完整对话页', href: '/companion' },
  { label: '材料', detail: '来源、试卷、错题与教材', href: '/materials' },
  { label: '我', detail: '学习目标、记忆与设置', href: '/me' },
  { label: '完整交入页', detail: '多页拍卷与历史记录', href: '/intake' },
  { label: '课堂', detail: '正式开课与近期课堂', href: '/classroom' },
  { label: '词书与背诵', detail: '词书库与个人复习', href: '/materials?tab=memorize' },
  { label: '错题回看', detail: '历史错题复盘', href: '/review' },
  { label: '教材', detail: '自建与阅读教材', href: '/textbooks' },
  { label: '笔记', detail: '整理过的学习笔记', href: '/notes' },
  { label: '记忆网络', detail: '同伴记住了什么与改写记忆', href: '/me/memory' },
  { label: '设置学习背景', detail: '补充目标、考试节点和已有基础', href: '/onboarding' },
];

const MODE_OPTIONS: readonly ConnectedOption<QuickModalMode>[] = [
  { value: 'capture', label: '快速交入' },
  { value: 'search', label: '快速跳转' },
];

export function QuickCaptureModal({ initialMode, materials, chats, onClose, onSaved, onNavigate }: {
  initialMode: QuickModalMode; materials: Material[]; chats: ChatLink[];
  onClose: () => void; onSaved: (href: string) => void; onNavigate: (href: string) => void;
}) {
  const [mode, setMode] = useState<QuickModalMode>(initialMode);
  const [query, setQuery] = useState('');
  const [text, setText, clearTextDraft] = usePersistentDraft('draft:quick-capture:text');
  const [file, setFile] = useState<File>();
  const [previewUrl, setPreviewUrl] = useState('');
  const [dragOver, setDragOver] = useState(false);
  const [busy, setBusy] = useState(false);
  const [purposeOverride, setPurposeOverride] = useState<IntakePurpose | null>(null);
  const [temporaryText, setTemporaryText] = useState<string | null>(null);
  const [error, setError] = useState('');
  const [activeIndex, setActiveIndex] = useState(0);
  const [offlinePaper, setOfflinePaper] = useState(false);
  const savedPurpose = readStoredPurpose();
  const purpose = purposeOverride ?? savedPurpose;
  const request = useRef<AbortController | null>(null);
  const fileInputRef = useRef<HTMLInputElement>(null);
  const dragDepthRef = useRef(0);

  useEffect(() => () => request.current?.abort(), []);
  useEffect(() => {
    if (!file || !(file.type.startsWith('image/') || IMAGE_EXT.test(file.name))) { setPreviewUrl(''); return; }
    const url = URL.createObjectURL(file);
    setPreviewUrl(url);
    return () => URL.revokeObjectURL(url);
  }, [file]);

  const baseSearchItems = useMemo(() => {
    const toM = (i: Material) => ({ label: i.title, detail: '材料', href: materialPath(i.id) });
    const toC = (i: ChatLink) => ({ label: i.title, detail: '对话', href: chatPath(i.id) });
    return { recent: [...materials.slice(0, 5).map(toM), ...chats.slice(0, 3).map(toC)], all: [...staticTargets, ...materials.map(toM), ...chats.map(toC)] };
  }, [materials, chats]);

  const searchItems = useMemo(() => {
    const needle = query.trim().toLowerCase();
    if (!needle) return [...baseSearchItems.recent.slice(0, 6), ...staticTargets.slice(0, 6)].slice(0, 12);
    return baseSearchItems.all.filter((i) => i.label.toLowerCase().includes(needle) || i.detail.toLowerCase().includes(needle)).slice(0, 12);
  }, [baseSearchItems, query]);
  const clampedIndex = Math.min(activeIndex, Math.max(0, searchItems.length - 1));

  function attachFile(next: File | undefined) {
    setError('');
    if (!next) { setFile(undefined); return; }
    if (next.size === 0) { setError('这个文件是空的，请换一份。'); return; }
    if (next.size > LIMIT_BYTES) { setError('单份文件需在 25 MB 以内。'); return; }
    setFile(next);
  }

  function handlePaste(event: ClipboardEvent<HTMLTextAreaElement>) {
    const pasted = event.clipboardData?.files?.[0];
    if (pasted) { event.preventDefault(); attachFile(pasted); }
  }
  function handleDragEnter(e: DragEvent<HTMLElement>) { e.preventDefault(); dragDepthRef.current += 1; setDragOver(true); }
  function handleDragLeave(e: DragEvent<HTMLElement>) { e.preventDefault(); dragDepthRef.current = Math.max(0, dragDepthRef.current - 1); if (dragDepthRef.current === 0) setDragOver(false); }
  function handleDrop(e: DragEvent<HTMLElement>) { e.preventDefault(); dragDepthRef.current = 0; setDragOver(false); if (e.dataTransfer?.files?.[0]) attachFile(e.dataTransfer.files[0]); }

  async function runSubmit() {
    const trimmed = text.trim();
    if (busy || (!trimmed && !file)) return;
    setBusy(true); setError(''); setTemporaryText(null);
    const controller = new AbortController();
    request.current = controller;
    try {
      const id = requestId();
      const watermark = bindDeletionWatermark(id);
      await synchronizeDeletion();
      const original = file ?? new File([trimmed], '交入文本.txt', { type: 'text/plain' });
      const title = trimmed ? trimmed.slice(0, 60) : (file?.name.replace(/\.[^.]+$/, '') || '快速交入');
      const form = new FormData();
      form.set('extraction', resolveExtraction(original, purpose));
      form.set('purposePreset', purpose);
      form.set('requestId', id);
      form.set('title', title);
      form.set('file', original);
      form.set('deletionWatermark', watermark);
      const response = await fetch('/api/intake', { method: 'POST', body: form, signal: controller.signal });
      verifyGenerationReceipt(response, watermark);
      if (!response.ok) {
        const failure = await response.json().catch(() => null);
        throw new Error(typeof failure?.error === 'string' ? failure.error : '交入尚未确认，请重试。');
      }
      const value = (await response.json()) as IntakeMetadata | TemporaryIntakeReceipt;
      setPurposeOverride(null); setFile(undefined); clearTextDraft();
      if (value.purposePreset === 'ephemeral_24h') {
        if (!value.shredded) throw new Error('临时销毁尚未确认。');
        setTemporaryText(value.text);
      } else {
        if (!value.id) throw new Error('服务端没有返回材料编号。');
        onSaved(`/materials/saved/${encodeURIComponent(value.id)}`);
      }
    } catch (failure) { setError(formatLearnerError(failure, '交入尚未确认，草稿与附件已保留，请重试。')); }
    finally { setBusy(false); }
  }

  function handleSearchKeyDown(e: KeyboardEvent<HTMLInputElement>) {
    if (isImeComposing(e)) return;
    if (e.key === 'ArrowDown') { e.preventDefault(); setActiveIndex((i) => (searchItems.length ? (i + 1) % searchItems.length : 0)); }
    else if (e.key === 'ArrowUp') { e.preventDefault(); setActiveIndex((i) => (searchItems.length ? (i - 1 + searchItems.length) % searchItems.length : 0)); }
    else if (e.key === 'Enter') { e.preventDefault(); const item = searchItems[clampedIndex] ?? searchItems[0]; if (item) onNavigate(item.href); }
  }

  if (offlinePaper) return <OfflinePaperCapture onClose={onClose} onQueued={() => onNavigate('/today')} />;

  const footer = mode === 'capture' ? (
    <div className="quick-footer">
      <Button variant="text" size="sm" disabled={busy} onClick={() => {
        if (navigator.onLine) onNavigate('/intake');
        else setOfflinePaper(true);
      }}>多页拍卷</Button>
      <div className="quick-footer-right">
        <Button variant="text" disabled={busy} onClick={() => !busy && onClose()}>取消</Button>
        <Button variant="filled" type="submit" form="quick-capture-form" loading={busy} disabled={!text.trim() && !file} trailingIcon={<Icon name="plus" />}>
          {busy ? '正在交入…' : '交入'}
        </Button>
      </div>
    </div>
  ) : undefined;

  return (
    <ModalDialog
      open
      onClose={() => { if (!busy) onClose(); }}
      title={mode === 'capture' ? '交入材料' : '快速跳转'}
      subtitle={mode === 'capture' ? '拍卷、拖文件、⌘V 粘图或一句话，无需选学科。' : '直达页面、材料或历史对话（⌘K）。'}
      footer={footer}
      className="quick-capture-dialog"
    >
      <ConnectedGroup role="tablist" fill size="sm" options={MODE_OPTIONS} value={mode} onChange={(next) => { if (!busy) { setMode(next); setError(''); } }} ariaLabel="快捷入口切换" />
      {mode === 'capture' ? (
        <form id="quick-capture-form" className={`quick-capture-form${dragOver ? ' is-drag-over' : ''}`} role="tabpanel" onSubmit={(e: FormEvent) => { e.preventDefault(); void runSubmit(); }} onDragEnter={handleDragEnter} onDragOver={(e) => e.preventDefault()} onDragLeave={handleDragLeave} onDrop={handleDrop}>
          <textarea
            rows={4} autoFocus value={text} disabled={busy}
            onChange={(e) => setText(e.target.value)} onPaste={handlePaste}
            onKeyDown={(e) => { if (!isImeComposing(e) && (e.metaKey || e.ctrlKey) && e.key === 'Enter' && (text.trim() || file)) { e.preventDefault(); void runSubmit(); } }}
            placeholder="写一句话、贴链接，或直接 ⌘V 粘贴截图 / 拖入照片与 PDF…" aria-label="交入文字或说明"
          />
          <input ref={fileInputRef} type="file" hidden accept={ACCEPTED_FILES} onChange={(e) => { attachFile(e.target.files?.[0]); e.target.value = ''; }} />
          <div className="quick-file-bar">
            <Button variant="tonal" size="sm" icon={<Icon name="document" />} disabled={busy} onClick={() => fileInputRef.current?.click()}>
              {file ? '更换文件' : '拍照 / 选图 / PDF'}
            </Button>
            {file && (
              <div className="quick-file-pill">
                {previewUrl && <img src={previewUrl} alt="" width={28} height={28} />}
                <span>{file.name}</span>
                <button type="button" disabled={busy} aria-label="移除文件" onClick={() => attachFile(undefined)}>×</button>
              </div>
            )}
          </div>
          <Disclosure variant="card" summary={`本次用途：${purposePresets[purpose].label}`}>
            <div className="quick-purpose-panel">
              <ConnectedGroup size="sm" options={purposeChoices.map((c) => ({ value: c, label: purposePresets[c].label }))} value={purpose} onChange={(n) => { if (!busy) { setPurposeOverride(n === savedPurpose ? null : n); setTemporaryText(null); } }} ariaLabel="切换本次用途" />
              <p className="quick-purpose-privacy">{purposePresets[purpose].privacy}</p>
            </div>
          </Disclosure>
          {temporaryText !== null && (
            <Disclosure defaultOpen variant="card" summary="临时原件已销毁 · 本次识别结果">
              <p style={{ whiteSpace: 'pre-wrap' }}>{temporaryText || '本机没有识别出文字。'}</p>
            </Disclosure>
          )}
          {error && <Banner tone="danger">{error}</Banner>}
        </form>
      ) : (
        <div className="quick-search-panel" role="tabpanel">
          <input className="quick-search-input" type="search" autoFocus value={query} onChange={(e) => { setQuery(e.target.value); setActiveIndex(0); }} onKeyDown={handleSearchKeyDown} placeholder="输入页面名称、材料或对话关键词…" aria-label="搜索学习页面、材料或对话" aria-expanded={searchItems.length > 0} aria-controls="quick-results-list" aria-activedescendant={searchItems.length ? `quick-result-${clampedIndex}` : undefined} role="combobox" />
          {searchItems.length > 0 ? (
            <>
              <ul className="quick-results" id="quick-results-list" role="listbox" aria-label="搜索结果">
                {searchItems.map((item, index) => (
                  <li key={item.href + item.label} id={`quick-result-${index}`} role="option" aria-selected={index === clampedIndex} data-active={index === clampedIndex ? 'true' : undefined} onMouseEnter={() => setActiveIndex(index)}>
                    <button type="button" onClick={() => onNavigate(item.href)}><span>{item.label}</span><small>{item.detail}</small></button>
                  </li>
                ))}
              </ul>
              <p className="quick-hints"><kbd>↑</kbd><kbd>↓</kbd> 选择 · <kbd>Enter</kbd> 打开 · <kbd>Esc</kbd> 关闭</p>
            </>
          ) : <p className="quick-empty">没有匹配项，可以切换到「快速交入」直接记录新材料。</p>}
        </div>
      )}
    </ModalDialog>
  );
}
