import { useEffect, useRef, useState, type DragEvent } from 'react';
import { Disclosure } from '../research';
import { DialogHost } from '../ui';
import { showUndoToast } from '../ui/UndoToast';
import {
  commitVocabImport, eraseVocabDeck, previewVocabImport, VOCAB_IMPORT_MAX_BYTES,
  type ImportCommitResult, type ImportPreview, type MemorizeDeckKind,
} from './api';
import { FormulaText } from './FormulaText';
import { alignMemorizeEntryKind, classifyMemorizeDeck, resolvedCardKind } from './session-model';

const STAGE_LINES = ['正在上传与读取文件…', '正在读取卡片…', '正在整理卡片和图片、音频…'];
const formatBytes = (bytes: number) =>
  bytes >= 1024 * 1024 ? `${(bytes / (1024 * 1024)).toFixed(1)} MB` : `${Math.max(1, Math.round(bytes / 1024))} KB`;
type Step =
  | { readonly kind: 'pick' }
  | { readonly kind: 'preview'; readonly preview: ImportPreview }
  | { readonly kind: 'done'; readonly result: ImportCommitResult; readonly warnings: readonly string[]; readonly isQa: boolean }
  | { readonly kind: 'revoked' };

export function AnkiImportDialog({
  onClose, onNavigate, onImported, initialFile,
}: {
  readonly onClose: () => void; readonly onNavigate?: ((href: string) => void) | undefined;
  readonly onImported: () => void; readonly initialFile?: File | undefined;
}) {
  const [step, setStep] = useState<Step>({ kind: 'pick' });
  const [file, setFile] = useState<File | null>(null);
  const [busy, setBusy] = useState(false);
  const [stage, setStage] = useState(0);
  const [error, setError] = useState('');
  const [dragging, setDragging] = useState(false);
  const [title, setTitle] = useState('');
  const [enabled, setEnabled] = useState(true);
  const [deckKind, setDeckKind] = useState<MemorizeDeckKind>('vocab');
  const inputRef = useRef<HTMLInputElement>(null);

  useEffect(() => {
    if (!busy) return;
    const timer = window.setInterval(() => setStage(v => Math.min(v + 1, STAGE_LINES.length - 1)), 1400);
    return () => window.clearInterval(timer);
  }, [busy]);
  useEffect(() => {
    if (initialFile) {
      setFile(initialFile);
      void analyze(initialFile);
    }
  }, []);

  async function runBusy(fn: () => Promise<void>, fallback: string) {
    setBusy(true);
    setError('');
    try {
      await fn();
    } catch (f) {
      setError(f instanceof Error && f.message ? f.message : fallback);
    } finally {
      setBusy(false);
    }
  }

  const analyze = (picked: File) => {
    setStage(0);
    return runBusy(async () => {
      const preview = await previewVocabImport(picked);
      setTitle(preview.deckName);
      setDeckKind(preview.deckKind === 'mixed' ? 'mixed' : classifyMemorizeDeck(preview.sample, preview.deckKind));
      setStep({ kind: 'preview', preview });
    }, '暂时无法识别这个文件。');
  };

  function pick(picked: File | null | undefined) {
    if (!picked) return;
    if (!/\.(apkg|tsv|csv|txt)$/i.test(picked.name)) {
      setError('支持 .apkg / .tsv / .csv / .txt 四种格式。');
      return;
    }
    if (picked.size > VOCAB_IMPORT_MAX_BYTES) {
      setError('文件超过 64MB 上限，请精简媒体或拆分牌组后再导入。');
      return;
    }
    setFile(picked);
    void analyze(picked);
  }

  const alignedSample = step.kind === 'preview'
    ? step.preview.sample.map(card => ({
      ...card,
      kind: alignMemorizeEntryKind(card.kind, deckKind)
        ?? resolvedCardKind({ ...card, origin: 'imported', mode: 'recognize' }, deckKind),
    }))
    : [];
  const previewKind = step.kind === 'preview'
    ? (deckKind === 'mixed' ? 'mixed' : classifyMemorizeDeck(alignedSample, deckKind))
    : 'vocab';
  const previewIsQa = previewKind !== 'vocab';
  const commit = () =>
    step.kind === 'preview' && !busy && runBusy(async () => {
      const result = await commitVocabImport({
        previewToken: step.preview.previewToken, title: title.trim() || step.preview.deckName, enabled,
        deckKind: previewKind,
      });
      setStep({ kind: 'done', result, warnings: step.preview.warnings, isQa: previewIsQa });
      onImported();
    }, '导入没有完成。请重试。');

  const revoke = () =>
    step.kind === 'done' && !busy && runBusy(async () => {
      await eraseVocabDeck(step.result.deckId, { expectedRev: 1 });
      setStep({ kind: 'revoked' });
      showUndoToast({ phase: 'success', message: '已撤回本次导入，卡片包与媒体已整包删除。', durationMs: 6000 });
      onImported();
    }, '撤回没有完成。请稍后重试。');

  const footer = step.kind === 'preview' ? (
    <>
      <button type="button" className="text-button" disabled={busy} onClick={() => { setStep({ kind: 'pick' }); setFile(null); }}>
        重新选择
      </button>
      <button type="button" className="primary-button" disabled={busy} onClick={() => void commit()}>
        {busy ? '正在导入…' : `确认导入 ${step.preview.counts.kept} 条`}
      </button>
    </>
  ) : step.kind === 'done' ? (
    <div className="vocab-dialog-foot--stack">
      <button
        type="button" className="primary-button"
        onClick={() => {
          const href = `/memorize/session?deck=${encodeURIComponent(step.result.deckId)}&from=/materials?tab=memorize`;
          if (onNavigate) onNavigate(href);
          else location.href = href;
          onClose();
        }}
      >
        {step.isQa ? '立即试刷一组' : '立即试背 5 分钟'}
      </button>
      <button type="button" className="text-button" onClick={onClose}>
        {step.isQa ? '留在记忆库' : '留在词书页'}
      </button>
      <button type="button" className="vocab-danger-link" disabled={busy} onClick={() => void revoke()}>
        撤回本次导入
      </button>
    </div>
  ) : step.kind === 'revoked' ? (
    <button type="button" className="primary-button" onClick={onClose}>完成</button>
  ) : undefined;

  return (
    <DialogHost open onClose={onClose} dismissible={!busy} title="导入词书 / 记忆卡" mobileMode="bottom-sheet" className="vocab-import-dialog" footer={footer}>
      {step.kind === 'pick' && (
        <>
          <div
            className="vocab-drop" data-dragging={dragging} role="button" tabIndex={0}
            onDragOver={e => { e.preventDefault(); setDragging(true); }}
            onDragLeave={() => setDragging(false)}
            onDrop={(e: DragEvent) => {
              e.preventDefault();
              setDragging(false);
              pick(e.dataTransfer.files?.[0]);
            }}
            onClick={() => inputRef.current?.click()}
            onKeyDown={e => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); inputRef.current?.click(); } }}
          >
            <strong>{file ? `${file.name}（${formatBytes(file.size)}）` : '把牌组或词表文件拖到这里'}</strong>
            <span>{file ? (busy ? '已选择，正在解析内容' : error ? '解析未完成，点击可重新选择文件' : '已选择文件') : '或点击选择文件'}</span>
            <small>支持 Anki 导出的 .apkg，以及 .tsv / .csv / .txt（单文件不超过 64MB）</small>
            <input
              ref={inputRef} type="file" accept=".apkg,.tsv,.csv,.txt" hidden
              onChange={e => { pick(e.target.files?.[0]); e.target.value = ''; }}
            />
          </div>
          {busy && <p role="status" className="vocab-stage-line">{STAGE_LINES[stage]}</p>}
          <p className="vocab-fineprint">导入后只保存在你这台设备的学习记录里；随时可以整包删除，删除后媒体和进度一并清除。</p>
        </>
      )}
      {step.kind === 'preview' && (
        <>
          <label className="field">
            <span>{previewIsQa ? '卡包名称' : '词书名称'}</span>
            <input value={title} onChange={e => setTitle(e.target.value)} maxLength={80} />
          </label>
          <div className="vocab-chips" role="note">
            <span className="m3-chip" data-tone={previewIsQa ? 'sage' : undefined}>
              {previewKind === 'mixed' ? '混合记忆卡' : previewKind === 'qa' ? '问答 / 概念卡' : '词汇卡'}
            </span>
            <span className="m3-chip">识别 {step.preview.counts.total} 条</span>
            <span className="m3-chip">保留 {step.preview.counts.kept} 条</span>
            {step.preview.counts.merged > 0 && <span className="m3-chip">合并重复 {step.preview.counts.merged} 条</span>}
            {step.preview.counts.skipped > 0 && <span className="m3-chip">跳过 {step.preview.counts.skipped} 条</span>}
            <span className="m3-chip">{step.preview.lang === 'mixed' ? '中英混合' : step.preview.lang === 'zh' ? '中文' : '英语'}</span>
          </div>
          {step.preview.warnings.length > 0 && (
            <ul className="vocab-warnings">
              {step.preview.warnings.slice(0, 4).map((w, at) => <li key={at}>{w}</li>)}
            </ul>
          )}
          <ul className="vocab-sample">
            {alignedSample.map((card, at) => (
              <li key={at} className="m3-card" data-card-kind={card.kind}>
                <strong lang={step.preview.lang}><FormulaText text={card.head} /></strong>
                <span><FormulaText text={card.gloss} /></span>
                {card.example && <small lang={step.preview.lang}><FormulaText text={card.example.slice(0, 80)} /></small>}
                {card.hasAudio && <em>含原声音频</em>}
              </li>
            ))}
          </ul>
          <label className="vocab-switch-row">
            <span>
              <strong>按问答卡回忆翻面</strong>
              <small>开启后按正面提问、背面完整揭晓与本人自评复习；关闭则按词卡辨认与语境填空</small>
            </span>
            <input
              type="checkbox" role="switch" checked={deckKind === 'qa'}
              onChange={e => setDeckKind(e.target.checked ? 'qa' : 'vocab')}
            />
          </label>
          <label className="vocab-switch-row">
            <span>
              <strong>加入每日复习</strong>
              <small>{previewIsQa ? '开启后每天自动排入到期的记忆卡；关闭则只在记忆库页手动开始' : '开启后每天自动排入到期的词；关闭则只在词书页手动开始'}</small>
            </span>
            <input type="checkbox" role="switch" checked={enabled} onChange={e => setEnabled(e.target.checked)} />
          </label>
          {step.preview.mapping && (
            <Disclosure
              title="查看字段识别结果"
              description={previewIsQa
                ? `当前：正面=${step.preview.mapping.head}，背面=${step.preview.mapping.gloss}`
                : `当前：词头=${step.preview.mapping.head}，释义=${step.preview.mapping.gloss}`}
            >
              <p className="vocab-fineprint">
                已根据卡片模板识别内容：{step.preview.mapping.head} → {previewIsQa ? '正面（问题）' : '词头'}，
                {step.preview.mapping.gloss} → {previewIsQa ? '背面（答案）' : '释义'}
                {step.preview.mapping.example ? `，${step.preview.mapping.example} → 例句` : ''}
                {step.preview.mapping.phonetic ? `，${step.preview.mapping.phonetic} → 音标` : ''}。若映射不对，请在 Anki 里调整牌组模板字段名后重新导出导入。
              </p>
            </Disclosure>
          )}
        </>
      )}
      {step.kind === 'done' && (
        <>
          <div className="vocab-chips" role="status">
            <span className="m3-chip" data-tone="sage">成功导入 {step.result.entryCount} 条</span>
            {step.result.merged > 0 && <span className="m3-chip">去重合并 {step.result.merged} 条</span>}
            {step.result.skipped > 0 && <span className="m3-chip" data-tone="amber">安全跳过 {step.result.skipped} 条</span>}
            {step.result.mediaCount > 0 && <span className="m3-chip">含媒体 {step.result.mediaCount} 个</span>}
          </div>
          {step.warnings.length > 0 && (
            <ul className="vocab-warnings">
              {step.warnings.slice(0, 4).map((w, at) => <li key={at}>{w}</li>)}
            </ul>
          )}
        </>
      )}
      {step.kind === 'revoked' && <p role="status">已撤回。本次导入没有进入你的学习记录。</p>}
      {error && <p role="alert" className="recite-error">{error}</p>}
    </DialogHost>
  );
}
