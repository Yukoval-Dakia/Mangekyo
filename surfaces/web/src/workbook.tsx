import { lazy, Suspense, useEffect, useRef, useState, type FormEvent } from 'react';
import type {
  WorkbookDetail,
  WorkbookSummary,
  WorkbookSourceQuestionRef,
} from '../../../modules/activity/workbook-values.ts';
import { fixedLink } from './concept-reading';
import { api, ApiError, remember, remembered, requestId, type Settings } from './api';
import { PageTitle, ReadState, useResource, type Material, type Resource } from './workspace';
import { SealedPracticeAuthor } from './sealed-practice';
import { navigateInternalHref } from './shared/safe-navigation';
import './workbook.css';

const WorkbookSurface = lazy(() => import('./workbook-v2').then((m) => ({ default: m.WorkbookSurface })));

export type WorkbookProps = {
  modelSettings: Resource<Settings>;
  id?: string;
  materials: Material[];
  onNavigate?: ((href: string) => void) | undefined;
};

function dateLabel(value: string): string {
  const date = new Date(value);
  return Number.isNaN(date.getTime())
    ? value
    : new Intl.DateTimeFormat('zh-CN', { month: 'long', day: 'numeric', hour: '2-digit', minute: '2-digit' }).format(date);
}

export function PaperList({ embedded = false }: { embedded?: boolean }) {
  const papers = useResource<WorkbookSummary[]>('/papers');
  return (
    <>
      {embedded ? <h2>我的试卷</h2> : <PageTitle title="我的试卷" />}
      <div className="workbook-list-actions">
        <a className="m3-btn m3-btn--filled m3-btn--sm" href="/papers/new">新建试卷</a>
        {embedded ? <a className="m3-btn m3-btn--tonal m3-btn--sm" href="/review">错题本</a> : (
          <>
            <a className="m3-btn m3-btn--tonal m3-btn--sm" href="/materials?view=iqdb">从题库选题</a>
            <a className="m3-btn m3-btn--tonal m3-btn--sm" href="/materials/workspace?kind=question">同伴存入的题目</a>
          </>
        )}
        <a className="m3-btn m3-btn--tonal m3-btn--sm" href="/papers/issued">打印纸卷</a>
      </div>
      <ReadState resource={papers} />
      {papers.data && (
        <div className="workbook-list">
          {papers.data.map((paper) => (
            <a key={paper.id} className="workbook-card" href={`/papers/${encodeURIComponent(paper.id)}`}>
              <span className="workbook-card-main">
                <strong>{paper.title}</strong>
                <small>
                  {paper.questionCount} 题
                  {paper.sourceTitle ? ` · 来源：${paper.sourceTitle}` : ''}
                  {paper.attemptCount ? ` · 已作答 ${paper.attemptCount} 次` : ''}
                </small>
              </span>
              <span className="workbook-card-meta">
                <strong>{paper.attemptCount ? '回看作答' : '开始作答'}</strong>
                <small>{dateLabel(paper.lastAttemptAt ?? paper.savedAt)}</small>
              </span>
            </a>
          ))}
          {!papers.data.length && (
            <div className="empty">
              <h2>还没有试卷</h2>
              <p>从任意学科自由组题，保存后可以反复练习。</p>
            </div>
          )}
        </div>
      )}
    </>
  );
}

type NumericEditor = { kind: 'numeric'; prompt: string; answer: string; tolerance: string; unit: string; explanation: string };
type ExactEditor = { kind: 'exact'; prompt: string; answerLines: string; selfCheck: boolean; explanation: string };
type RubricEditor = { kind: 'rubric'; prompt: string; rubric: string; explanation: string };
type EditorQuestion = (NumericEditor | ExactEditor | RubricEditor) & { sourceQuestionRef?: WorkbookSourceQuestionRef };
type PaperEditorDraft = { requestId: string; title: string; materialId: string | null; questions: EditorQuestion[] };
type PaperProposal = { title?: unknown; materialId?: unknown; questions?: unknown };

