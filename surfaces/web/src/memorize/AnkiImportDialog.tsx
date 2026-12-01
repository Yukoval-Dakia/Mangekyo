import { useEffect, useRef, useState, type DragEvent } from 'react';
import { Disclosure } from '../research';
import { commitVocabImport, eraseVocabDeck, previewVocabImport, type ImportCommitResult, type ImportPreview } from './api';

const ACCEPT = '.apkg,.tsv,.csv,.txt';
const STAGE_LINES = ['正在读取文件…', '正在识别牌组与字段…', '正在整理例句与媒体…'];

type Step =
  | { readonly kind: 'pick' }
  | { readonly kind: 'preview'; readonly preview: ImportPreview }
  | { readonly kind: 'done'; readonly result: ImportCommitResult }
  | { readonly kind: 'revoked' };

/* 三步导入流：选文件 → 预览/字段映射 → 结果（可撤回）。
   桌面 560px 居中 dialog，窄屏 bottom sheet；零原生 details。 */
export function AnkiImportDialog({ onClose, onNavigate, onImported, initialFile }: {
  readonly onClose: () => void;
  readonly onNavigate?: ((href: string) => void) | undefined;
  readonly onImported: () => void;
  readonly initialFile?: File | undefined;
}) {
  const [step, setStep] = useState<Step>({ kind: 'pick' });
  const [file, setFile] = useState<File | null>(null);
  const [busy, setBusy] = useState(false);
  const [stage, setStage] = useState(0);
  const [error, setError] = useState('');
  const [dragging, setDragging] = useState(false);
  const [title, setTitle] = useState('');
  const [enabled, setEnabled] = useState(true);
  const [snack, setSnack] = useState('');
  const inputRef = useRef<HTMLInputElement>(null);

  useEffect(() => {
    if (!busy) return;
    const timer = window.setInterval(() => setStage(value => Math.min(value + 1, STAGE_LINES.length - 1)), 1400);
    return () => window.clearInterval(timer);
  }, [busy]);

  useEffect(() => {
    if (initialFile) { setFile(initialFile); void analyze(initialFile); }
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  useEffect(() => {
    if (!snack) return;
    const timer = window.setTimeout(() => setSnack(''), 10000);
    return () => window.clearTimeout(timer);
  }, [snack]);

  async function analyze(picked: File) {
    setError('');
    setBusy(true);
    setStage(0);
    try {
      const preview = await previewVocabImport(picked);
      setTitle(preview.deckName);
      setStep({ kind: 'preview', preview });
    } catch (failure) {
      setError(failure instanceof Error && failure.message ? failure.message : '暂时无法识别这个文件。');
    } finally {
      setBusy(false);
    }
  }

  function pick(picked: File | null | undefined) {
    if (!picked) return;
    if (!/\.(apkg|tsv|csv|txt)$/i.test(picked.name)) {
      setError('支持 .apkg / .tsv / .csv / .txt 四种格式。');
      return;
    }
    setFile(picked);
    void analyze(picked);
  }

  function onDrop(event: DragEvent) {
    event.preventDefault();
    setDragging(false);
    pick(event.dataTransfer.files?.[0]);
  }

  async function commit() {
    if (step.kind !== 'preview' || busy) return;
    setBusy(true);
    setError('');
    try {
      const result = await commitVocabImport({ previewToken: step.preview.previewToken, title: title.trim() || step.preview.deckName, enabled });
      setStep({ kind: 'done', result });
      onImported();
    } catch (failure) {
      setError(failure instanceof Error && failure.message ? failure.message : '导入没有完成。请重试。');
    } finally {
      setBusy(false);
    }
  }

  async function revoke() {
    if (step.kind !== 'done' || busy) return;
    setBusy(true);
    setError('');
    try {
      await eraseVocabDeck(step.result.deckId, { expectedRev: 1 });
      setStep({ kind: 'revoked' });
      setSnack('已撤回本次导入，词书与媒体已整包删除。');
      onImported();
    } catch (failure) {
      setError(failure instanceof Error && failure.message ? failure.message : '撤回没有完成。请稍后重试。');
    } finally {
      setBusy(false);
    }
  }

  function startSession(deckId: string) {
    const href = `/memorize/session?deck=${encodeURIComponent(deckId)}&from=/materials?tab=memorize`;
    if (onNavigate) onNavigate(href);
    else location.href = href;
    onClose();
  }

  return <div className="vocab-dialog-scrim" role="presentation" onClick={event => { if (event.target === event.currentTarget && !busy) onClose(); }}>
    <div className="vocab-dialog" role="dialog" aria-modal="true" aria-label="导入词书">
      <header className="vocab-dialog-head">
        <h2>导入词书</h2>
        <button type="button" className="text-button" onClick={onClose} disabled={busy} aria-label="关闭">✕</button>
      </header>

      {step.kind === 'pick' && <>
        <div className="vocab-drop" data-dragging={dragging}
          onDragOver={event => { event.preventDefault(); setDragging(true); }}
          onDragLeave={() => setDragging(false)}
          onDrop={onDrop}
          role="button" tabIndex={0}
          onClick={() => inputRef.current?.click()}
          onKeyDown={event => { if (event.key === 'Enter' || event.key === ' ') { event.preventDefault(); inputRef.current?.click(); } }}>
          <strong>{file ? file.name : '把词书文件拖到这里'}</strong>
          <span>{file ? '已选择，正在识别' : '或点击选择文件'}</span>
          <small>支持 Anki 导出的 .apkg，以及 .tsv / .csv / .txt 词表（单文件不超过 50MB）</small>
          <input ref={inputRef} type="file" accept={ACCEPT} hidden onChange={event => { pick(event.target.files?.[0]); event.target.value = ''; }} />
        </div>
        {busy && <p role="status" className="vocab-stage-line">{STAGE_LINES[stage]}</p>}
        {error && <p role="alert" className="recite-error">{error}</p>}
        <p className="vocab-fineprint">导入后词只在你这台设备的学习记录里使用；随时可以整包删除，删除后媒体和进度一并清除（数据主权 D06）。</p>
      </>}

      {step.kind === 'preview' && <>
        <label className="vocab-field">
          <span>词书名称</span>
          <input value={title} onChange={event => setTitle(event.target.value)} maxLength={80} />
        </label>
        <div className="vocab-preview-stats" role="note">
          <span>识别 {step.preview.counts.total} 条</span>
          <span>保留 {step.preview.counts.kept} 条</span>
          {step.preview.counts.merged > 0 && <span>合并重复 {step.preview.counts.merged} 条</span>}
          {step.preview.counts.skipped > 0 && <span>跳过 {step.preview.counts.skipped} 条</span>}
          <span>{step.preview.lang === 'zh' ? '中文' : '英语'}</span>
        </div>
        {step.preview.warnings.length > 0 && <ul className="vocab-warnings">{step.preview.warnings.slice(0, 4).map((warning, at) => <li key={at}>{warning}</li>)}</ul>}
        <ul className="vocab-sample">
          {step.preview.sample.map((card, at) => <li key={at}>
            <strong lang={step.preview.lang}>{card.head}</strong>
            <span>{card.gloss}</span>
            {card.example && <small lang={step.preview.lang}>{card.example.slice(0, 80)}</small>}
            {card.hasAudio && <em>含原声音频</em>}
          </li>)}
        </ul>
        <label className="vocab-switch-row">
          <span><strong>加入今日任务编排</strong><small>开启后每天自动排入到期的词；关闭则只在词书页手动开始</small></span>
          <input type="checkbox" role="switch" checked={enabled} onChange={event => setEnabled(event.target.checked)} />
        </label>
        {step.preview.mapping && <Disclosure title="查看字段识别结果" description={`当前：词头=${step.preview.mapping.head}，释义=${step.preview.mapping.gloss}`}>
          <p className="vocab-fineprint">字段映射在识别阶段由牌组模板自动判定：{step.preview.mapping.head} → 词头，{step.preview.mapping.gloss} → 释义{step.preview.mapping.example ? `，${step.preview.mapping.example} → 例句` : ''}{step.preview.mapping.phonetic ? `，${step.preview.mapping.phonetic} → 音标` : ''}。若映射不对，请在 Anki 里调整牌组模板字段名后重新导出导入。</p>
        </Disclosure>}
        {error && <p role="alert" className="recite-error">{error}</p>}
        <footer className="vocab-dialog-foot">
          <button type="button" className="text-button" disabled={busy} onClick={() => { setStep({ kind: 'pick' }); setFile(null); }}>重新选择</button>
          <button type="button" className="primary-button" disabled={busy} onClick={() => void commit()}>{busy ? '正在导入…' : `确认导入 ${step.preview.counts.kept} 条`}</button>
        </footer>
      </>}

      {step.kind === 'done' && <>
        <div className="vocab-chips" role="status">
          <span className="vocab-chip" data-tone="ok">成功导入 {step.result.entryCount} 条</span>
          {step.result.merged > 0 && <span className="vocab-chip">去重合并 {step.result.merged} 条</span>}
          {step.result.skipped > 0 && <span className="vocab-chip" data-tone="warn">安全跳过 {step.result.skipped} 条</span>}
          {step.result.mediaCount > 0 && <span className="vocab-chip">含媒体 {step.result.mediaCount} 个</span>}
        </div>
        {error && <p role="alert" className="recite-error">{error}</p>}
        <footer className="vocab-dialog-foot vocab-dialog-foot--stack">
          <button type="button" className="primary-button" onClick={() => startSession(step.result.deckId)}>立即试背 5 分钟</button>
          <button type="button" className="text-button" onClick={onClose}>留在词书页</button>
          <button type="button" className="vocab-danger-link" disabled={busy} onClick={() => void revoke()}>撤回本次导入</button>
        </footer>
      </>}

      {step.kind === 'revoked' && <>
        <p role="status">已撤回。这本词书没有进入你的学习记录。</p>
        <footer className="vocab-dialog-foot"><button type="button" className="primary-button" onClick={onClose}>完成</button></footer>
      </>}
    </div>
    {snack && <div className="vocab-snackbar" role="status">{snack}</div>}
  </div>;
}
