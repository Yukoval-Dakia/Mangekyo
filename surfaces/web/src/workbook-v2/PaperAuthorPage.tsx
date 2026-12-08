import { useEffect, useRef, useState, type FormEvent } from 'react';
import { api, ApiError, remember, remembered, requestId } from '../api';
import { fixedLink } from '../concept-reading';
import { SealedPracticeAuthor } from '../sealed-practice';
import { navigateInternalHref } from '../shared/safe-navigation';
import { isRecord, safeParseJson } from '../shared/safe-values';
import { Button, StudyObjectChips, StudyObjectPickerTrigger, type StudyObjectItem } from '../ui';
import { PageTitle, type Material } from '../workspace';
import '../workbook.css';
import './workbook-v2.css';

type SourceQuestionRef = { readonly id: string; readonly rev: number };
type EditorQuestion = (
  | { kind: 'numeric'; prompt: string; answer: string; tolerance: string; unit: string; explanation: string }
  | { kind: 'exact'; prompt: string; answerLines: string; selfCheck: boolean; explanation: string }
  | { kind: 'rubric'; prompt: string; rubric: string; explanation: string }
) & { sourceQuestionRef?: SourceQuestionRef };
type PaperEditorDraft = { requestId: string; title: string; materialId: string | null; questions: EditorQuestion[] };

const makeQuestion = (kind: EditorQuestion['kind'], selfCheck = false): EditorQuestion =>
  kind === 'numeric'
    ? { kind, prompt: '', answer: '', tolerance: '0', unit: '', explanation: '' }
    : kind === 'rubric'
      ? { kind, prompt: '', rubric: '', explanation: '' }
      : { kind, prompt: '', answerLines: '', selfCheck, explanation: '' };

const emptyDraft = (materialId: string | null, material?: Material): PaperEditorDraft => ({
  requestId: requestId(),
  title: materialId && material ? material.title : '',
  materialId,
  questions: [],
});

function proposalFromSession(materials: Material[]): PaperEditorDraft | null {
  let raw: string | null = null;
  try {
    raw = sessionStorage.getItem('mangekyo:paper-proposal');
  } catch {
    return null;
  }
  const proposal = safeParseJson(raw);
  if (!isRecord(proposal) || typeof proposal.title !== 'string' || !Array.isArray(proposal.questions) || !proposal.questions.length)
    return null;
  const materialId =
    typeof proposal.materialId === 'string' && materials.some(m => m.id === proposal.materialId) ? proposal.materialId : null;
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
  if (
    !isRecord(draft) ||
    typeof draft.requestId !== 'string' ||
    !/^[A-Za-z0-9_-]{8,100}$/.test(draft.requestId) ||
    typeof draft.title !== 'string' ||
    (draft.materialId !== null && typeof draft.materialId !== 'string') ||
    !Array.isArray(draft.questions) ||
    draft.questions.some(
      q =>
        !isRecord(q) ||
        !['numeric', 'exact', 'rubric'].includes(String(q.kind)) ||
        typeof q.prompt !== 'string' ||
        typeof q.explanation !== 'string',
    )
  ) {
    return null;
  }
  return draft as PaperEditorDraft;
}

