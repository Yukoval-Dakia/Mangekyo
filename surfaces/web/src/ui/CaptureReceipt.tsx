import { useEffect, useRef, useState } from 'react';
import { apiPost, formatLearnerError, requestId } from '../api';
import type { IntakeMetadata } from '../intake';
import { openDeskLens } from '../shell/desk-lens-events';
import { Button } from './Button';
import { Chip } from './Chip';
import { Banner } from './StateBlock';
import { StudyObjectPickerTrigger } from './StudyObjectPicker';
import { pollIntake } from '../intake-progress';

type Merge = {
  kind: 'merge_textbook'; label: string; autonomy: 'green_l1' | 'yellow_l2'; pageId: string | null; pageRev: number | null;
};
type Action = Merge | { kind: 'practice_focus' | 'link_concept_bundle' | 'companion_decompose'; label: string };
export type CaptureReceiptData =
  | { state: 'saved_only'; canUpgradeToLearning: boolean }
  | {
      state: 'learning'; fragmentKind: string; fragmentLabel: string; extractionPending: boolean;
      matchedConcept: { id: string | null; title: string; isNewTopic: boolean };
      linked: boolean; suggestedActions: readonly Action[];
    };
type MergeResult =
  | { pageId: string; undo_token: string }
  | { pageId: string; proposalId: string; blockId: string; before: string; addition: string };

