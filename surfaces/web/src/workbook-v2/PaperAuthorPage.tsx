import { useEffect, useRef, useState, type FormEvent, type ReactNode } from 'react';
import { api, ApiError, remember, remembered, requestId } from '../api';
import { fixedLink } from '../concept-reading';
import { SealedPracticeAuthor } from '../sealed-practice';
import { isRecord, safeParseJson } from '../shared/safe-values';
import { navigateInternalHref } from '../shared/safe-navigation';
import { citeToCompanionDrawer } from '../shell/AppShell';
import { openDeskLens, setPendingCompanionDraft } from '../shell/desk-lens-events';
import {
  Button, Chip, StudyObjectChips, StudyObjectPickerTrigger, SurfaceCard, type StudyObjectItem,
} from '../ui';
import { PageTitle, type Material } from '../workspace';
import '../workbook.css';
import './workbook-v2.css';

const PAPER_INTENT_CHIPS = [
  {
    label: '围绕近期薄弱点出一套 3 题微卷',
    prompt: '围绕我最近的薄弱点出一套 3 题微卷，难度循序渐进',
  },
  {
    label: '针对易错概念出变式巩固卷',
    prompt: '针对我常出错的易错概念出一套变式巩固卷，每题附关键检查点',
  },
  {
    label: '限时 15 分钟基础自测',
    prompt: '帮我出一套 15 分钟能做完的基础自测微卷，覆盖核心概念',
  },
  {
    label: '综合演练 5 题小测',
    prompt: '出一套 5 题综合演练小测，由浅入深检验掌握度',
  },
] as const;

type SourceQuestionRef = { readonly id: string; readonly rev: number };
type EditorQuestion = (
  | { kind: 'numeric'; prompt: string; answer: string; tolerance: string; unit: string; explanation: string }
  | { kind: 'exact'; prompt: string; answerLines: string; selfCheck: boolean; explanation: string }
  | { kind: 'rubric'; prompt: string; rubric: string; explanation: string }
) & { sourceQuestionRef?: SourceQuestionRef };
type PaperEditorDraft = { requestId: string; title: string; materialId: string | null; questions: EditorQuestion[] };

const QUESTION_KINDS: readonly [EditorQuestion['kind'], string, string][] = [
  ['numeric', '数值（带容差）', '添加数值题'],
  ['exact', '精确答案', '添加精确题'],
  ['rubric', '主观题', '添加主观题'],
];
const NUMERIC_FIELDS = [
  ['答案', 'answer', 'decimal', undefined],
  ['容差', 'tolerance', 'decimal', undefined],
  ['单位（可选）', 'unit', undefined, 40],
] as const;

const makeQuestion = (kind: EditorQuestion['kind'], selfCheck = false): EditorQuestion =>
  kind === 'numeric' ? { kind, prompt: '', answer: '', tolerance: '0', unit: '', explanation: '' }
    : kind === 'rubric' ? { kind, prompt: '', rubric: '', explanation: '' }
      : { kind, prompt: '', answerLines: '', selfCheck, explanation: '' };
const emptyDraft = (materialId: string | null, material?: Material): PaperEditorDraft => ({
  requestId: requestId(), title: materialId && material ? material.title : '', materialId, questions: [],
});
const Field = ({ label, children }: { label: string; children: ReactNode }) => (
  <label className="field"><span>{label}</span>{children}</label>
);

function proposalFromSession(materials: Material[]): PaperEditorDraft | null {
  let raw: string | null = null;
  try { raw = sessionStorage.getItem('mangekyo:paper-proposal'); } catch { return null; }
  const proposal = safeParseJson(raw);
  if (!isRecord(proposal) || typeof proposal.title !== 'string' || !Array.isArray(proposal.questions) || !proposal.questions.length) {
    return null;
  }
  const materialId = typeof proposal.materialId === 'string' && materials.some(m => m.id === proposal.materialId)
    ? proposal.materialId : null;
  const questions: EditorQuestion[] = [];
  for (const entry of proposal.questions) {
    if (!isRecord(entry) || typeof entry.prompt !== 'string' || !entry.prompt) return null;
    const answer = typeof entry.answer === 'string' ? entry.answer : '';
    const origin = isRecord(entry.sourceQuestionRef) ? { sourceQuestionRef: entry.sourceQuestionRef as SourceQuestionRef } : {};
    questions.push(
      typeof entry.rubric === 'string' && entry.rubric.trim()
        ? { kind: 'rubric', ...origin, prompt: entry.prompt, rubric: entry.rubric, explanation: answer }
        : { kind: 'exact', ...origin, prompt: entry.prompt, answerLines: answer, selfCheck: true, explanation: '' },
    );
  }
  return { requestId: requestId(), title: proposal.title, materialId, questions };
}

