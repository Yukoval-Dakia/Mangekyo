import { memo, useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { ApiError, api, requestId, type Settings } from './api';
import { chatRoute } from './model-route';
import MathText from './math-text';
import { rememberRoom, roomPath, writeRoom } from './classroom-contract';
import { normalizeConceptTags } from './shared/safe-values';
import { Banner, Button, Chip, ConnectedGroup, FloatingToolbar, isImeComposing, type ConnectedOption } from './ui';

export type IntakeQuestionCardOption = { readonly label: string; readonly text: string };
export type IntakeQuestionCard = {
  readonly draftId: string; readonly index: number; readonly number: string;
  readonly kind: 'single_choice' | 'multiple_choice' | 'fill_blank' | 'short_answer' | 'calculation' | 'proof' | 'code' | 'other';
  readonly stem: string; readonly options: readonly IntakeQuestionCardOption[];
  readonly diagramCropRef?: { readonly page: number }; readonly diagramDescription?: string;
  readonly studentAnswer: { readonly status: 'present' | 'unclear' | 'absent'; readonly text: string | null; readonly note?: string; readonly learnerCorrected?: true };
  readonly redPenMark: { readonly verdict: 'correct' | 'wrong' | 'partial' | 'none' | 'unclear'; readonly marks: readonly string[]; readonly correction: string | null; readonly score: string | null };
  readonly sharedMaterial?: { readonly id?: string; readonly title?: string; readonly text: string };
  readonly parts?: readonly { readonly partId: string; readonly label: string; readonly prompt: string; readonly studentAnswer?: IntakeQuestionCard['studentAnswer']; readonly redInk?: IntakeQuestionCard['redPenMark'] }[];
  readonly isRedPenError: boolean;
  readonly historicalGrade?: { readonly verdict: 'correct' | 'incorrect'; readonly basis: 'confirmed-reference' | 'verified-question' };
  readonly referenceRev?: number; readonly unclearNotice: string | null;
  readonly conceptTags?: readonly string[]; readonly pageNumber?: number; readonly defaultSelected: boolean;
};

export type IntakeQuestionCardBundle = {
  readonly materialId: string; readonly materialRev: number; readonly intakeRev: number;
  readonly title: string; readonly questionCards: readonly IntakeQuestionCard[];
};

type WorkbookReceipt = { readonly kind: 'workbook'; readonly paperId: string; readonly href?: string };
type BankReceipt = { readonly kind: 'bank'; readonly savedCount: number; readonly skippedCount?: number; readonly questionIds: readonly string[]; readonly conceptIds?: readonly string[]; readonly createdConceptCount?: number; readonly linkedEdgeCount?: number };
type AnswerEdit = { readonly draftId: string; readonly partId?: string; readonly expectedRev: number; readonly text: string | null; readonly requestId: string };
type ActionKind = 'workbook' | 'bank' | 'classroom';
type StatusFilter = 'all' | 'red' | 'clarify';

const questionKindLabels = { single_choice: '单选', multiple_choice: '多选', fill_blank: '填空', short_answer: '简答', calculation: '计算', proof: '证明', code: '编程', other: '其他' } as const;
const verdictLabels = { wrong: '红笔错题', partial: '待订正', correct: '已做对', unclear: '待核对' } as const;
const maxConceptTags = 6;

const needsReview = (card: IntakeQuestionCard) => (card.historicalGrade ? card.historicalGrade.verdict === 'incorrect' : card.isRedPenError);
const isUncertainCard = (card: IntakeQuestionCard) => Boolean(card.unclearNotice) || card.studentAnswer.status === 'unclear' || card.redPenMark.verdict === 'unclear';
const failureMessage = (failure: unknown, fallback: string) => (failure instanceof ApiError && failure.message ? failure.message : fallback);
const compactPreview = (text: string) => text.replace(/\s+/g, ' ').trim().slice(0, 72);

function classroomTopic(title: string, cards: readonly IntakeQuestionCard[]) {
  const numbers = cards.map((c) => c.number).filter(Boolean).join('、');
  const source = `围绕「${title}」${numbers ? `的第 ${numbers} 题` : '的勾选题'}（共 ${cards.length} 题）上一节 10 分钟错题微课，拆解卡点与订正思路`;
  return source.length > 280 ? Array.from(source).slice(0, 280).join('') : source;
}

function OriginalAnswer({ answer, label, draftId, partId, revision, grade, onSave }: {
  answer?: IntakeQuestionCard['studentAnswer'] | undefined; label: string; draftId: string; partId?: string;
  revision: number; grade?: IntakeQuestionCard['historicalGrade']; onSave?: ((edit: AnswerEdit) => Promise<void>) | undefined;
}) {
  const [draft, setDraft] = useState<{ text: string; rev: number; key: string } | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  return (
    <div className="intake-student-answer">
      <strong>{label}</strong>
      {answer?.status === 'unclear' ? <span>字迹较模糊{answer.note ? ' · ' + answer.note : ''}</span> : answer?.text ? <MathText text={answer.text} /> : <span>未作答</span>}
      {grade ? <span role="status">{answer?.learnerCorrected ? '本人已更正 · ' : '按识别原答 · '}{grade.verdict === 'correct' ? '核验正确' : '核验错误'}</span>
        : answer?.learnerCorrected && <span>本人已更正 · 待核验</span>}
      {onSave && !draft && <Button variant="text" size="sm" onClick={() => { setError(''); setDraft({ text: answer?.text ?? '', rev: revision, key: requestId() }); }}>更正原答</Button>}
      {onSave && draft && (
        <form className="intake-correction" onSubmit={async (e) => {
          e.preventDefault(); setBusy(true); setError('');
          try { await onSave({ draftId, ...(partId === undefined ? {} : { partId }), expectedRev: draft.rev, text: draft.text.trim() || null, requestId: draft.key }); setDraft(null); }
          catch (f) { setError(failureMessage(f, '原答更正未能保存。你的编辑仍在。')); }
          finally { setBusy(false); }
        }}>
          <label>本人当时的作答<textarea value={draft.text} maxLength={8000} disabled={busy} onChange={(e) => setDraft({ ...draft, text: e.target.value, key: requestId() })} /></label>
          {error && <Banner tone="danger">{error}</Banner>}
          <div className="intake-correction-actions">
            <Button variant="filled" size="sm" type="submit" loading={busy}>保存原答</Button>
            <Button variant="text" size="sm" disabled={busy} onClick={() => { setDraft(null); setError(''); }}>取消</Button>
          </div>
        </form>
      )}
    </div>
  );
}

function AnswerReference({ revision, onSave }: { revision?: number | undefined; onSave: (value: string, request: string) => Promise<void> }) {
  const [edit, setEdit] = useState<{ value: string; request: string } | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  if (!edit) return <Button variant="text" size="sm" onClick={() => setEdit({ value: '', request: requestId() })}>{revision === undefined ? '登记参考答案' : '更正参考答案'}</Button>;
  return (
    <form className="intake-correction" onSubmit={async (e) => {
      e.preventDefault(); setBusy(true); setError('');
      try { await onSave(edit.value.trim(), edit.request); setEdit(null); }
      catch (f) { setError(failureMessage(f, '参考答案未保存。')); }
      finally { setBusy(false); }
    }}>
      <label>已核准的参考答案<input type="text" required maxLength={500} value={edit.value} disabled={busy} onChange={(e) => setEdit({ value: e.target.value, request: requestId() })} /></label>
      <p className="intake-hint">使用独立核对过的答案。选项题填字母，纯数字按数值核对，其他答案一致时可确认。</p>
      {error && <Banner tone="danger">{error}</Banner>}
      <div className="intake-correction-actions">
        <Button variant="filled" size="sm" type="submit" loading={busy} disabled={!edit.value.trim()}>核准并重判</Button>
        <Button variant="text" size="sm" disabled={busy} onClick={() => { setEdit(null); setError(''); }}>取消</Button>
      </div>
    </form>
  );
}

const QuestionCardRow = memo(function QuestionCardRow({
  card, isSelected, isExpanded, tags, pending, intakeRev, materialId, materialRev, bundleTitle,
  onToggleSelect, onToggleExpand, onSelectPage, onAddTag, onRemoveTag, onCorrectAnswer, onReloadBundle,
}: {
  card: IntakeQuestionCard; isSelected: boolean; isExpanded: boolean; tags: readonly string[]; pending: boolean;
  intakeRev: number; materialId: string; materialRev: number; bundleTitle: string;
  onToggleSelect: (draftId: string, checked: boolean) => void; onToggleExpand: (draftId: string) => void;
  onSelectPage?: ((page: number) => void) | undefined; onAddTag: (cardId: string, tag: string) => void;
  onRemoveTag: (cardId: string, tag: string) => void; onCorrectAnswer?: ((edit: AnswerEdit) => Promise<void>) | undefined;
  onReloadBundle: () => Promise<void>;
}) {
  const [editorOpen, setEditorOpen] = useState(false);
  const [tagDraft, setTagDraft] = useState('');
  const statusTone = isUncertainCard(card) ? 'amber' : needsReview(card) ? 'danger' : card.redPenMark.verdict === 'correct' ? 'sage' : 'neutral';
  const statusLabel = isUncertainCard(card) ? '需核对'
    : card.redPenMark.verdict !== 'none' ? (card.studentAnswer.learnerCorrected || card.historicalGrade ? '历史红笔' : verdictLabels[card.redPenMark.verdict])
      : questionKindLabels[card.kind];
  const commitTag = () => { const clean = tagDraft.trim(); if (!clean) return; onAddTag(card.draftId, clean); setTagDraft(''); };

  return (
    <li className={isSelected ? 'selected' : ''}>
      <header className="intake-card-head">
        <label className="intake-card-check">
          <input type="checkbox" checked={isSelected} aria-label={`选择第 ${card.number} 题`} onChange={(e) => onToggleSelect(card.draftId, e.target.checked)} />
        </label>
        <div className="intake-card-title">
          <strong>第 {card.number} 题</strong>
          <Chip tone={statusTone}>{statusLabel}</Chip>
          {card.pageNumber !== undefined && <Chip onClick={onSelectPage ? () => onSelectPage(card.pageNumber!) : undefined}>P{card.pageNumber}</Chip>}
        </div>
        <Button variant="text" size="sm" aria-expanded={isExpanded} onClick={() => onToggleExpand(card.draftId)}>{isExpanded ? '收起' : '核对详情'}</Button>
      </header>

      {!isExpanded ? (
        <button type="button" className="intake-card-compact-preview" onClick={() => onToggleExpand(card.draftId)}>
          <span>{compactPreview(card.stem) || '点击展开查看完整题干与作答'}</span>
        </button>
      ) : (
        <div className="intake-card-copy">
          {card.sharedMaterial && <aside className="intake-shared-material"><strong>{card.sharedMaterial.title ?? '共用材料'}</strong><MathText text={card.sharedMaterial.text} /></aside>}
          <MathText text={card.stem} />
          {card.diagramCropRef && <figure>
            <img src={`/api/papers/blind-drop/${encodeURIComponent(materialId)}/diagram/${encodeURIComponent(card.draftId)}`}
              alt={`第 ${card.number} 题原卷图式和手绘作答`} style={{ maxWidth: '100%' }} loading="lazy" />
            {card.diagramDescription && <figcaption>{card.diagramDescription}</figcaption>}
          </figure>}
          {card.parts?.map((part) => (
            <div key={part.partId} className="intake-card-part">
              <MathText text={`${part.label} ${part.prompt}`} />
              <OriginalAnswer label="小题原答" draftId={card.draftId} partId={part.partId} answer={part.studentAnswer} revision={intakeRev} onSave={pending ? undefined : onCorrectAnswer} />
              {part.redInk && (part.redInk.marks.length > 0 || part.redInk.correction || part.redInk.score) && (
                <p className="intake-red-pen-inline">
                  {part.studentAnswer?.learnerCorrected ? '历史红笔批改' : '批改'} {part.redInk.verdict === 'none' || part.studentAnswer?.learnerCorrected ? null : verdictLabels[part.redInk.verdict]} {part.redInk.score} <MathText text={[...part.redInk.marks, part.redInk.correction].filter(Boolean).join('；')} />
                </p>
              )}
            </div>
          ))}
          {card.options.length > 0 && (
            <ul className="intake-card-options">
              {card.options.map((option) => <li key={`${option.label}-${option.text}`}>{option.label && <strong>{option.label}.</strong>}<MathText text={option.text} /></li>)}
            </ul>
          )}
          {(!card.parts?.length || card.studentAnswer.status !== 'absent') && (
            <OriginalAnswer label="黑笔作答" draftId={card.draftId} answer={card.studentAnswer} revision={intakeRev} grade={card.historicalGrade} onSave={pending ? undefined : onCorrectAnswer} />
          )}
          {(card.redPenMark.correction !== null || card.redPenMark.marks.length > 0) && (
            <div className="intake-red-pen">
              <strong>红笔评语与订正{card.redPenMark.score ? ` · ${card.redPenMark.score}` : ''}</strong>
              {card.redPenMark.marks.map((mark) => <p key={mark}><MathText text={mark} /></p>)}
              {card.redPenMark.correction !== null && <MathText text={card.redPenMark.correction} />}
            </div>
          )}
          {card.unclearNotice && <Banner tone="amber"><MathText text={card.unclearNotice} /></Banner>}
          {card.historicalGrade?.verdict === 'correct' && card.redPenMark.verdict === 'wrong' && (
            <p className="intake-hint">原卷批注与核验结果不一致，已按{card.studentAnswer.learnerCorrected ? '更正后答案' : '当前原答'}核对为正确。</p>
          )}
          {onCorrectAnswer && !pending && card.historicalGrade?.basis !== 'verified-question' && !card.sharedMaterial && !card.parts?.length && ['single_choice', 'fill_blank', 'short_answer', 'calculation'].includes(card.kind) && (
            <AnswerReference revision={card.referenceRev} onSave={async (confirmedAnswer, req) => {
              const path = '/materials/' + encodeURIComponent(materialId);
              await api<BankReceipt>(path + '/confirm-drafts', {
                method: 'POST',
                body: {
                  requestId: req, mode: 'bank', confirmedByLearner: true, expectedMaterialRev: materialRev, expectedIntakeRev: intakeRev,
                  purpose: 'teaching', linkConcepts: tags.length > 0,
                  items: [{ draftId: card.draftId, title: (bundleTitle + ' 第 ' + card.number + ' 题').slice(0, 120), stem: card.stem, options: card.options, conceptTags: tags, confirmedAnswer, ...(card.referenceRev === undefined ? {} : { expectedReferenceRev: card.referenceRev }) }],
                },
              });
              await onReloadBundle();
            }} />
          )}
          <div className="intake-concept-tags" aria-label={`第 ${card.number} 题概念标签`}>
            {tags.length > 0 && (
              <ul>
                {tags.map((tag) => (
                  <li key={tag}><span>{tag}</span><button type="button" aria-label={`移除概念标签：${tag}`} onClick={(e) => { e.stopPropagation(); onRemoveTag(card.draftId, tag); }}>×</button></li>
                ))}
              </ul>
            )}
            {editorOpen && tags.length < maxConceptTags ? (
              <div className="intake-tag-editor">
                <input type="text" value={tagDraft} placeholder="输入概念名" aria-label={`添加第 ${card.number} 题概念`} onChange={(e) => setTagDraft(e.target.value)} onKeyDown={(e) => { if (isImeComposing(e)) return; if (e.key === 'Enter') { e.preventDefault(); commitTag(); } if (e.key === 'Escape') { setEditorOpen(false); setTagDraft(''); } }} />
                <Button variant="tonal" size="sm" disabled={!tagDraft.trim()} onClick={commitTag}>确认</Button>
                <Button variant="text" size="sm" onClick={() => { setEditorOpen(false); setTagDraft(''); }}>取消</Button>
              </div>
            ) : tags.length < maxConceptTags ? <button type="button" className="intake-add-concept" onClick={() => setEditorOpen(true)}>+ 概念标签</button>
              : <span className="intake-hint">最多 6 个概念标签</span>}
          </div>
        </div>
      )}
    </li>
  );
});

export function IntakeQuestionCards({ materialId, materialTitle, materialRev, extractionStatus, initialCards, settings, onNavigate, pageCount, onSelectPage, onCorrectAnswer }: {
  materialId: string; materialTitle: string; materialRev: number; extractionStatus?: string | undefined;
  initialCards: readonly IntakeQuestionCard[]; settings?: Settings | undefined; onNavigate?: ((href: string) => void) | undefined;
  pageCount?: number | null | undefined; onSelectPage?: ((page: number) => void) | undefined;
  onCorrectAnswer?: ((edit: AnswerEdit) => Promise<void>) | undefined;
}) {
  const [bundle, setBundle] = useState<IntakeQuestionCardBundle>(() => ({ materialId, materialRev, intakeRev: materialRev, title: materialTitle, questionCards: initialCards }));
  const [selected, setSelected] = useState<ReadonlySet<string>>(() => new Set(initialCards.filter(needsReview).map((c) => c.draftId)));
  const [expanded, setExpanded] = useState<ReadonlySet<string>>(() => new Set(initialCards.filter(isUncertainCard).map((c) => c.draftId)));
  const [loading, setLoading] = useState(false);
  const [action, setAction] = useState<ActionKind | null>(null);
  const [actionError, setActionError] = useState('');
  const [bankReceipt, setBankReceipt] = useState<BankReceipt | null>(null);
  const [conceptTags, setConceptTags] = useState<ReadonlyMap<string, readonly string[]>>(() => new Map(initialCards.map((c) => [c.draftId, normalizeConceptTags(c.conceptTags)])));
  const [linkConcepts, setLinkConcepts] = useState(true);
  const [statusFilter, setStatusFilter] = useState<StatusFilter>('all');
  const [pageFilter, setPageFilter] = useState<number | null>(null);

  const loadedKey = useRef<string | null>(null);
  const fetchedKey = useRef<string | null>(null);
  const manualChoicesRef = useRef<Map<string, boolean>>(new Map());
  const seenDraftIdsRef = useRef<Set<string>>(new Set(initialCards.map((c) => c.draftId)));
  const initialCardsRef = useRef(initialCards);
  initialCardsRef.current = initialCards;
  const initialCardsKey = useMemo(() => initialCards.map((c) => c.draftId).join('\n'), [initialCards]);

  const pending = extractionStatus === 'pending';
  const route = settings && chatRoute(settings, 'companion');
  const cards = bundle.questionCards;
  const cardsKey = useMemo(() => cards.map((c) => c.draftId).join('\n'), [cards]);
  const redPenErrors = useMemo(() => cards.filter(needsReview), [cards]);
  const uncertainCards = useMemo(() => cards.filter(isUncertainCard), [cards]);
  const chosen = useMemo(() => cards.filter((c) => selected.has(c.draftId)), [cards, selected]);
  const chosenRedPenErrors = useMemo(() => chosen.filter(needsReview), [chosen]);
  const cardPages = useMemo(() => [...new Set(cards.map((c) => c.pageNumber).filter((p): p is number => typeof p === 'number' && Number.isSafeInteger(p) && p > 0))].sort((a, b) => a - b), [cards]);
  const pageOptions = useMemo(() => ((typeof pageCount === 'number' && pageCount > 1 && cardPages.length > 0) || cardPages.length > 1 ? cardPages : []), [cardPages, pageCount]);
  const visibleCards = useMemo(() => cards.filter((c) => (statusFilter !== 'red' || needsReview(c)) && (statusFilter !== 'clarify' || isUncertainCard(c)) && (pageFilter === null || c.pageNumber === pageFilter)), [cards, statusFilter, pageFilter]);

  useEffect(() => {
    const key = `${materialId}:${materialRev}`;
    if (fetchedKey.current !== key) setBundle({ materialId, materialRev, intakeRev: materialRev, title: materialTitle, questionCards: initialCardsRef.current });
  }, [initialCardsKey, materialId, materialRev, materialTitle]);

  useEffect(() => {
    if (pending) return;
    const key = `${materialId}:${materialRev}`;
    if (loadedKey.current === key) return;
    loadedKey.current = key;
    const controller = new AbortController();
    let settled = false;
    setLoading(true);
    api<IntakeQuestionCardBundle>(`/materials/${encodeURIComponent(materialId)}/question-cards`, { signal: controller.signal, cache: 'no-store' })
      .then((value) => { if (!controller.signal.aborted && value.materialId === materialId) { settled = true; fetchedKey.current = key; setBundle(value); } })
      .catch(() => { if (!controller.signal.aborted) { settled = true; setBundle({ materialId, materialRev, intakeRev: materialRev, title: materialTitle, questionCards: initialCardsRef.current }); } })
      .finally(() => { if (!controller.signal.aborted) setLoading(false); });
    return () => { controller.abort(); if (!settled && loadedKey.current === key) loadedKey.current = null; };
  }, [materialId, materialRev, materialTitle, pending]);

  useEffect(() => {
    if (!cardsKey) return;
    setConceptTags((cur) => { const next = new Map<string, readonly string[]>(); for (const c of cards) next.set(c.draftId, normalizeConceptTags(cur.get(c.draftId) ?? c.conceptTags)); return next; });
    setSelected((cur) => {
      const ids = new Set(cardsKey.split('\n'));
      const next = new Set([...cur].filter((id) => ids.has(id)));
      for (const c of cards) {
        const manual = manualChoicesRef.current.get(c.draftId);
        if (c.historicalGrade?.verdict === 'correct') next.delete(c.draftId);
        else if (manual !== undefined) manual ? next.add(c.draftId) : next.delete(c.draftId);
        else if (!seenDraftIdsRef.current.has(c.draftId) && needsReview(c)) next.add(c.draftId);
      }
      return next;
    });
    setExpanded((cur) => {
      const ids = new Set(cardsKey.split('\n'));
      const next = new Set([...cur].filter((id) => ids.has(id)));
      for (const c of cards) if (!seenDraftIdsRef.current.has(c.draftId) && isUncertainCard(c)) next.add(c.draftId);
      return next;
    });
    for (const c of cards) seenDraftIdsRef.current.add(c.draftId);
    setBankReceipt(null);
  }, [cards, cardsKey]);

  useEffect(() => { if (pageFilter !== null && !pageOptions.includes(pageFilter)) setPageFilter(null); }, [pageFilter, pageOptions]);

  function updateSelection(cardsToSelect: readonly IntakeQuestionCard[]) {
    const chosenSet = new Set(cardsToSelect.map((c) => c.draftId));
    for (const c of cards) manualChoicesRef.current.set(c.draftId, chosenSet.has(c.draftId));
    setSelected(chosenSet); setBankReceipt(null);
  }
  const toggleSelection = useCallback((draftId: string, checked: boolean) => {
    manualChoicesRef.current.set(draftId, checked);
    setSelected((cur) => { const next = new Set(cur); checked ? next.add(draftId) : next.delete(draftId); return next; });
    setBankReceipt(null);
  }, []);
  const toggleExpand = useCallback((draftId: string) => {
    setExpanded((cur) => { const next = new Set(cur); next.has(draftId) ? next.delete(draftId) : next.add(draftId); return next; });
  }, []);
  const addConceptTag = useCallback((cardId: string, tag: string) => {
    setConceptTags((cur) => { const prev = cur.get(cardId) ?? []; return prev.length >= maxConceptTags ? cur : new Map(cur).set(cardId, normalizeConceptTags([...prev, tag])); });
    setBankReceipt(null);
  }, []);
  const removeConceptTag = useCallback((cardId: string, tag: string) => {
    setConceptTags((cur) => { const tags = cur.get(cardId); return tags ? new Map(cur).set(cardId, tags.filter((t) => t !== tag)) : cur; });
    setBankReceipt(null);
  }, []);
  const reloadBundle = useCallback(async () => {
    setBundle(await api<IntakeQuestionCardBundle>(`/materials/${encodeURIComponent(materialId)}/question-cards`, { cache: 'no-store' }));
  }, [materialId]);

  async function runAction(kind: ActionKind) {
    if (action || chosen.length === 0) return;
    setAction(kind); setActionError('');
    try {
      if (kind === 'workbook') {
        const receipt = await api<WorkbookReceipt>(`/materials/${encodeURIComponent(materialId)}/confirm-drafts`, {
          method: 'POST',
          body: { requestId: requestId(), mode: 'workbook', expectedIntakeRev: bundle.intakeRev, title: `${bundle.title || materialTitle} · ${chosen.every(needsReview) ? '错题微卷' : '拍卷回练'}`, items: chosen.map((c) => c.draftId) },
        });
        onNavigate?.(receipt.href || `/papers/${encodeURIComponent(receipt.paperId)}`);
        return;
      }
      if (kind === 'bank') {
        const receipt = await api<BankReceipt>(`/materials/${encodeURIComponent(materialId)}/confirm-drafts`, {
          method: 'POST',
          body: {
            requestId: requestId(), mode: 'bank', confirmedByLearner: true, expectedMaterialRev: bundle.materialRev ?? materialRev,
            expectedIntakeRev: bundle.intakeRev, purpose: 'storage', linkConcepts,
            items: chosen.map((c) => {
              const cardTags = normalizeConceptTags(conceptTags.get(c.draftId) ?? c.conceptTags);
              return {
                draftId: c.draftId, title: `${bundle.title || materialTitle} 第 ${c.number} 题`.slice(0, 120), stem: c.stem, sharedMaterial: c.sharedMaterial, parts: c.parts,
                ...(c.options.length > 0 ? { options: c.options.map((o) => ({ label: o.label, text: o.text })) } : {}),
                ...(linkConcepts && cardTags.length ? { conceptTags: cardTags } : {}),
              };
            }),
          },
        });
        setBankReceipt(receipt);
        return;
      }
      if (!route) { setActionError('还没有配置同伴教学账户。请先在「我」里完成模型设置，再回来开微课。'); return; }
      const room = await writeRoom({ path: '/classrooms', body: { requestId: requestId(), topic: classroomTopic(bundle.title || materialTitle, chosen), minutes: 10, route } });
      rememberRoom(room.id, classroomTopic(bundle.title || materialTitle, chosen));
      onNavigate?.(roomPath(room.id));
    } catch (failure) {
      setActionError(failureMessage(failure, kind === 'workbook' ? '错题微卷没有生成，请稍后重试。' : kind === 'bank' ? '题目没有收入题库，请稍后重试。' : '微课还没有创建，请稍后重试。'));
    } finally { setAction(null); }
  }

  if (cards.length === 0) return null;
  const allVisibleExpanded = visibleCards.length > 0 && visibleCards.every((c) => expanded.has(c.draftId));
  const statusOptions: ConnectedOption<StatusFilter>[] = [
    { value: 'all', label: '全部', badge: cards.length },
    ...(redPenErrors.length > 0 ? [{ value: 'red' as const, label: '待回练错题', badge: redPenErrors.length }] : []),
    ...(uncertainCards.length > 0 ? [{ value: 'clarify' as const, label: '需核对', badge: uncertainCards.length }] : []),
  ];

  return (
    <section className="intake-question-cards" id="intake-question-cards" aria-labelledby="intake-question-cards-title">
      <header className="intake-cards-head">
        <div>
          <h2 id="intake-question-cards-title">逐题核对卡</h2>
          <p>共 {cards.length} 题{redPenErrors.length > 0 && ` · ${redPenErrors.length} 道待回练错题`}{uncertainCards.length > 0 && ` · ${uncertainCards.length} 题存疑已展开`}{loading ? ' · 正在刷新' : ''}</p>
        </div>
        <div className="intake-cards-filters" role="group" aria-label="快捷操作">
          {redPenErrors.length > 0 && <Button variant="outlined" size="sm" onClick={() => updateSelection(redPenErrors)}>仅选错题 ({redPenErrors.length})</Button>}
          <Button variant="text" size="sm" onClick={() => updateSelection(visibleCards)}>全选</Button>
          <Button variant="text" size="sm" onClick={() => updateSelection([])}>清空</Button>
          <Button variant="text" size="sm" onClick={() => setExpanded(allVisibleExpanded ? new Set(cards.filter(isUncertainCard).map((c) => c.draftId)) : new Set(visibleCards.map((c) => c.draftId)))}>
            {allVisibleExpanded ? '仅展开存疑' : '全部展开'}
          </Button>
        </div>
      </header>

      <div className="intake-filter-bar">
        <ConnectedGroup size="sm" options={statusOptions} value={statusFilter} onChange={setStatusFilter} ariaLabel="按题目状态筛选" />
        {pageOptions.length > 0 && (
          <ConnectedGroup
            size="sm"
            options={[{ value: 'all', label: '全部页' }, ...pageOptions.map((p) => ({ value: String(p), label: `P${p}` }))]}
            value={pageFilter === null ? 'all' : String(pageFilter)}
            onChange={(val) => { if (val === 'all') setPageFilter(null); else { const p = Number(val); setPageFilter(p); onSelectPage?.(p); } }}
            ariaLabel="按页码筛选"
          />
        )}
      </div>

      {visibleCards.length === 0 ? (
        <div className="intake-filter-empty">
          <p role="status">当前筛选下暂无题目，已勾选的题目与概念标签都保留着。</p>
          <Button variant="text" size="sm" onClick={() => { setStatusFilter('all'); setPageFilter(null); }}>查看全部题目</Button>
        </div>
      ) : (
        <ul className="intake-cards-list">
          {visibleCards.map((card) => (
            <QuestionCardRow
              key={card.draftId} card={card} isSelected={selected.has(card.draftId)} isExpanded={expanded.has(card.draftId)}
              tags={normalizeConceptTags(conceptTags.get(card.draftId) ?? card.conceptTags)} pending={pending}
              intakeRev={bundle.intakeRev} materialId={materialId} materialRev={bundle.materialRev} bundleTitle={bundle.title || materialTitle}
              onToggleSelect={toggleSelection} onToggleExpand={toggleExpand} onSelectPage={onSelectPage}
              onAddTag={addConceptTag} onRemoveTag={removeConceptTag} onCorrectAnswer={onCorrectAnswer} onReloadBundle={reloadBundle}
            />
          ))}
        </ul>
      )}

      <footer className="intake-cards-footer">
        <label className="intake-link-concepts">
          <input type="checkbox" checked={linkConcepts} onChange={(e) => { setLinkConcepts(e.target.checked); setBankReceipt(null); }} />
          收入题库时同时归入知识图谱
        </label>
        {actionError && <Banner tone="danger" action={!route ? <Button variant="text" size="sm" href="/me?section=models" onNavigate={onNavigate}>前往模型设置</Button> : undefined}>{actionError}</Banner>}
        {bankReceipt && (
          <Banner tone="sage" action={<>{bankReceipt.conceptIds?.length ? <Button variant="filled" size="sm" href="/materials?tab=graph" onNavigate={onNavigate}>去知识图谱看看</Button> : null}<Button variant="text" size="sm" href="/materials?tab=bank" onNavigate={onNavigate}>前往题库查看</Button></>}>
            {bankReceipt.conceptIds?.length
              ? `已收进题库 ${bankReceipt.savedCount} 题${bankReceipt.skippedCount ? `（跳过已收录 ${bankReceipt.skippedCount} 题）` : ''}，并点亮 ${bankReceipt.conceptIds.length} 个知识图谱节点${bankReceipt.createdConceptCount ? `（含 ${bankReceipt.createdConceptCount} 个新节点）` : ''}。`
              : `已收入正式题库 ${bankReceipt.savedCount} 题${bankReceipt.skippedCount ? `，跳过已收录 ${bankReceipt.skippedCount} 题` : ''}。`}
          </Banner>
        )}
        <FloatingToolbar ariaLabel="逐题核对操作栏" className="intake-floating-actions">
          <span className="intake-selection-count tnum" aria-live="polite">
            已选 {chosen.length}/{cards.length} 题{chosenRedPenErrors.length > 0 && `（${chosenRedPenErrors.length} 错题）`}
          </span>
          <Button variant="filled" size="sm" loading={action === 'workbook'} disabled={action !== null || chosen.length === 0} onClick={() => void runAction('workbook')}>
            {chosen.length > 0 && chosen.every(needsReview) ? '生成错题微卷' : '生成所选微卷'}
          </Button>
          <Button variant="tonal" size="sm" loading={action === 'bank'} disabled={action !== null || chosen.length === 0} onClick={() => void runAction('bank')}>收进题库</Button>
          <Button variant="text" size="sm" loading={action === 'classroom'} disabled={action !== null || chosen.length === 0} onClick={() => void runAction('classroom')}>开微课</Button>
        </FloatingToolbar>
      </footer>
    </section>
  );
}