export function PaperAuthorPage({ materials, onNavigate }: { materials: Material[]; onNavigate?: ((href: string) => void) | undefined }) {
  const params = new URLSearchParams(location.search);
  const queryMaterial = params.get('material');
  const proposalMode = params.get('proposal') === '1';
  const [draft, setDraft] = useState<PaperEditorDraft>(() => {
    const preselected = queryMaterial && materials.some(m => m.id === queryMaterial) ? queryMaterial : null;
    const restored = (proposalMode ? proposalFromSession(materials) : null) ?? storedEditorDraft();
    const matched = materials.find(m => m.id === preselected);
    return restored
      ? preselected
        ? { ...restored, materialId: preselected, title: restored.title || matched?.title || '' }
        : restored
      : emptyDraft(preselected, matched);
  });
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  const usedProposal = useRef(proposalMode);

  useEffect(() => {
    if (!usedProposal.current) return;
    remember('paper-draft', JSON.stringify(draft));
    try {
      sessionStorage.removeItem('mangekyo:paper-proposal');
    } catch {
      /* noop */
    }
    usedProposal.current = false;
  }, []);
  useEffect(() => {
    remember('paper-draft', JSON.stringify(draft));
  }, [draft]);

  const selectedMaterial = draft.materialId ? materials.find(m => m.id === draft.materialId) : undefined;
  const selectedItem: StudyObjectItem[] = draft.materialId
    ? [{ id: draft.materialId, kind: 'material', title: selectedMaterial?.title ?? '已关联材料' }]
    : [];

  const updateQuestion = (index: number, patch: Partial<EditorQuestion>) =>
    setDraft(cur => ({ ...cur, questions: cur.questions.map((q, i) => (i === index ? ({ ...q, ...patch } as EditorQuestion) : q)) }));
  const moveQuestion = (index: number, delta: -1 | 1) =>
    setDraft(cur => {
      const target = index + delta;
      if (target < 0 || target >= cur.questions.length) return cur;
      const next = [...cur.questions];
      [next[index], next[target]] = [next[target]!, next[index]!];
      return { ...cur, questions: next };
    });

  async function save(event: FormEvent) {
    event.preventDefault();
    if (busy) return;
    setError('');
    if (!draft.title.trim()) {
      setError('请填写试卷标题。');
      return;
    }
    if (!draft.questions.length) {
      setError('请至少添加一道题。');
      return;
    }
    try {
      const questions = draft.questions.map((q, idx) => {
        if (q.kind === 'numeric') {
          const answer = Number(q.answer);
          const tolerance = Number(q.tolerance);
          if (!q.answer.trim() || !Number.isFinite(answer)) throw new Error(`第 ${idx + 1} 题需要一个数字答案。`);
          if (!q.tolerance.trim() || !Number.isFinite(tolerance) || tolerance < 0)
            throw new Error(`第 ${idx + 1} 题的容差需要是大于等于零的数字。`);
          return {
            kind: 'numeric',
            sourceQuestionRef: q.sourceQuestionRef,
            prompt: q.prompt,
            answer,
            tolerance,
            unit: q.unit.trim() || null,
            explanation: q.explanation,
          };
        }
        if (q.kind === 'rubric') {
          if (!q.rubric.trim()) throw new Error(`第 ${idx + 1} 题需要评分标准。`);
          return { kind: 'rubric', sourceQuestionRef: q.sourceQuestionRef, prompt: q.prompt, rubric: q.rubric, explanation: q.explanation };
        }
        const answers = q.sourceQuestionRef
          ? [q.answerLines]
          : q.answerLines
              .split('\n')
              .map(l => l.trim())
              .filter(Boolean);
        if (!answers.length) throw new Error(`第 ${idx + 1} 题需要至少一条参考答案。`);
        return {
          kind: 'exact',
          sourceQuestionRef: q.sourceQuestionRef,
          prompt: q.prompt,
          answers,
          selfCheck: q.selfCheck,
          explanation: q.explanation,
        };
      });
      setBusy(true);
      const paper = await api<{ id: string }>('/papers', {
        method: 'POST',
        body: { requestId: draft.requestId, title: draft.title, materialId: draft.materialId, questions },
      });
      remember('paper-draft', null);
      navigateInternalHref('/papers/' + encodeURIComponent(paper.id), onNavigate);
    } catch (caught) {
      setError(
        caught instanceof ApiError
          ? '保存失败，内容已保留。' + caught.message
          : caught instanceof Error
            ? caught.message
            : '保存失败，内容已保留。',
      );
    } finally {
      setBusy(false);
    }
  }

  return (
    <>
      <a className="back-link wbv2-back-link" href="/papers">
        ‹ 返回试卷
      </a>
      <PageTitle title="新建试卷" meta="保存后会固定本次练习的题目与评分方式。" />
      <SealedPracticeAuthor />
      <form className="workbook-editor" onSubmit={e => void save(e)}>
        <section className="workbook-editor-block">
          <label className="field">
            <span>试卷标题</span>
            <input
              autoFocus
              disabled={busy}
              maxLength={240}
              required
              value={draft.title}
              onChange={e => setDraft({ ...draft, title: e.target.value })}
            />
          </label>
          <div className="field">
            <span>来源材料（可选）</span>
            <div className="study-actions">
              <StudyObjectPickerTrigger
                selected={selectedItem}
                onChange={next => setDraft({ ...draft, materialId: next[0]?.id ?? null })}
                allowedKinds={['material']}
                multiple={false}
                label={draft.materialId ? '更换材料' : '选择材料'}
                title="选择试卷来源材料"
                disabled={busy}
                extraItems={materials.map<StudyObjectItem>(m => ({ id: m.id, kind: 'material', title: m.title }))}
              />
              {draft.materialId && (
                <StudyObjectChips items={selectedItem} disabled={busy} onRemove={() => setDraft({ ...draft, materialId: null })} />
              )}
            </div>
          </div>
          {draft.materialId && (
            <p className="workbook-source-note">
              来源将保存为链接：<a href={`/materials/saved/${encodeURIComponent(draft.materialId)}`}>打开原文</a>
            </p>
          )}
          <p className="field-help">数值题按容差判断；精确题按文字比对；评分标准题可在交卷后按标准请模型批改。</p>
        </section>

        <section className="workbook-editor-block">
          <div className="subhead">
            <h2>题目</h2>
            <span className="workbook-count">{draft.questions.length} 题</span>
          </div>
          {!draft.questions.length && <p className="workbook-empty-inline">先添加第一道题。</p>}
          {draft.questions.map((question, index) => {
            const locked = busy || Boolean(question.sourceQuestionRef);
            return (
              <article key={index} className="workbook-editor-question">
                <header className="workbook-question-head">
                  <span>第 {index + 1} 题</span>
                  <div className="workbook-question-actions">
                    <button type="button" className="text-button" disabled={index === 0} onClick={() => moveQuestion(index, -1)}>
                      上移
                    </button>
                    <button
                      type="button"
                      className="text-button"
                      disabled={index === draft.questions.length - 1}
                      onClick={() => moveQuestion(index, 1)}
                    >
                      下移
                    </button>
                    <button
                      type="button"
                      className="text-button"
                      disabled={busy}
                      onClick={() => setDraft(c => ({ ...c, questions: c.questions.filter((_, i) => i !== index) }))}
                    >
                      删除
                    </button>
                  </div>
                </header>
                {question.sourceQuestionRef && (
                  <>
                    <p className="workbook-source-note">
                      <a
                        href={fixedLink({
                          v: 1,
                          fact: { ...question.sourceQuestionRef, type: 'activity.workspaceEntry' },
                          anchor: { kind: 'question', itemId: 'question' },
                        })}
                      >
                        查看引用题面
                      </a>
                      {' · '}
                      <a href={'/materials/records/' + encodeURIComponent(question.sourceQuestionRef.id)}>查看当前记录</a>
                    </p>
                    <button
                      type="button"
                      className="text-button"
                      disabled={busy}
                      onClick={() =>
                        setDraft(cur => ({
                          ...cur,
                          questions: cur.questions.map((item, i) => {
                            if (i !== index) return item;
                            const { sourceQuestionRef: _ref, ...copy } = item;
                            return copy;
                          }),
                        }))
                      }
                    >
                      解除引用，转为可编辑副本
                    </button>
                  </>
                )}
                <label className="field">
                  <span>题型</span>
                  <select
                    disabled={locked}
                    value={question.kind}
                    onChange={e =>
                      setDraft(cur => ({
                        ...cur,
                        questions: cur.questions.map((q, i) => (i === index ? makeQuestion(e.target.value as EditorQuestion['kind']) : q)),
                      }))
                    }
                  >
                    <option value="numeric">数值（带容差）</option>
                    <option value="exact">精确答案</option>
                    <option value="rubric">评分标准</option>
                  </select>
                </label>
                <label className="field">
                  <span>题面</span>
                  <textarea
                    disabled={locked}
                    maxLength={4000}
                    required
                    rows={question.kind === 'numeric' ? 3 : 4}
                    value={question.prompt}
                    onChange={e => updateQuestion(index, { prompt: e.target.value })}
                  />
                </label>
                {question.kind === 'numeric' ? (
                  <div className="workbook-fields">
                    <label className="field">
                      <span>答案</span>
                      <input
                        disabled={locked}
                        inputMode="decimal"
                        value={question.answer}
                        onChange={e => updateQuestion(index, { answer: e.target.value })}
                      />
                    </label>
                    <label className="field">
                      <span>容差</span>
                      <input
                        disabled={locked}
                        inputMode="decimal"
                        value={question.tolerance}
                        onChange={e => updateQuestion(index, { tolerance: e.target.value })}
                      />
                    </label>
                    <label className="field">
                      <span>单位（可选）</span>
                      <input
                        disabled={locked}
                        maxLength={40}
                        value={question.unit}
                        onChange={e => updateQuestion(index, { unit: e.target.value })}
                      />
                    </label>
                  </div>
                ) : question.kind === 'rubric' ? (
                  <label className="field">
                    <span>评分标准</span>
                    <textarea
                      disabled={locked}
                      maxLength={8000}
                      required
                      rows={5}
                      value={question.rubric}
                      onChange={e => updateQuestion(index, { rubric: e.target.value })}
                    />
                  </label>
                ) : (
                  <>
                    <label className="field">
                      <span>{question.sourceQuestionRef ? '原题参考答案' : '参考答案（每行一条）'}</span>
                      <textarea
                        disabled={locked}
                        maxLength={5000}
                        rows={3}
                        value={question.answerLines}
                        onChange={e => updateQuestion(index, { answerLines: e.target.value })}
                      />
                    </label>
                    <label className="workbook-check">
                      <input
                        type="checkbox"
                        disabled={locked}
                        checked={question.selfCheck}
                        onChange={e => updateQuestion(index, { selfCheck: e.target.checked })}
                      />
                      <span>自评题：交卷后只展示参考答案，由你自己判断</span>
                    </label>
                  </>
                )}
                <label className="field">
                  <span>解析（交卷后展示）</span>
                  <textarea
                    disabled={locked}
                    maxLength={4000}
                    rows={2}
                    value={question.explanation}
                    onChange={e => updateQuestion(index, { explanation: e.target.value })}
                  />
                </label>
              </article>
            );
          })}
          <div className="workbook-add-row">
            {(
              [
                ['numeric', '添加数值题'],
                ['exact', '添加精确题'],
                ['rubric', '添加评分标准题'],
              ] as const
            ).map(([kind, label]) => (
              <Button
                key={kind}
                variant="tonal"
                size="sm"
                disabled={busy}
                onClick={() => setDraft(c => ({ ...c, questions: [...c.questions, makeQuestion(kind)] }))}
              >
                {label}
              </Button>
            ))}
          </div>
        </section>

        {error && (
          <p className="error-text" role="alert">
            {error}
          </p>
        )}
        <div className="workbook-editor-actions">
          <Button
            variant="text"
            disabled={busy}
            onClick={() => {
              remember('paper-draft', null);
              setDraft(emptyDraft(null));
            }}
          >
            清空重写
          </Button>
          <Button variant="filled" type="submit" disabled={busy || !draft.title.trim() || !draft.questions.length}>
            {busy ? '保存中…' : '保存并打开试卷'}
          </Button>
        </div>
      </form>
    </>
  );
}