function storedEditorDraft(): PaperEditorDraft | null {
  const draft = safeParseJson<PaperEditorDraft>(remembered('paper-draft'));
  const valid = isRecord(draft) && typeof draft.requestId === 'string' && /^[A-Za-z0-9_-]{8,100}$/.test(draft.requestId) &&
    typeof draft.title === 'string' && (draft.materialId === null || typeof draft.materialId === 'string') &&
    Array.isArray(draft.questions) && !draft.questions.some(q =>
      !isRecord(q) || !['numeric', 'exact', 'rubric'].includes(String(q.kind)) ||
      typeof q.prompt !== 'string' || typeof q.explanation !== 'string',
    );
  return valid ? (draft as PaperEditorDraft) : null;
}

function serializeQuestion(q: EditorQuestion, idx: number) {
  const base = { sourceQuestionRef: q.sourceQuestionRef, prompt: q.prompt, explanation: q.explanation };
  if (q.kind === 'numeric') {
    const answer = Number(q.answer);
    const tolerance = Number(q.tolerance);
    if (!q.answer.trim() || !Number.isFinite(answer)) throw new Error(`第 ${idx + 1} 题需要一个数字答案。`);
    if (!q.tolerance.trim() || !Number.isFinite(tolerance) || tolerance < 0) {
      throw new Error(`第 ${idx + 1} 题的容差需要是大于等于零的数字。`);
    }
    return { kind: 'numeric', ...base, answer, tolerance, unit: q.unit.trim() || null };
  }
  if (q.kind === 'rubric') {
    if (!q.rubric.trim()) throw new Error(`第 ${idx + 1} 题还需要填写参考要点。`);
    return { kind: 'rubric', ...base, rubric: q.rubric };
  }
  const answers = q.sourceQuestionRef ? [q.answerLines] : q.answerLines.split('\n').map(l => l.trim()).filter(Boolean);
  if (!answers.length) throw new Error(`第 ${idx + 1} 题需要至少一条参考答案。`);
  return { kind: 'exact', ...base, answers, selfCheck: q.selfCheck };
}

