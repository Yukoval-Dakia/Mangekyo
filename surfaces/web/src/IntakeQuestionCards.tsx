import { useEffect, useRef, useState, type FormEvent, type ReactNode } from 'react';
import { ApiError, api, requestId, type Settings } from './api';
import { rememberRoom, roomPath, writeRoom } from './classroom-contract';
import type { IntakeQuestionCard } from './intake';
import type { AnswerEdit } from './original-answer';
import MathText, { MathLabel } from './math-text';
import { chatRoute } from './model-route';
import { normalizeConceptTags } from './shared/safe-values';
import { Banner, Button, Chip, ConnectedGroup, FloatingToolbar, isImeComposing, type ConnectedOption } from './ui';

export type { IntakeQuestionCard };

type Bundle = {
  readonly materialId: string; readonly materialRev: number; readonly intakeRev: number;
  readonly title: string; readonly questionCards: readonly IntakeQuestionCard[];
};
type BankReceipt = {
  readonly kind: 'bank'; readonly savedCount: number; readonly skippedCount?: number;
  readonly questionIds: readonly string[]; readonly conceptIds?: readonly string[]; readonly createdConceptCount?: number;
};

const KIND_LABELS = {
  single_choice: '单选', multiple_choice: '多选', fill_blank: '填空', short_answer: '简答',
  calculation: '计算', proof: '证明', code: '编程', other: '其他',
} as const;
const VERDICT_LABELS = { wrong: '红笔错题', partial: '待订正', correct: '已做对', unclear: '待核对' } as const;
const ACTION_ERRORS = {
  workbook: '错题微卷没有生成，请稍后重试。', bank: '题目没有收入题库，请稍后重试。', classroom: '微课还没有创建，请稍后重试。',
} as const;
const CONFIRMABLE_KINDS = new Set(['single_choice', 'fill_blank', 'short_answer', 'calculation']);

const needsReview = (c: IntakeQuestionCard) => (c.historicalGrade ? c.historicalGrade.verdict === 'incorrect' : c.isRedPenError);
const isUncertain = (c: IntakeQuestionCard) =>
  Boolean(c.unclearNotice) || c.studentAnswer.status === 'unclear' || c.redPenMark.verdict === 'unclear';
const failureMessage = (f: unknown, fallback: string) => (f instanceof ApiError && f.message ? f.message : fallback);
const classroomTopic = (title: string, cards: readonly IntakeQuestionCard[]) => {
  const nums = cards.map(c => c.number).filter(Boolean).join('、');
  const text = `围绕「${title}」${nums ? `的第 ${nums} 题` : '的勾选题'}（共 ${cards.length} 题）上一节 10 分钟错题微课，拆解卡点与订正思路`;
  return Array.from(text).slice(0, 280).join('');
};

function formatBankReceipt(r: BankReceipt): string {
  const skipped = r.skippedCount ? `跳过已收录 ${r.skippedCount} 题` : '';
  if (r.conceptIds?.length) {
    const created = r.createdConceptCount ? `（含 ${r.createdConceptCount} 个新节点）` : '';
    return `已收进题库 ${r.savedCount} 题${skipped ? `（${skipped}）` : ''}，并点亮 ${r.conceptIds.length} 个知识图谱节点${created}。`;
  }
  return `已收入正式题库 ${r.savedCount} 题${skipped ? `，${skipped}` : ''}。`;
}