function QuestionSource({ source, sealedPractice }: { source: WorkbookSourceQuestionRef; sealedPractice?: boolean }) {
  return (
    <p className="workbook-source-note">
      {sealedPractice ? (
        <>引用原题 · <a href="#question-teaching">管理原题题面权限</a></>
      ) : (
        <>
          <a href={fixedLink({ v: 1, fact: { ...source, type: 'activity.workspaceEntry' }, anchor: { kind: 'question', itemId: 'question' } })}>
            查看引用题面
          </a>{' '}
          · <a href={'/materials/records/' + encodeURIComponent(source.id)}>查看当前记录</a>
        </>
      )}
    </p>
  );
}

const numericQuestion = (): NumericEditor => ({ kind: 'numeric', prompt: '', answer: '', tolerance: '0', unit: '', explanation: '' });
const exactQuestion = (selfCheck = false): ExactEditor => ({ kind: 'exact', prompt: '', answerLines: '', selfCheck, explanation: '' });
const rubricQuestion = (): RubricEditor => ({ kind: 'rubric', prompt: '', rubric: '', explanation: '' });
const emptyDraft = (materialId: string | null, material?: Material): PaperEditorDraft => ({
  requestId: requestId(),
  title: materialId && material ? material.title : '',
  materialId,
  questions: [],
});

function proposalFromSession(materials: Material[]): PaperEditorDraft | null {
  let raw: string | null = null;
  try { raw = sessionStorage.getItem('mangekyo:paper-proposal'); } catch { return null; }
  if (!raw) return null;
  try {
    const proposal = JSON.parse(raw) as PaperProposal;
    if (typeof proposal.title !== 'string' || !Array.isArray(proposal.questions) || proposal.questions.length === 0) return null;
    const materialId = typeof proposal.materialId === 'string' && materials.some((m) => m.id === proposal.materialId)
      ? proposal.materialId : null;
    const questions: EditorQuestion[] = proposal.questions.map((entry, idx) => {
      const row = entry as { prompt?: unknown; answer?: unknown; rubric?: unknown; sourceQuestionRef?: WorkbookSourceQuestionRef } | null;
      const prompt = row && typeof row.prompt === 'string' ? row.prompt : '';
      const answer = row && typeof row.answer === 'string' ? row.answer : '';
      if (!prompt) throw new Error(`第 ${idx + 1} 道题目缺少题面。`);
      const origin = row?.sourceQuestionRef ? { sourceQuestionRef: row.sourceQuestionRef } : {};
      if (typeof row?.rubric === 'string' && row.rubric.trim()) return { ...rubricQuestion(), ...origin, prompt, rubric: row.rubric, explanation: answer };
      return { ...exactQuestion(true), ...origin, prompt, answerLines: answer };
    });
    return { requestId: requestId(), title: proposal.title, materialId, questions };
  } catch { return null; }
}

function storedEditorDraft(): PaperEditorDraft | null {
  const raw = remembered('paper-draft');
  if (!raw) return null;
  try {
    const draft = JSON.parse(raw) as PaperEditorDraft;
    if (
      !draft || typeof draft.requestId !== 'string' || !/^[A-Za-z0-9_-]{8,100}$/.test(draft.requestId) ||
      typeof draft.title !== 'string' || (draft.materialId !== null && typeof draft.materialId !== 'string') ||
      !Array.isArray(draft.questions) ||
      draft.questions.some((q) => !q || (q.kind !== 'numeric' && q.kind !== 'exact' && q.kind !== 'rubric') ||
        typeof (q as Partial<EditorQuestion>).prompt !== 'string' || typeof (q as Partial<EditorQuestion>).explanation !== 'string')
    ) return null;
    return draft;
  } catch { return null; }
}