export function CaptureReceipt({ initial, updated, dismiss, embedded, progress, onNavigate, sealedBox }: {
  progress: IntakeMetadata | undefined;
  initial: IntakeMetadata; updated: (next: IntakeMetadata) => void; dismiss: () => void; embedded: boolean;
  onNavigate?: ((href: string) => void) | undefined; sealedBox?: boolean;
}) {
  const [local, setMeta] = useState(initial);
  const managed = progress?.id === local.id;
  const meta = managed && progress.revision >= local.revision ? progress : local;
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [result, setResult] = useState<MergeResult>();
  const [message, setMessage] = useState('');
  const panel = useRef<HTMLDivElement>(null);
  const path = '/materials/' + encodeURIComponent(meta.id);
  const block = meta.blocks?.[0]?.id;
  const href = '/materials/saved/' + encodeURIComponent(meta.id);
  const failed = meta.extraction?.status === 'failed' && !meta.extraction.characterCount;
  const retained = failed && meta.extraction.method === 'learner' && meta.purposePreset === 'save_only';
  const receipt = sealedBox || meta.purposePreset === 'turn_only' ? undefined : meta.captureReceipt;
  const learning = receipt?.state === 'learning' ? receipt : undefined;
  const concept = learning?.matchedConcept;
  const original = [meta.learnerNote, meta.fullText].filter(Boolean).join('\n').trim();
  useEffect(() => { panel.current?.scrollIntoView?.({ block: 'nearest' }); }, [receipt?.state, result]);
  useEffect(() => {
    if (managed || !learning?.extractionPending) return;
    return pollIntake(meta.id, next => {
      if (next.revision >= meta.revision) setMeta(next);
    });
  }, [managed, meta.id, meta.revision, learning?.extractionPending]);

  async function run(action: () => Promise<void>) {
    if (busy) return;
    setBusy(true);
    setError('');
    try {
      await action();
    } catch (e) {
      setError(formatLearnerError(e, '暂时没能完成，原件已收好。'));
    } finally {
      setBusy(false);
    }
  }

  async function change(suffix: string, fields: object) {
    const next = await apiPost<IntakeMetadata>(path + suffix, { expectedRev: meta.revision, ...fields });
    const authorized = meta.kind === 'url' ? next.kind === 'url' && next.purposePreset === 'learning'
      : next.captureReceipt?.state === 'learning';
    if (next.id !== meta.id || !authorized) throw new Error('暂时无法确认学习用途。');
    setMeta(next);
    if (panel.current) updated(next);
  }
  const link = (conceptId: string | null) => run(() => change('/receipt-concept', { conceptId, title: concept?.title }));
  function perform(action: Action) {
    if (!concept || !learning) return;
    if (action.kind === 'link_concept_bundle') return void link(concept.id);
    if (action.kind === 'merge_textbook') {
      return void run(async () => {
        const merged = await apiPost<MergeResult>(path + '/receipt-textbook', {
          requestId: requestId(), expectedRev: meta.revision, conceptId: concept.id, pageId: action.pageId, pageRev: action.pageRev,
        });
        setResult(merged);
      });
    }
    const prompt = action.kind === 'companion_decompose' ? '请带我拆解这段原文。'
      : learning.fragmentKind === 'error_trace' ? '请带我从报错原文定位原因。' : '请陪我练这道题，先别告诉我答案。';
    if (!embedded) dismiss();
    openDeskLens('companion', {
      title: meta.title, conceptTitle: concept.title, conceptId: concept.id ?? undefined, prompt, anchorText: original.slice(0, 1000),
    });
  }

  function review(accept: boolean) {
    if (!result || !('proposalId' in result)) return;
    void run(async () => {
      await apiPost(`/textbooks/${result.pageId}/proposals/${result.proposalId}`, { blockIds: accept ? [result.blockId] : [] });
      setResult(undefined);
      setMessage(accept ? '已采纳，原段落保持不变。' : '已跳过，教材保持不变。');
    });
  }
  function undo() {
    if (!result || !('undo_token' in result)) return;
    void run(async () => {
      await apiPost(`/textbooks/${result.pageId}/undo`, { undo_token: result.undo_token });
      setResult(undefined);
      setMessage('已撤回，原件仍保存在材料库。');
    });
  }
  const actions = learning?.suggestedActions.slice(0, 2) ?? [];
  const merge = actions.find(a => a.kind === 'merge_textbook');
  return (
    <div ref={panel} className="m3-capture-receipt" data-state="synced" aria-live="polite" role="status">
      <strong>{meta.kind === 'url' ? '公开链接已保存，未读取网页'
        : failed && !retained ? '原件已保存，但未能自动识别出文字'
          : learning || meta.purposePreset === 'learning' ? '已收好，可以开始学习'
            : meta.purposePreset === 'turn_only' ? '已收好，仅本轮使用' : '已仅保存原件'}</strong>
      {failed && !retained && (
        <Banner tone="amber">
          {meta.extraction.method === 'vision' && '本机未识别出文字。'}
          可在材料详情查看原件，手动补充文字{meta.canRetryVision && '或重试识别'}。
        </Banner>
      )}
      <span className="m3-capture-receipt-copy">
        {meta.pageCount && meta.pageCount > 1 ? `${meta.pageCount} 页` : '1 份'}「{meta.title}」
        {meta.purposePreset === 'save_only' && '仅本人可回看，未交给教研团。'}
        {retained && '按你的选择，未安排文字识别。'}
        {meta.kind === 'url' && meta.purposePreset === 'learning' && '已允许学习使用，可在材料详情选择「读取链接」。'}
      </span>
      {meta.learnerNote && <span className="m3-capture-receipt-note">你的原话已存：{meta.learnerNote}</span>}
      {learning && concept && (
        <div className="m3-capture-landing" data-fragment={learning.fragmentKind}>
          <Chip tone="sage">{learning.fragmentLabel}</Chip>
          <StudyObjectPickerTrigger
            allowedKinds={['concept']} multiple={false} selected={[]} disabled={busy || !!result}
            label={`${learning.linked ? '已收进概念包' : concept.isNewTopic ? '暂归为新主题' : '已匹配到概念包'}「${concept.title}」 · 改挂`}
            title="改挂到概念包" onChange={items => { if (items[0]) void link(items[0].id); }}
          />
          {learning.extractionPending && <span className="m3-capture-hint">正在识别原件，收起后也会继续。</span>}
          {!failed && !learning.extractionPending && !original && <span className="m3-capture-hint">未识别出文字，可在材料详情补充原文。</span>}
          {merge && !result && !message && <span className="m3-capture-hint">
            {merge.autonomy === 'yellow_l2' ? '这一处有本人标记，先对比再决定。'
              : merge.pageId ? '追加到原段后，10 秒内可撤回。' : '将为这个主题新建一页，可撤回。'}
            {original.length > 2000 && '仅并入开头 2000 字。'}
          </span>}
        </div>
      )}
      {result && ('undo_token' in result
        ? <Banner tone="sage" action={<Button size="sm" disabled={busy} onClick={undo}>撤回</Button>}>已并入活教材。</Banner>
        : <div className="m3-capture-diff">
          <strong>待审 · 原段落保持不变</strong>
          <p>{result.before}</p>
          <ins>＋ {result.addition}</ins>
          <div className="m3-capture-receipt-actions">
            <Button size="sm" variant="text" disabled={busy} onClick={() => review(false)}>跳过</Button>
            <Button size="sm" disabled={busy} onClick={() => review(true)}>采纳新增段落</Button>
          </div>
        </div>)}
      {message && <span>{message}</span>}
      {error && <Banner tone="danger">{error}</Banner>}
      <div className="m3-capture-receipt-actions">
        {receipt?.state === 'saved_only' && receipt.canUpgradeToLearning && (
          <Button size="sm" variant="tonal" loading={busy} onClick={() => void run(() => change('/enable-learning', {}))}>
            {meta.kind === 'url' ? '允许学习使用' : '现在让教研团吸收'}
          </Button>
        )}
        {actions.map((action, index) => {
          if (action.kind === 'merge_textbook' && (result || message)) return null;
          if (action.kind === 'link_concept_bundle' && learning?.linked) return null;
          return <Button key={action.kind} size="sm" variant={index ? 'text' : 'tonal'} onClick={() => perform(action)}
            disabled={busy || (!original && action.kind !== 'link_concept_bundle')}>{action.label}</Button>;
        })}
        {!!meta.questionCards?.length &&
          <Button size="sm" href={href + '#intake-question-cards'} onNavigate={onNavigate}>开始作答</Button>}
        <Button size="sm" variant="tonal" href={block ? href + '#' + encodeURIComponent(block) : href}
          onNavigate={onNavigate}>查看材料</Button>
        <Button size="sm" variant="text" onClick={dismiss}>收好了</Button>
      </div>
    </div>
  );
}