function InlineEditForm(props: {
  trigger: string; label: string; submitLabel: string; initial: string;
  multiline?: boolean; required?: boolean; maxLength: number; hint?: string;
  fallbackError: string; onSubmit: (value: string, reqId: string) => Promise<void>;
}) {
  const [draft, setDraft] = useState<{ text: string; key: string } | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  if (!draft) {
    return (
      <Button variant="text" size="sm" onClick={() => { setError(''); setDraft({ text: props.initial, key: requestId() }); }}>
        {props.trigger}
      </Button>
    );
  }
  const inputProps = {
    value: draft.text, maxLength: props.maxLength, disabled: busy,
    onChange: (e: { target: { value: string } }) => setDraft({ text: e.target.value, key: requestId() }),
  };
  async function handleSubmit(e: FormEvent) {
    e.preventDefault();
    setBusy(true);
    setError('');
    try {
      await props.onSubmit(draft!.text.trim(), draft!.key);
      setDraft(null);
    } catch (f) {
      if (f instanceof ApiError && f.code === 'intake_concept_conflict') {
        setError(f.message + '。参考答案已保留在输入框。请移除下方冲突标签，或改为已授权的概念后重新核准。');
        setDraft(current => current && { ...current, key: requestId() });
      } else setError(failureMessage(f, props.fallbackError));
    } finally { setBusy(false); }
  }
  return (
    <form className="intake-correction" onSubmit={e => void handleSubmit(e)}>
      <label className="field">
        {props.label}
        {props.multiline ? <textarea {...inputProps} /> : <input type="text" required={props.required} {...inputProps} />}
      </label>
      {props.hint && <p className="intake-hint">{props.hint}</p>}
      {error && <Banner tone="danger">{error}</Banner>}
      <div className="intake-correction-actions">
        <Button variant="filled" size="sm" type="submit" loading={busy} disabled={props.required && !draft.text.trim()}>
          {props.submitLabel}
        </Button>
        <Button variant="text" size="sm" disabled={busy} onClick={() => { setDraft(null); setError(''); }}>取消</Button>
      </div>
    </form>
  );
}

function OriginalAnswer({ answer, label, draftId, partId, revision, grade, onSave }: {
  answer?: IntakeQuestionCard['studentAnswer'] | undefined; label: string; draftId: string;
  partId?: string | undefined; revision: number; grade?: IntakeQuestionCard['historicalGrade'] | undefined;
  onSave?: ((edit: AnswerEdit) => Promise<void>) | undefined;
}) {
  return (
    <div className="intake-student-answer">
      <strong>{label}</strong>
      {answer?.status === 'unclear' ? <span>字迹较模糊{answer.note ? ' · ' + answer.note : ''}</span>
        : answer?.text ? <MathText text={answer.text} /> : <span>未作答</span>}
      {grade ? (
        <span role="status">
          {answer?.learnerCorrected ? '本人已更正 · ' : '按识别原答 · '}{grade.verdict === 'correct' ? '核验正确' : '核验错误'}
        </span>
      ) : answer?.learnerCorrected && <span>本人已更正 · 待核验</span>}
      {onSave && (
        <InlineEditForm
          trigger="更正原答" label="本人当时的作答" submitLabel="保存原答" initial={answer?.text ?? ''}
          multiline maxLength={8000} fallbackError="原答更正未能保存。你的编辑仍在。"
          onSubmit={(value, key) =>
            onSave({ draftId, ...(partId === undefined ? {} : { partId }), expectedRev: revision, text: value || null, requestId: key })
          }
        />
      )}
    </div>
  );
}