function AuthorPage({ materials, onNavigate }: Pick<WorkbookProps, 'materials' | 'onNavigate'>) {
  const queryMaterial = new URLSearchParams(location.search).get('material');
  const proposalMode = new URLSearchParams(location.search).get('proposal') === '1';
  const [draft, setDraft] = useState<PaperEditorDraft>(() => {
    const preselected = queryMaterial && materials.some((m) => m.id === queryMaterial) ? queryMaterial : null;
    const restored = (proposalMode ? proposalFromSession(materials) : null) ?? storedEditorDraft();
    if (restored) {
      return preselected
        ? { ...restored, materialId: preselected, title: restored.title || materials.find((m) => m.id === preselected)?.title || '' }
        : restored;
    }
    return emptyDraft(preselected, materials.find((m) => m.id === preselected));
  });
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  const usedProposal = useRef(proposalMode);

  useEffect(() => {
    if (!usedProposal.current) return;
    remember('paper-draft', JSON.stringify(draft));
    try { sessionStorage.removeItem('mangekyo:paper-proposal'); } catch { /* noop */ }
    usedProposal.current = false;
  }, []);

  useEffect(() => { remember('paper-draft', JSON.stringify(draft)); }, [draft]);

  function updateQuestion(index: number, patch: Partial<EditorQuestion>) {
    setDraft((cur) => ({ ...cur, questions: cur.questions.map((q, i) => (i === index ? ({ ...q, ...patch } as EditorQuestion) : q)) }));
  }
  function changeKind(index: number, kind: 'numeric' | 'exact' | 'rubric') {
    setDraft((cur) => ({
      ...cur,
      questions: cur.questions.map((q, i) => (i !== index ? q : kind === 'numeric' ? numericQuestion() : kind === 'exact' ? exactQuestion() : rubricQuestion())),
    }));
  }
  function moveQuestion(index: number, direction: -1 | 1) {
    setDraft((cur) => {
      const next = [...cur.questions];
      const target = index + direction;
      if (target < 0 || target >= next.length) return cur;
      const from = next[index], to = next[target];
      if (!from || !to) return cur;
      next[index] = to; next[target] = from;
      return { ...cur, questions: next };
    });
  }

  async function save(event: FormEvent) {
    event.preventDefault();
    if (busy) return;
    setError('');
    if (!draft.title.trim()) { setError('请填写试卷标题。'); return; }
    if (draft.questions.length === 0) { setError('请至少添加一道题。'); return; }
    try {
      const questions = draft.questions.map((q, idx) => {
        if (q.kind === 'numeric') {
          const answer = Number(q.answer), tolerance = Number(q.tolerance);
          if (q.answer.trim() === '' || !Number.isFinite(answer)) throw new Error(`第 ${idx + 1} 题需要一个数字答案。`);
          if (q.tolerance.trim() === '' || !Number.isFinite(tolerance) || tolerance < 0) throw new Error(`第 ${idx + 1} 题的容差需要是大于等于零的数字。`);
          return { kind: 'numeric', sourceQuestionRef: q.sourceQuestionRef, prompt: q.prompt, answer, tolerance, unit: q.unit.trim() || null, explanation: q.explanation };
        }
        if (q.kind === 'rubric') {
          if (!q.rubric.trim()) throw new Error(`第 ${idx + 1} 题需要评分标准。`);
          return { kind: 'rubric', sourceQuestionRef: q.sourceQuestionRef, prompt: q.prompt, rubric: q.rubric, explanation: q.explanation };
        }
        const answers = q.sourceQuestionRef ? [q.answerLines] : q.answerLines.split('\n').map((l) => l.trim()).filter(Boolean);
        if (answers.length === 0) throw new Error(`第 ${idx + 1} 题需要至少一条参考答案。`);
        return { kind: 'exact', sourceQuestionRef: q.sourceQuestionRef, prompt: q.prompt, answers, selfCheck: q.selfCheck, explanation: q.explanation };
      });
      setBusy(true);
      const paper = await api<WorkbookDetail>('/papers', {
        method: 'POST',
        body: { requestId: draft.requestId, title: draft.title, materialId: draft.materialId, questions },
      });
      remember('paper-draft', null);
      navigateInternalHref('/papers/' + encodeURIComponent(paper.id), onNavigate);
    } catch (caught) {
      setError(
        caught instanceof ApiError ? '保存失败，内容已保留。' + caught.message
          : caught instanceof Error ? caught.message : '保存失败，内容已保留。',
      );
    } finally { setBusy(false); }
  }

  return (
    <>
      <a className="back-link" href="/papers">‹ 返回试卷</a>
      <PageTitle title="新建试卷" meta="保存后会固定本次练习的题目与评分方式。" />
      <SealedPracticeAuthor />
      <form className="workbook-editor" onSubmit={(e) => { e.preventDefault(); void save(e); }}>
        <section className="workbook-editor-block">
          <label className="field">
            <span>试卷标题</span>
            <input autoFocus disabled={busy} maxLength={240} required value={draft.title}
              onChange={(e) => setDraft({ ...draft, title: e.target.value })} />
          </label>
          <label className="field">
            <span>来源材料（可选）</span>
            <select disabled={busy} value={draft.materialId ?? ''} onChange={(e) => setDraft({ ...draft, materialId: e.target.value || null })}>
              <option value="">不关联材料</option>
              {materials.map((m) => <option key={m.id} value={m.id}>{m.title}</option>)}
            </select>
          </label>
          {draft.materialId && (
            <p className="workbook-source-note">
              来源将保存为链接：<a href={`/materials/saved/${encodeURIComponent(draft.materialId)}`}>打开原文</a>
            </p>
          )}
          <p className="field-help">数值题按容差判断；精确题按文字比对；评分标准题可在交卷后按标准请模型批改。</p>
        </section>
        <section className="workbook-editor-block">
          <div className="subhead"><h2>题目</h2><span className="workbook-count">{draft.questions.length} 题</span></div>
          {draft.questions.length === 0 && <p className="workbook-empty-inline">先添加第一道题。</p>}
          {draft.questions.map((question, index) => (
            <article key={index} className="workbook-editor-question">
              <header className="workbook-question-head">
                <span>第 {index + 1} 题</span>
                <div className="workbook-question-actions">
                  <button type="button" className="text-button" disabled={index === 0} onClick={() => moveQuestion(index, -1)}>上移</button>
                  <button type="button" className="text-button" disabled={index === draft.questions.length - 1} onClick={() => moveQuestion(index, 1)}>下移</button>
                  <button type="button" className="text-button" disabled={busy} onClick={() => setDraft((c) => ({ ...c, questions: c.questions.filter((_, i) => i !== index) }))}>删除</button>
                </div>
              </header>
              {question.sourceQuestionRef && (
                <>
                  <QuestionSource source={question.sourceQuestionRef} />
                  <button type="button" className="text-button" disabled={busy} onClick={() => {
                    setDraft((cur) => ({
                      ...cur,
                      questions: cur.questions.map((item, i) => {
                        if (i !== index) return item;
                        const { sourceQuestionRef: _ref, ...copy } = item;
                        return copy;
                      }),
                    }));
                  }}>解除引用，转为可编辑副本</button>
                </>
              )}
              <label className="field">
                <span>题型</span>
                <select disabled={busy || !!question.sourceQuestionRef} value={question.kind}
                  onChange={(e) => changeKind(index, e.target.value as 'numeric' | 'exact' | 'rubric')}>
                  <option value="numeric">数值（带容差）</option>
                  <option value="exact">精确答案</option>
                  <option value="rubric">评分标准</option>
                </select>
              </label>
              <label className="field">
                <span>题面</span>
                <textarea disabled={busy || !!question.sourceQuestionRef} maxLength={4000} required rows={question.kind === 'numeric' ? 3 : 4}
                  value={question.prompt} onChange={(e) => updateQuestion(index, { prompt: e.target.value })} />
              </label>
              {question.kind === 'numeric' ? (
                <div className="workbook-fields">
                  <label className="field"><span>答案</span><input disabled={busy || !!question.sourceQuestionRef} inputMode="decimal" value={question.answer} onChange={(e) => updateQuestion(index, { answer: e.target.value })} /></label>
                  <label className="field"><span>容差</span><input disabled={busy || !!question.sourceQuestionRef} inputMode="decimal" value={question.tolerance} onChange={(e) => updateQuestion(index, { tolerance: e.target.value })} /></label>
                  <label className="field"><span>单位（可选）</span><input disabled={busy || !!question.sourceQuestionRef} maxLength={40} value={question.unit} onChange={(e) => updateQuestion(index, { unit: e.target.value })} /></label>
                </div>
              ) : question.kind === 'rubric' ? (
                <label className="field">
                  <span>评分标准</span>
                  <textarea disabled={busy || !!question.sourceQuestionRef} maxLength={8000} required rows={5} value={question.rubric}
                    onChange={(e) => updateQuestion(index, { rubric: e.target.value })} />
                </label>
              ) : (
                <>
                  <label className="field">
                    <span>{question.sourceQuestionRef ? '原题参考答案' : '参考答案（每行一条）'}</span>
                    <textarea disabled={busy || !!question.sourceQuestionRef} maxLength={5000} rows={3} value={question.answerLines}
                      onChange={(e) => updateQuestion(index, { answerLines: e.target.value })} />
                  </label>
                  <label className="workbook-check">
                    <input type="checkbox" disabled={busy || !!question.sourceQuestionRef} checked={question.selfCheck}
                      onChange={(e) => updateQuestion(index, { selfCheck: e.target.checked })} />
                    <span>自评题：交卷后只展示参考答案，由你自己判断</span>
                  </label>
                </>
              )}
              <label className="field">
                <span>解析（交卷后展示）</span>
                <textarea disabled={busy || !!question.sourceQuestionRef} maxLength={4000} rows={2} value={question.explanation}
                  onChange={(e) => updateQuestion(index, { explanation: e.target.value })} />
              </label>
            </article>
          ))}
          <div className="workbook-add-row">
            <button type="button" className="m3-btn m3-btn--tonal m3-btn--sm" disabled={busy} onClick={() => setDraft((c) => ({ ...c, questions: [...c.questions, numericQuestion()] }))}>添加数值题</button>
            <button type="button" className="m3-btn m3-btn--tonal m3-btn--sm" disabled={busy} onClick={() => setDraft((c) => ({ ...c, questions: [...c.questions, exactQuestion()] }))}>添加精确题</button>
            <button type="button" className="m3-btn m3-btn--tonal m3-btn--sm" disabled={busy} onClick={() => setDraft((c) => ({ ...c, questions: [...c.questions, rubricQuestion()] }))}>添加评分标准题</button>
          </div>
        </section>
        {error && <p className="error-text" role="alert">{error}</p>}
        <div className="workbook-editor-actions">
          <button type="button" className="m3-btn m3-btn--text" disabled={busy} onClick={() => { remember('paper-draft', null); setDraft(emptyDraft(null)); }}>清空重写</button>
          <button type="submit" className="m3-btn m3-btn--filled" disabled={busy || !draft.title.trim() || draft.questions.length === 0}>
            {busy ? '保存中…' : '保存并打开试卷'}
          </button>
        </div>
      </form>
    </>
  );
}

export function PaperDetail({
  paperId,
  modelSettings,
  singleQuestionOnly = false,
}: {
  paperId: string;
  modelSettings?: Resource<Settings>;
  singleQuestionOnly?: boolean;
}) {
  return (
    <Suspense fallback={<p role="status">正在打开试卷…</p>}>
      <WorkbookSurface paperId={paperId} modelSettings={modelSettings} singleQuestionOnly={singleQuestionOnly} />
    </Suspense>
  );
}

export function Workbook({ id, materials, modelSettings, onNavigate }: WorkbookProps) {
  if (id === undefined) return <PaperList />;
  if (id === 'new') return <AuthorPage materials={materials} onNavigate={onNavigate} />;
  return <PaperDetail paperId={id} modelSettings={modelSettings} />;
}