export function PaperAuthorPage({
  materials,
  onNavigate,
}: {
  materials: Material[];
  onNavigate?: ((href: string) => void) | undefined;
}) {
  const params = new URLSearchParams(location.search);
  const queryMaterial = params.get('material');
  const proposalMode = params.get('proposal') === '1';
  const [initial] = useState(() => {
    const preselected = queryMaterial && materials.some(m => m.id === queryMaterial)
      ? queryMaterial : null;
    const restored = (proposalMode ? proposalFromSession(materials) : null) ?? storedEditorDraft();
    const matched = materials.find(m => m.id === preselected);
    const hasExistingDraft = Boolean(
      restored && (proposalMode || restored.questions.length > 0 || restored.title.trim()),
    );
    const nextDraft = !restored
      ? emptyDraft(preselected, matched)
      : preselected
        ? { ...restored, materialId: preselected, title: restored.title || matched?.title || '' }
        : restored;
    return { draft: nextDraft, hasExistingDraft };
  });
  const [draft, setDraft] = useState<PaperEditorDraft>(initial.draft);
  const [intentText, setIntentText] = useState('');
  const [manualOpen, setManualOpen] = useState(initial.hasExistingDraft);
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  const usedProposal = useRef(proposalMode);

  useEffect(() => {
    remember('paper-draft', JSON.stringify(draft));
    if (!usedProposal.current) return;
    usedProposal.current = false;
    try { sessionStorage.removeItem('mangekyo:paper-proposal'); } catch { /* noop */ }
  }, [draft]);

  const linkedMaterial = materials.find(m => m.id === draft.materialId);
  const selectedItem: StudyObjectItem[] = draft.materialId
    ? [{ id: draft.materialId, kind: 'material', title: linkedMaterial?.title ?? '已关联材料' }]
    : [];
  const mapQuestion = (index: number, fn: (q: EditorQuestion) => EditorQuestion) =>
    setDraft(cur => ({ ...cur, questions: cur.questions.map((q, i) => (i === index ? fn(q) : q)) }));
  const updateQuestion = (index: number, patch: Partial<EditorQuestion>) =>
    mapQuestion(index, q => ({ ...q, ...patch }) as EditorQuestion);
  const moveQuestion = (index: number, delta: -1 | 1) =>
    setDraft(cur => {
      const target = index + delta;
      if (target < 0 || target >= cur.questions.length) return cur;
      const next = [...cur.questions];
      [next[index], next[target]] = [next[target]!, next[index]!];
      return { ...cur, questions: next };
    });
  const removeQuestion = (index: number) =>
    setDraft(cur => ({ ...cur, questions: cur.questions.filter((_, i) => i !== index) }));
  const detachQuestionRef = (index: number) => mapQuestion(index, item => {
    const { sourceQuestionRef: _ref, ...copy } = item;
    return copy;
  });
  const changeQuestionKind = (index: number, kind: string) =>
    mapQuestion(index, () => makeQuestion(kind as EditorQuestion['kind']));

  function handoffToCopilot(intent: string) {
    const clean = intent.trim() || '围绕我最近的薄弱点出一套 3 题微卷';
    const topic = linkedMaterial?.title || draft.title.trim() || '自定义出卷';
    const title = '协同出卷';
    const contextText = linkedMaterial
      ? `来源材料：${linkedMaterial.title}`
      : draft.title.trim() ? `试卷主题：${draft.title.trim()}` : '新建练习卷';
    const promptBody = linkedMaterial
      ? `请结合材料「${linkedMaterial.title}」，${clean}。出完后我可以继续口语增删改题。`
      : `请帮我出卷：${clean}。出完后我可以继续口语增删改题。`;
    setPendingCompanionDraft({ title, topic, draft: promptBody });
    citeToCompanionDrawer({ title, topic, text: contextText });
    openDeskLens('companion');
  }

  function submitIntent(event: FormEvent) {
    event.preventDefault();
    handoffToCopilot(intentText);
  }

  async function save(event: FormEvent) {
    event.preventDefault();
    if (busy) return;
    setError('');
    const missing = !draft.title.trim() ? '请填写试卷标题。'
      : !draft.questions.length ? '请至少添加一道题。' : '';
    if (missing) { setError(missing); return; }
    try {
      const questions = draft.questions.map(serializeQuestion);
      setBusy(true);
      const paper = await api<{ id: string }>('/papers', {
        method: 'POST',
        body: { requestId: draft.requestId, title: draft.title, materialId: draft.materialId, questions },
      });
      remember('paper-draft', null);
      navigateInternalHref('/papers/' + encodeURIComponent(paper.id), onNavigate);
    } catch (caught) {
      setError(caught instanceof ApiError ? '保存失败，内容已保留。' + caught.message
        : caught instanceof Error ? caught.message : '保存失败，内容已保留。');
    } finally { setBusy(false); }
  }

  return (
    <>
      <a className="back-link wbv2-back-link" href="/papers">‹ 返回试卷</a>
      <PageTitle title="新建试卷" meta="说说想练什么即可让教研团协同出卷，也支持手动细调每道题。" />
      <SurfaceCard as="section" tone="lowest" pad="comfortable" className="wbv2-author-intent"
        aria-labelledby="wbv2-author-intent-title">
        <div className="wbv2-author-intent-head">
          <h2 id="wbv2-author-intent-title">说说你想练什么，让教研团出卷</h2>
          <p className="wbv2-author-intent-sub">
            选一个出卷意图，或一句话说明科目、范围与时长；拉起 Copilot 后可继续口语增删改题。
          </p>
        </div>
        <div className="wbv2-author-chips" role="group" aria-label="快捷出卷意图">
          {PAPER_INTENT_CHIPS.map(chip => (
            <Chip key={chip.label} onClick={() => handoffToCopilot(chip.prompt)}>
              {chip.label}
            </Chip>
          ))}
        </div>
        <form className="wbv2-author-prompt-form" onSubmit={submitIntent}>
          <input
            type="text"
            className="wbv2-author-prompt-input"
            aria-label="一句话描述想练什么"
            maxLength={240}
            value={intentText}
            onChange={e => setIntentText(e.target.value)}
            placeholder="例如：围绕函数单调性与极值出 4 道中等难度变式题…"
          />
          <Button type="submit" variant="filled" size="sm">交给 Copilot 出卷</Button>
        </form>
        {(materials.length > 0 || draft.materialId) && (
          <div className="wbv2-author-context">
            <StudyObjectPickerTrigger
              selected={selectedItem}
              onChange={next => setDraft({ ...draft, materialId: next[0]?.id ?? null })}
              allowedKinds={['material']} multiple={false}
              label={draft.materialId ? '更换上下文材料' : '带上来源材料（可选）'}
              title="选择出卷来源材料" disabled={busy}
              extraItems={materials.map<StudyObjectItem>(m => ({ id: m.id, kind: 'material', title: m.title }))}
            />
            {draft.materialId && (
              <StudyObjectChips
                items={selectedItem} disabled={busy}
                onRemove={() => setDraft({ ...draft, materialId: null })}
              />
            )}
          </div>
        )}
      </SurfaceCard>
      <details
        className="wbv2-manual-editor"
        open={manualOpen}
        onToggle={e => setManualOpen(e.currentTarget.open)}
      >
        <summary className="wbv2-manual-summary">
          <span>手动逐题编排（高级）</span>
          <span className="wbv2-manual-meta">
            {draft.questions.length > 0
              ? `已有 ${draft.questions.length} 题草稿`
              : '逐题填写题干、参考答案与评分标准'}
          </span>
        </summary>
        <div className="wbv2-manual-body">
          <form className="workbook-editor" onSubmit={e => void save(e)}>
            <section className="workbook-editor-block">
              <Field label="试卷标题">
                <input disabled={busy} maxLength={240} required value={draft.title}
                  onChange={e => setDraft({ ...draft, title: e.target.value })} />
              </Field>
              <div className="field">
                <span>来源材料（可选）</span>
                <div className="study-actions">
                  <StudyObjectPickerTrigger
                    selected={selectedItem} onChange={next => setDraft({ ...draft, materialId: next[0]?.id ?? null })}
                    allowedKinds={['material']} multiple={false} label={draft.materialId ? '更换材料' : '选择材料'}
                    title="选择试卷来源材料" disabled={busy}
                    extraItems={materials.map<StudyObjectItem>(m => ({ id: m.id, kind: 'material', title: m.title }))}
                  />
                  {draft.materialId && (
                    <StudyObjectChips items={selectedItem} disabled={busy}
                      onRemove={() => setDraft({ ...draft, materialId: null })} />
                  )}
                </div>
              </div>
              {draft.materialId && (
                <p className="workbook-source-note">
                  来源将保存为链接：<a href={`/materials/saved/${encodeURIComponent(draft.materialId)}`}>打开原文</a>
                </p>
              )}
              <p className="field-help">数值题允许一定误差，精确题逐字核对。主观题交卷后可以点「批改」。</p>
            </section>
            <section className="workbook-editor-block">
              <div className="subhead">
                <h2>题目</h2>
                <span className="workbook-count">{draft.questions.length} 题</span>
              </div>
              {!draft.questions.length && <p className="workbook-empty-inline">先添加第一道题。</p>}
              {draft.questions.map((question, index) => {
                const sourceRef = question.sourceQuestionRef;
                const locked = busy || Boolean(sourceRef);
                return (
                  <article key={index} className="workbook-editor-question">
                    <header className="workbook-question-head">
                      <span>第 {index + 1} 题</span>
                      <div className="workbook-question-actions">
                        <button type="button" className="text-button" disabled={index === 0}
                          onClick={() => moveQuestion(index, -1)}>上移</button>
                        <button type="button" className="text-button" disabled={index === draft.questions.length - 1}
                          onClick={() => moveQuestion(index, 1)}>下移</button>
                        <button type="button" className="text-button" disabled={busy}
                          onClick={() => removeQuestion(index)}>
                          删除
                        </button>
                      </div>
                    </header>
                    {sourceRef && (
                      <>
                        <p className="workbook-source-note">
                          <a href={fixedLink({
                            v: 1, fact: { ...sourceRef, type: 'activity.workspaceEntry' },
                            anchor: { kind: 'question', itemId: 'question' },
                          })}>查看引用题面</a>
                          {' · '}
                          <a href={'/materials/records/' + encodeURIComponent(sourceRef.id)}>
                            查看当前记录
                          </a>
                        </p>
                        <button
                          type="button" className="text-button" disabled={busy}
                          onClick={() => detachQuestionRef(index)}
                        >
                          解除引用，转为可编辑副本
                        </button>
                      </>
                    )}
                    <Field label="题型">
                      <select
                        disabled={locked} value={question.kind}
                        onChange={e => changeQuestionKind(index, e.target.value)}
                      >
                        {QUESTION_KINDS.map(([value, label]) => <option key={value} value={value}>{label}</option>)}
                      </select>
                    </Field>
                    <Field label="题面">
                      <textarea disabled={locked} maxLength={4000} required rows={question.kind === 'numeric' ? 3 : 4}
                        value={question.prompt} onChange={e => updateQuestion(index, { prompt: e.target.value })} />
                    </Field>
                    {question.kind === 'numeric' ? (
                      <div className="workbook-fields">
                        {NUMERIC_FIELDS.map(([label, key, inputMode, maxLength]) => (
                          <Field key={key} label={label}>
                            <input disabled={locked} inputMode={inputMode} maxLength={maxLength} value={question[key]}
                              onChange={e => updateQuestion(index, { [key]: e.target.value })} />
                          </Field>
                        ))}
                      </div>
                    ) : question.kind === 'rubric' ? (
                      <Field label="参考要点">
                        <textarea disabled={locked} maxLength={8000} required rows={5} value={question.rubric}
                          onChange={e => updateQuestion(index, { rubric: e.target.value })} />
                      </Field>
                    ) : (
                      <>
                        <Field label={question.sourceQuestionRef ? '原题参考答案' : '参考答案（每行一条）'}>
                          <textarea disabled={locked} maxLength={5000} rows={3} value={question.answerLines}
                            onChange={e => updateQuestion(index, { answerLines: e.target.value })} />
                        </Field>
                        <label className="workbook-check">
                          <input type="checkbox" disabled={locked} checked={question.selfCheck}
                            onChange={e => updateQuestion(index, { selfCheck: e.target.checked })} />
                          <span>自评题：交卷后只展示参考答案，由你自己判断</span>
                        </label>
                      </>
                    )}
                    <Field label="解析（交卷后展示）">
                      <textarea disabled={locked} maxLength={4000} rows={2} value={question.explanation}
                        onChange={e => updateQuestion(index, { explanation: e.target.value })} />
                    </Field>
                  </article>
                );
              })}
              <div className="workbook-add-row">
                {QUESTION_KINDS.map(([kind, , addLabel]) => (
                  <Button key={kind} variant="tonal" size="sm" disabled={busy}
                    onClick={() => setDraft(c => ({ ...c, questions: [...c.questions, makeQuestion(kind)] }))}>
                    {addLabel}
                  </Button>
                ))}
              </div>
            </section>
            {error && <p className="error-text" role="alert">{error}</p>}
            <div className="workbook-editor-actions">
              <Button variant="text" disabled={busy}
                onClick={() => { remember('paper-draft', null); setDraft(emptyDraft(null)); }}>
                清空重写
              </Button>
              <Button variant="filled" type="submit" disabled={busy || !draft.title.trim() || !draft.questions.length}>
                {busy ? '保存中…' : '保存并打开试卷'}
              </Button>
            </div>
          </form>
        </div>
      </details>
      <SealedPracticeAuthor />
    </>
  );
}