export function IntakeQuestionCards({
  materialId, materialTitle, materialRev, extractionStatus, initialCards,
  settings, onNavigate, pageCount, onSelectPage, onCorrectAnswer,
}: {
  materialId: string; materialTitle: string; materialRev: number;
  extractionStatus?: string | undefined; initialCards: readonly IntakeQuestionCard[];
  settings?: Settings | undefined; onNavigate?: ((href: string) => void) | undefined;
  pageCount?: number | null | undefined; onSelectPage?: ((page: number) => void) | undefined;
  onCorrectAnswer?: ((edit: AnswerEdit) => Promise<void>) | undefined;
}) {
  const initialRef = useRef(initialCards);
  initialRef.current = initialCards;
  const makeFallback = (questionCards = initialRef.current): Bundle => ({
    materialId, materialRev, intakeRev: materialRev, title: materialTitle, questionCards,
  });
  const [bundle, setBundle] = useState<Bundle>(() => makeFallback(initialCards));
  const [selMap, setSelMap] = useState<Record<string, boolean>>({});
  const [reviewed, setReviewed] = useState<ReadonlySet<string>>(() => new Set());
  const [expMap, setExpMap] = useState<Record<string, boolean>>({});
  const [tagMap, setTagMap] = useState<Record<string, readonly string[]>>({});
  const [tagEditor, setTagEditor] = useState<{ id: string; text: string } | null>(null);
  const [loading, setLoading] = useState(false);
  const [action, setAction] = useState<'workbook' | 'bank' | 'classroom' | null>(null);
  const [actionError, setActionError] = useState('');
  const [bankReceipt, setBankReceipt] = useState<BankReceipt | null>(null);
  const [linkConcepts, setLinkConcepts] = useState(true);
  const [statusFilter, setStatusFilter] = useState<'all' | 'red' | 'clarify'>('all');
  const [pageFilter, setPageFilter] = useState<number | null>(null);
  const fetchedKey = useRef<string | null>(null);

  const pending = extractionStatus === 'pending';
  const route = settings && chatRoute(settings, 'companion');
  const cards = bundle.questionCards;
  const title = bundle.title || materialTitle;
  const basePath = `/materials/${encodeURIComponent(materialId)}`;
  const cardTitle = (c: IntakeQuestionCard) => `${title} 第 ${c.number} 题`.slice(0, 120);
  const isSelected = (c: IntakeQuestionCard) =>
    c.historicalGrade?.verdict === 'correct' ? false : (selMap[c.draftId] ?? needsReview(c));
  const isExpanded = (c: IntakeQuestionCard) => expMap[c.draftId] ?? isUncertain(c);
  const tagsOf = (c: IntakeQuestionCard) => tagMap[c.draftId] ?? normalizeConceptTags(c.conceptTags);
  const redPenErrors = cards.filter(needsReview);
  const uncertainCards = cards.filter(isUncertain);
  const chosen = cards.filter(isSelected);
  const reviewKey = (card: IntakeQuestionCard) =>
    JSON.stringify([bundle.materialId, bundle.materialRev ?? materialRev, bundle.intakeRev, card.draftId]);
  const missingReview = (card: IntakeQuestionCard) => isUncertain(card) && !reviewed.has(reviewKey(card));
  const reviewFields = (card: IntakeQuestionCard) =>
    isUncertain(card) && reviewed.has(reviewKey(card)) ? { clarificationConfirmed: true } : {};
  const pendingReviews = chosen.filter(c => !c.bankIneligible && missingReview(c)).length;
  const ineligible = chosen.filter(c => c.bankIneligible).length;
  const blockSelection = Boolean(ineligible || pendingReviews || pending || loading || bundle.materialId !== materialId);
  const actionDisabled = (kind: 'workbook' | 'bank' | 'classroom') =>
    action !== null || !chosen.length || (kind !== 'classroom' && blockSelection);
  const cardPages = [...new Set(
    cards.map(c => c.pageNumber).filter((p): p is number => typeof p === 'number' && Number.isSafeInteger(p) && p > 0),
  )].sort((a, b) => a - b);
  const pageOptions = (typeof pageCount === 'number' && pageCount > 1 && cardPages.length > 0) || cardPages.length > 1
    ? cardPages : [];
  const visibleCards = cards.filter(
    c => (statusFilter !== 'red' || needsReview(c)) &&
      (statusFilter !== 'clarify' || isUncertain(c)) &&
      (pageFilter === null || c.pageNumber === pageFilter),
  );

  useEffect(() => {
    const key = `${materialId}:${materialRev}`;
    if (pending) { if (fetchedKey.current !== key) setBundle(makeFallback()); return; }
    const ctrl = new AbortController();
    setLoading(true);
    api<Bundle>(`${basePath}/question-cards`, { signal: ctrl.signal, cache: 'no-store' })
      .then(v => {
        if (ctrl.signal.aborted || v.materialId !== materialId) return;
        fetchedKey.current = key;
        setBundle(v);
        setBankReceipt(null);
      })
      .catch(() => { if (!ctrl.signal.aborted) setBundle(makeFallback()); })
      .finally(() => { if (!ctrl.signal.aborted) setLoading(false); });
    return () => ctrl.abort();
  }, [basePath, materialId, materialRev, materialTitle, pending, initialCards.map(c => c.draftId).join('\n')]);

  useEffect(() => {
    if (pageFilter !== null && !pageOptions.includes(pageFilter)) setPageFilter(null);
  }, [pageFilter, pageOptions.join(',')]);

  const setSelectionList = (list: readonly IntakeQuestionCard[]) => {
    const ids = new Set(list.map(c => c.draftId));
    setSelMap(Object.fromEntries(cards.map(c => [c.draftId, ids.has(c.draftId)])));
    setBankReceipt(null);
  };
  const editTag = (card: IntakeQuestionCard, fn: (tags: readonly string[]) => readonly string[]) => {
    setTagMap(cur => ({ ...cur, [card.draftId]: fn(cur[card.draftId] ?? normalizeConceptTags(card.conceptTags)) }));
    setBankReceipt(null);
  };
  const commitTag = (card: IntakeQuestionCard) => {
    const clean = tagEditor?.text.trim();
    if (!clean) return;
    editTag(card, prev => (prev.length >= 6 ? prev : normalizeConceptTags([...prev, clean])));
    setTagEditor({ id: card.draftId, text: '' });
  };
  const confirmBank = (items: readonly unknown[], purpose: 'storage' | 'teaching', link: boolean, req = requestId()) =>
    api<BankReceipt>(`${basePath}/confirm-drafts`, {
      method: 'POST',
      body: {
        requestId: req, mode: 'bank', confirmedByLearner: true,
        expectedMaterialRev: bundle.materialRev ?? materialRev, expectedIntakeRev: bundle.intakeRev,
        purpose, linkConcepts: link, items,
      },
    });

  async function runAction(kind: 'workbook' | 'bank' | 'classroom') {
    if (actionDisabled(kind)) return;
    setAction(kind);
    setActionError('');
    try {
      if (kind === 'workbook') {
        const r = await api<{ paperId: string; href?: string }>(`${basePath}/confirm-drafts`, {
          method: 'POST',
          body: {
            requestId: requestId(), mode: 'workbook', expectedIntakeRev: bundle.intakeRev,
            expectedMaterialRev: bundle.materialRev ?? materialRev,
            title: `${title} · ${chosen.every(needsReview) ? '错题微卷' : '拍卷回练'}`,
            items: chosen.map(c => ({ draftId: c.draftId, ...reviewFields(c) })),
          },
        });
        onNavigate?.(r.href || `/papers/${encodeURIComponent(r.paperId)}`);
      } else if (kind === 'bank') {
        const items = chosen.map(c => {
          const tags = tagsOf(c);
          return {
            draftId: c.draftId, title: cardTitle(c), stem: c.stem, sharedMaterial: c.sharedMaterial, parts: c.parts,
            ...reviewFields(c),
            ...(c.options.length ? { options: c.options.map(o => ({ label: o.label, text: o.text })) } : {}),
            ...(linkConcepts && tags.length ? { conceptTags: tags } : {}),
          };
        });
        setBankReceipt(await confirmBank(items, 'storage', linkConcepts));
      } else {
        if (!route) { setActionError('还没有配置同伴教学账户。请先在「我」里完成模型设置，再回来开微课。'); return; }
        const topic = classroomTopic(title, chosen);
        const room = await writeRoom({ path: '/classrooms', body: { requestId: requestId(), topic, minutes: 10, route } });
        rememberRoom(room.id, topic);
        onNavigate?.(roomPath(room.id));
      }
    } catch (f) { setActionError(failureMessage(f, ACTION_ERRORS[kind])); } finally { setAction(null); }
  }

  if (!cards.length) return null;
  const allExpanded = visibleCards.length > 0 && visibleCards.every(isExpanded);
  const chosenErrors = chosen.filter(needsReview).length;
  const statusOptions: ConnectedOption<'all' | 'red' | 'clarify'>[] = [
    { value: 'all', label: '全部', badge: cards.length },
    ...(redPenErrors.length ? [{ value: 'red' as const, label: '待回练错题', badge: redPenErrors.length }] : []),
    ...(uncertainCards.length ? [{ value: 'clarify' as const, label: '需核对', badge: uncertainCards.length }] : []),
  ];
  const toolbarButtons: readonly ['workbook' | 'bank' | 'classroom', 'filled' | 'tonal' | 'text', ReactNode][] = [
    ['workbook', 'filled', chosen.length > 0 && chosen.every(needsReview) ? '生成错题微卷' : '生成所选微卷'],
    ['bank', 'tonal', '收进题库'],
    ['classroom', 'text', '开微课'],
  ];

  return (
    <section className="intake-question-cards" id="intake-question-cards" aria-labelledby="intake-question-cards-title">
      <header className="intake-cards-head">
        <div>
          <h2 id="intake-question-cards-title">逐题核对卡</h2>
          <p>
            共 {cards.length} 题{redPenErrors.length > 0 && ` · ${redPenErrors.length} 道待回练错题`}
            {uncertainCards.length > 0 && ` · ${uncertainCards.length} 题存疑已展开`}{loading ? ' · 正在刷新' : ''}
          </p>
        </div>
        <div className="intake-cards-filters" role="group" aria-label="快捷操作">
          {redPenErrors.length > 0 && (
            <Button variant="outlined" size="sm" onClick={() => setSelectionList(redPenErrors)}>仅选错题 ({redPenErrors.length})</Button>
          )}
          <Button variant="text" size="sm" onClick={() => setSelectionList(visibleCards)}>全选</Button>
          <Button variant="text" size="sm" onClick={() => setSelectionList([])}>清空</Button>
          <Button variant="text" size="sm"
            onClick={() => setExpMap(Object.fromEntries(visibleCards.map(c => [c.draftId, allExpanded ? isUncertain(c) : true])))}>
            {allExpanded ? '仅展开存疑' : '全部展开'}
          </Button>
        </div>
      </header>
      <div className="intake-filter-bar">
        <ConnectedGroup size="sm" options={statusOptions} value={statusFilter} onChange={setStatusFilter} ariaLabel="按题目状态筛选" />
        {pageOptions.length > 0 && (
          <ConnectedGroup
            size="sm" ariaLabel="按页码筛选"
            options={[{ value: 'all', label: '全部页' }, ...pageOptions.map(p => ({ value: String(p), label: `P${p}` }))]}
            value={pageFilter === null ? 'all' : String(pageFilter)}
            onChange={val => {
              if (val === 'all') { setPageFilter(null); return; }
              const p = Number(val);
              setPageFilter(p);
              onSelectPage?.(p);
            }}
          />
        )}
      </div>
      {!visibleCards.length ? (
        <div className="m3-state intake-filter-empty">
          <p role="status">当前筛选下暂无题目，已勾选的题目与概念标签都保留着。</p>
          <Button variant="text" size="sm" onClick={() => { setStatusFilter('all'); setPageFilter(null); }}>查看全部题目</Button>
        </div>
      ) : (
        <ul className="intake-cards-list">
          {visibleCards.map(card => {
            const selected = isSelected(card);
            const expanded = isExpanded(card);
            const tags = tagsOf(card);
            const uncertain = isUncertain(card);
            const tone = uncertain ? 'amber' : needsReview(card) ? 'danger'
              : card.redPenMark.verdict === 'correct' ? 'sage' : 'neutral';
            const badge = uncertain ? '需核对'
              : card.redPenMark.verdict !== 'none'
                ? (card.studentAnswer.learnerCorrected || card.historicalGrade ? '历史红笔' : VERDICT_LABELS[card.redPenMark.verdict])
                : KIND_LABELS[card.kind];
            const canConfirmRef = Boolean(
              onCorrectAnswer && !pending && !loading && bundle.materialId === materialId &&
              card.historicalGrade?.basis !== 'verified-question' &&
              !card.sharedMaterial && !card.parts?.length && CONFIRMABLE_KINDS.has(card.kind),
            );
            const preview = card.stem.replace(/\s+/g, ' ').trim();
            return (
              <li key={card.draftId} className={`m3-card intake-card-item${selected ? ' selected' : ''}`}>
                <header className="intake-card-head">
                  <label className="intake-card-check">
                    <input type="checkbox" checked={selected} aria-label={`选择第 ${card.number} 题`}
                      onChange={e => { setSelMap(cur => ({ ...cur, [card.draftId]: e.target.checked })); setBankReceipt(null); }} />
                  </label>
                  <div className="intake-card-title">
                    <strong>第 {card.number} 题</strong>
                    <Chip tone={tone}>{badge}</Chip>
                    {card.pageNumber !== undefined && (
                      <Chip onClick={onSelectPage ? () => onSelectPage(card.pageNumber!) : undefined}>P{card.pageNumber}</Chip>
                    )}
                  </div>
                  <Button variant="text" size="sm" aria-expanded={expanded}
                    onClick={() => setExpMap(cur => ({ ...cur, [card.draftId]: !expanded }))}>
                    {expanded ? '收起' : '核对详情'}
                  </Button>
                </header>
                {!expanded ? (
                  <button type="button" className="intake-card-compact-preview"
                    onClick={() => setExpMap(cur => ({ ...cur, [card.draftId]: true }))}>
                    <span>{preview ? <MathLabel text={preview} /> : '点击展开查看完整题干与作答'}</span>
                  </button>
                ) : (
                  <div className="intake-card-copy">
                    {card.sharedMaterial && (
                      <aside className="intake-shared-material">
                        <strong>{card.sharedMaterial.title ?? '共用材料'}</strong><MathText text={card.sharedMaterial.text} />
                      </aside>
                    )}
                    <MathText text={card.stem} />
                    {card.diagramCropRef && (
                      <figure>
                        <img
                          src={`/api/papers/blind-drop/${encodeURIComponent(materialId)}/diagram/${encodeURIComponent(card.draftId)}`}
                          alt={`第 ${card.number} 题原卷图式和手绘作答`} style={{ maxWidth: '100%' }} loading="lazy"
                        />
                        {card.diagramDescription && <figcaption>{card.diagramDescription}</figcaption>}
                      </figure>
                    )}
                    {card.corrections?.map(({ before, after, partId, learnerCorrected }, index) => (
                      <p key={index}>
                        {partId && `小题 ${partId} · `}{learnerCorrected ? '本人更正' : '纸面手改'}
                        {' '}{before ?? '—'} → {after ?? '—'}
                      </p>
                    ))}
                    {card.parts?.map(part => (
                      <div key={part.partId} className="intake-card-part">
                        <MathText text={`${part.label} ${part.prompt}`} />
                        <OriginalAnswer label="小题原答" draftId={card.draftId} partId={part.partId} answer={part.studentAnswer}
                          revision={bundle.intakeRev} onSave={pending ? undefined : onCorrectAnswer} />
                        {part.redInk && (part.redInk.marks.length > 0 || part.redInk.correction || part.redInk.score) && (
                          <p className="intake-red-pen-inline">
                            {part.studentAnswer?.learnerCorrected ? '历史红笔批改' : '批改'}{' '}
                            {part.redInk.verdict === 'none' || part.studentAnswer?.learnerCorrected
                              ? null : VERDICT_LABELS[part.redInk.verdict]}{' '}
                            {part.redInk.score}{' '}
                            <MathText text={[...part.redInk.marks, part.redInk.correction].filter(Boolean).join('；')} />
                          </p>
                        )}
                      </div>
                    ))}
                    {card.options.length > 0 && (
                      <ul className="intake-card-options">
                        {card.options.map(o => (
                          <li key={`${o.label}-${o.text}`}>{o.label && <strong>{o.label}.</strong>}<MathText text={o.text} /></li>
                        ))}
                      </ul>
                    )}
                    {(!card.parts?.length || card.studentAnswer.status !== 'absent') && (
                      <OriginalAnswer label="黑笔作答" draftId={card.draftId} answer={card.studentAnswer}
                        revision={bundle.intakeRev} grade={card.historicalGrade} onSave={pending ? undefined : onCorrectAnswer} />
                    )}
                    {(card.redPenMark.correction !== null || card.redPenMark.marks.length > 0) && (
                      <div className="intake-red-pen">
                        <strong>红笔评语与订正{card.redPenMark.score ? ` · ${card.redPenMark.score}` : ''}</strong>
                        {card.redPenMark.marks.map(m => <p key={m}><MathText text={m} /></p>)}
                        {card.redPenMark.correction !== null && <MathText text={card.redPenMark.correction} />}
                      </div>
                    )}
                    {card.unclearNotice && <Banner tone="amber"><MathText text={card.unclearNotice} /></Banner>}
                    {card.bankIneligible && <Banner tone="amber">缺少完整设问或选项，暂不能组卷或收进题库。</Banner>}
                    {uncertain && !card.bankIneligible && (
                      <label className="intake-card-check">
                        <input
                          type="checkbox" name="clarificationConfirmed" checked={!missingReview(card)}
                          disabled={loading || pending || action !== null}
                          onChange={event => {
                            const next = new Set(reviewed);
                            if (event.currentTarget.checked) next.add(reviewKey(card));
                            else next.delete(reviewKey(card));
                            setReviewed(next);
                            setBankReceipt(null);
                          }}
                        />
                        我已对照原卷核对第 {card.number} 题的题面和模糊位置
                      </label>
                    )}
                    {card.historicalGrade?.verdict === 'correct' && card.redPenMark.verdict === 'wrong' && (
                      <p className="intake-hint">
                        原卷批注与核验结果不一致，已按{card.studentAnswer.learnerCorrected ? '更正后答案' : '当前原答'}核对为正确。
                      </p>
                    )}
                    {canConfirmRef && !card.bankIneligible && !missingReview(card) && (
                      <InlineEditForm
                        trigger={card.referenceRev === undefined ? '登记参考答案' : '更正参考答案'}
                        label="已核准的参考答案" submitLabel="核准并重判" initial="" required maxLength={500}
                        hint="使用独立核对过的答案。选项题填字母，纯数字按数值核对，其他答案一致时可确认。"
                        fallbackError="参考答案未保存。"
                        onSubmit={async (confirmedAnswer, req) => {
                          await confirmBank([{
                            draftId: card.draftId, title: cardTitle(card), stem: card.stem,
                            options: card.options, conceptTags: tags, confirmedAnswer, ...reviewFields(card),
                            ...(card.referenceRev === undefined ? {} : { expectedReferenceRev: card.referenceRev }),
                          }], 'teaching', tags.length > 0, req);
                          setBundle(await api<Bundle>(`${basePath}/question-cards`, { cache: 'no-store' }));
                        }}
                      />
                    )}
                    <div className="intake-concept-tags" aria-label={`第 ${card.number} 题概念标签`}>
                      {tags.map(tag => (
                        <span key={tag} className="m3-chip">
                          {tag}
                          <button type="button" className="intake-tag-remove" aria-label={`移除概念标签：${tag}`}
                            onClick={e => { e.stopPropagation(); editTag(card, list => list.filter(t => t !== tag)); }}>×</button>
                        </span>
                      ))}
                      {tagEditor?.id === card.draftId && tags.length < 6 ? (
                        <div className="intake-tag-editor">
                          <input type="text" value={tagEditor.text} placeholder="输入概念名" aria-label={`添加第 ${card.number} 题概念`}
                            onChange={e => setTagEditor({ id: card.draftId, text: e.target.value })}
                            onKeyDown={e => {
                              if (isImeComposing(e)) return;
                              if (e.key === 'Enter') { e.preventDefault(); commitTag(card); }
                              if (e.key === 'Escape') setTagEditor(null);
                            }} />
                          <Button variant="tonal" size="sm" disabled={!tagEditor.text.trim()} onClick={() => commitTag(card)}>确认</Button>
                          <Button variant="text" size="sm" onClick={() => setTagEditor(null)}>取消</Button>
                        </div>
                      ) : tags.length < 6 ? (
                        <Button variant="outlined" size="sm" onClick={() => setTagEditor({ id: card.draftId, text: '' })}>+ 概念标签</Button>
                      ) : <span className="intake-hint">最多 6 个概念标签</span>}
                    </div>
                  </div>
                )}
              </li>
            );
          })}
        </ul>
      )}
      <footer className="intake-cards-footer">
        <label className="intake-link-concepts">
          <input type="checkbox" checked={linkConcepts}
            onChange={e => { setLinkConcepts(e.target.checked); setBankReceipt(null); }} />{' '}收入题库时同时归入知识图谱
        </label>
        {actionError && (
          <Banner tone="danger" action={!route
            ? <Button variant="text" size="sm" href="/me?section=models" onNavigate={onNavigate}>前往模型设置</Button> : undefined}>
            {actionError}
          </Banner>
        )}
        {bankReceipt && (
          <Banner tone="sage" action={(
            <>
              {bankReceipt.conceptIds?.length
                ? <Button variant="filled" size="sm" href="/materials?tab=graph" onNavigate={onNavigate}>去知识图谱看看</Button> : null}
              <Button variant="text" size="sm" href="/materials?tab=bank" onNavigate={onNavigate}>前往题库查看</Button>
            </>
          )}>{formatBankReceipt(bankReceipt)}</Banner>
        )}
        <FloatingToolbar ariaLabel="逐题核对操作栏" className="intake-floating-actions">
          <span className="intake-selection-count tnum" aria-live="polite">
            已选 {chosen.length}/{cards.length} 题{chosenErrors > 0 && `（${chosenErrors} 错题）`}
            {ineligible > 0 && ` · 请取消勾选 ${ineligible} 道题面不完整的题`}
            {pendingReviews > 0 && ` · 组卷或入库前还需核对 ${pendingReviews} 题`}
          </span>
          {toolbarButtons.map(([kind, variant, label]) => (
            <Button key={kind} variant={variant} size="sm" loading={action === kind}
              disabled={actionDisabled(kind)}
              onClick={() => void runAction(kind)}>{label}</Button>
          ))}
        </FloatingToolbar>
      </footer>
    </section>
  );
}
