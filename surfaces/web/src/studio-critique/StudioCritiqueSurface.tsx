import { useCallback, useEffect, useState } from 'react';
import { api, ApiError } from '../api';
import { openDeskLens } from '../shell/desk-lens-events';
import MathText from '../math-text';
import { Banner, Button, Chip, ConnectedGroup, SurfaceCard } from '../ui';
import './studio-critique.css';

type Tab = 'studio' | 'curiosity' | 'autonomy';
type Lens = 'reviewer' | 'layperson' | 'future_maintainer';
type StudioProjectView = {
  id: string;
  title: string;
  stage: 'brief' | 'spine' | 'draft';
  brief: { goal: string };
  spine: { thesisOrGoal: string } | null;
  drafts: {
    version: number;
    body: string;
    annotations: { id: string; layer: string; quote: string; observation: string; promptQuestion: string }[];
  }[];
  activeLens: Lens | null;
  summaryMarkdown: string;
  latestDiff: { summary: string } | null;
};
type CuriosityNoteView = { id: string; topic: string; excerpt: string };
type OpenQuestionView = { id: string; question: string; status: 'active' | 'archived' };
type AutonomyView = {
  decision: { calmLabel: string };
  craftFirst: { prompt: string; escapeActionLabel: string };
  selfCheckLens: { id: string; veiledPrompt: string; revealActionLabel: string }[];
  soloFlight: { durationMinutes: number; exitActionLabel: string };
};

const LENS_LABELS: Record<Lens, string> = { reviewer: '审稿人', layperson: '外行读者', future_maintainer: '半年后维护者' };
const STAGE_LABELS: Record<StudioProjectView['stage'], string> = { brief: '开题简报', spine: '已定主干', draft: '正文打磨' };
const LAYER_LABELS: Record<string, string> = { macro: '结构', meso: '段落', micro: '字句' };
const TAB_OPTIONS: { value: Tab; label: string }[] = [
  { value: 'studio', label: '作品打磨' },
  { value: 'curiosity', label: '随手灵感' },
  { value: 'autonomy', label: '独立演练' },
];

const safeApi = <T,>(path: string, fallback: T) => api<T>(path, { cache: 'no-store' }).catch(() => fallback);

export function StudioCritiqueSurface() {
  const [tab, setTab] = useState<Tab>('studio');
  const [data, setData] = useState<{
    projects: StudioProjectView[];
    notes: CuriosityNoteView[];
    questions: OpenQuestionView[];
    echoPrompt: string | null;
    autonomy: AutonomyView | null;
  }>({ projects: [], notes: [], questions: [], echoPrompt: null, autonomy: null });
  const [activeId, setActiveId] = useState('');
  const [forms, setForms] = useState({ draftText: '', topic: '', excerpt: '', openQ: '' });
  const [autonomyUi, setAutonomyUi] = useState<{ overrideFull: boolean; soloActive: boolean; revealed: Record<string, boolean> }>({
    overrideFull: false,
    soloActive: false,
    revealed: {},
  });
  const [status, setStatus] = useState('');

  const loadAll = useCallback(async (fullSupport: boolean) => {
    const [pRes, cRes, qRes, aRes] = await Promise.all([
      safeApi<{ projects?: StudioProjectView[] }>('/studio-critique/projects', {}),
      safeApi<{ notes?: CuriosityNoteView[]; echo?: { prompt?: string } }>('/curiosity/wilderness', {}),
      safeApi<{ questions?: OpenQuestionView[] }>('/me/open-questions', {}),
      safeApi<AutonomyView | null>(
        `/learner/autonomy-readiness?streak=4&accuracy=0.85&tactics=先画受力边界&override=${fullSupport ? 'full_support' : 'auto'}`,
        null,
      ),
    ]);
    const projects = Array.isArray(pRes.projects) ? pRes.projects : [];
    setData(prev => ({
      projects,
      notes: Array.isArray(cRes.notes) ? cRes.notes : [],
      questions: Array.isArray(qRes.questions) ? qRes.questions : [],
      echoPrompt: cRes.echo?.prompt ?? null,
      autonomy: aRes ?? prev.autonomy,
    }));
    if (projects[0]) setActiveId(prev => prev || projects[0]!.id);
  }, []);

  useEffect(() => {
    void loadAll(autonomyUi.overrideFull);
  }, [loadAll, autonomyUi.overrideFull]);

  const active = data.projects.find(p => p.id === activeId) ?? data.projects[0] ?? null;
  const latestDraft = active?.drafts.at(-1) ?? null;

  async function postAction(path: string, body: Record<string, unknown>, okMsg: string) {
    try {
      await api(path, { method: 'POST', body });
      setStatus(okMsg);
      await loadAll(autonomyUi.overrideFull);
    } catch (err) {
      setStatus(err instanceof ApiError ? '操作未通过护栏校验，请检查主干设定或层级顺序。' : '网络暂时不太稳定，请稍后重试。');
    }
  }

  return (
    <section className="sc-root" aria-label="长文打磨与随手灵感">
      <header className="sc-header">
        <div>
          <h1 className="sc-title">长文打磨与随手灵感</h1>
          <p className="sc-sub">逐稿批注修改作文或代码，随手记录不计入复习计划的问题。</p>
        </div>
        <ConnectedGroup role="tablist" size="sm" ariaLabel="工作区模式"
          className="sc-tabs"
          value={tab} onChange={setTab} options={TAB_OPTIONS} />
      </header>
      {status && <Banner tone="info">{status}</Banner>}

      {tab === 'studio' && (
        <div className="sc-grid">
          <SurfaceCard tone="low" className="sc-panel">
            <div className="sc-row">
              {data.projects.length > 0 && (
                <select className="sc-select" aria-label="选择开放作品" value={active?.id ?? ''} onChange={e => setActiveId(e.target.value)}>
                {data.projects.map(p => (
                  <option key={p.id} value={p.id}>
                    {p.title}（{STAGE_LABELS[p.stage] ?? p.stage}）
                  </option>
                ))}
              </select>
              )}
              <Button
                variant="filled"
                size="sm"
                onClick={() =>
                  void postAction(
                    '/studio-critique/projects',
                    { op: 'create', title: '新开放作品', kind: 'essay', goal: '聚焦核心论点与结构张力' },
                    '已创建作品简报。',
                  )
                }
              >
                新建作品
              </Button>
            </div>
            {active ? (
              <>
                <div className="sc-markdown">
                  <MathText text={active.summaryMarkdown} />
                </div>
                <div className="sc-row">
                  {(['reviewer', 'layperson', 'future_maintainer'] as const).map(lens => (
                    <Chip
                      key={lens}
                      selected={active.activeLens === lens}
                      onClick={() => void postAction('/studio-critique/projects', { op: 'lens', id: active.id, lens }, '已切换读者透镜。')}
                    >
                      {LENS_LABELS[lens]}
                    </Chip>
                  ))}
                </div>
                <textarea
                  className="sc-field"
                  aria-label="作品草稿内容"
                  rows={5}
                  value={forms.draftText}
                  onChange={e => setForms(f => ({ ...f, draftText: e.target.value }))}
                  placeholder="在此打磨草稿（已定主干后可逐版迭代打磨）…"
                />
                <div className="sc-row">
                  <Button
                    variant="filled"
                    size="sm"
                    onClick={() =>
                      void postAction(
                        '/studio-critique/projects',
                        { op: 'draft', id: active.id, body: forms.draftText },
                        '已记录新稿版本。',
                      )
                    }
                  >
                    提交新稿
                  </Button>
                  {active.latestDiff && <span className="sc-muted">{active.latestDiff.summary}</span>}
                </div>
                <p className="sc-muted">当前主线：{active.spine?.thesisOrGoal ?? active.brief.goal}</p>
              </>
            ) : (
              <p className="sc-muted">尚未开启作品，点上方「新建作品」从半页开题简报起步。</p>
            )}
          </SurfaceCard>
          <SurfaceCard as="aside" tone="low" className="sc-panel">
            <h2 className="sc-h2">分层红笔锚点（每轮 ≤ 3 处）</h2>
            {latestDraft?.annotations.length ? (
              latestDraft.annotations.map(note => (
                <article key={note.id} className="sc-note">
                  <Chip>{LAYER_LABELS[note.layer.toLowerCase()] ?? '批注'}</Chip>
                  <blockquote>{note.quote}</blockquote>
                  <p>{note.observation}</p>
                  <p className="sc-muted">{note.promptQuestion}</p>
                </article>
              ))
            ) : (
              <p className="sc-muted">红笔按「结构 → 段落 → 字句」依次标注最高杠杆锚点。</p>
            )}
          </SurfaceCard>
        </div>
      )}

      {tab === 'curiosity' && (
        <div className="sc-grid">
          <SurfaceCard tone="low" className="sc-panel">
            <h2 className="sc-h2">随手灵感（不打分、不进复习计划）</h2>
            {data.echoPrompt && <div className="sc-note">{data.echoPrompt}</div>}
            <input
              className="sc-field"
              aria-label="灵感主题"
              value={forms.topic}
              onChange={e => setForms(f => ({ ...f, topic: e.target.value }))}
              placeholder="主题（例如：一道妙解、一篇短评、一个物理现象）"
            />
            <textarea
              className="sc-field"
              aria-label="灵感摘录"
              rows={3}
              value={forms.excerpt}
              onChange={e => setForms(f => ({ ...f, excerpt: e.target.value }))}
              placeholder="随手记下想法，不会自动变成复习待办…"
            />
            <div className="sc-row">
              <Button
              variant="filled"
              size="sm"
              onClick={async () => {
                if (!forms.topic.trim() || !forms.excerpt.trim()) return;
                await postAction(
                  '/curiosity/wilderness',
                  { topic: forms.topic, excerpt: forms.excerpt, tags: ['wilderness'] },
                  '已保存到灵感本。',
                );
                setForms(f => ({ ...f, topic: '', excerpt: '' }));
              }}
            >
              记下来
            </Button>
            </div>
            <ul className="sc-list">
              {data.notes.map(n => (
                <li key={n.id}>
                  <strong>{n.topic}</strong> — {n.excerpt}
                </li>
              ))}
            </ul>
          </SurfaceCard>
          <SurfaceCard as="aside" tone="low" className="sc-panel">
            <h2 className="sc-h2">长期想弄懂的问题</h2>
            <div className="sc-row">
              <input
                className="sc-field sc-select"
                aria-label="新增长期问题"
                value={forms.openQ}
                onChange={e => setForms(f => ({ ...f, openQ: e.target.value }))}
                placeholder="写下一个想慢慢琢磨的问题…"
              />
              <Button
                variant="filled"
                size="sm"
                onClick={() =>
                  forms.openQ.trim() &&
                  void postAction('/me/open-questions', { action: 'add', question: forms.openQ }, '已添加到问题清单。').then(() =>
                    setForms(f => ({ ...f, openQ: '' })),
                  )
                }
              >
                添加
              </Button>
            </div>
            <ul className="sc-list">
              {data.questions
                .filter(q => q.status === 'active')
                .map(q => (
                  <li key={q.id}>
                    {q.question}
                    <Button type="button" size="sm" variant="text"
                      onClick={() => openDeskLens('companion', { title: '好奇心旷野', prompt: q.question })}>
                      和同伴一起探索
                    </Button>
                  </li>
                ))}
            </ul>
          </SurfaceCard>
        </div>
      )}

      {tab === 'autonomy' && (
        <SurfaceCard tone="low" className="sc-panel">
          {data.autonomy ? (
            <>
              <h2 className="sc-h2">独立演练 · 当前陪伴档位：{data.autonomy.decision.calmLabel}</h2>
              <div className="sc-row">
                <Button variant="filled" size="sm" onClick={() => setAutonomyUi(s => ({ ...s, overrideFull: !s.overrideFull }))}>
                  {autonomyUi.overrideFull ? '已切回全托（点此恢复自动）' : '切回全托陪伴'}
                </Button>
                <Button variant="tonal" size="sm" onClick={() => setAutonomyUi(s => ({ ...s, soloActive: !s.soloActive }))}>
                  {autonomyUi.soloActive
                    ? data.autonomy.soloFlight.exitActionLabel
                    : `开启独立实战演练（${data.autonomy.soloFlight.durationMinutes} 分钟）`}
                </Button>
              </div>
              <div className="sc-note">
                <p>{data.autonomy.craftFirst.prompt}</p>
                <Button
                  variant="tonal"
                  size="sm"
                  onClick={() => {
                    if (autonomyUi.overrideFull) void loadAll(true);
                    else setAutonomyUi(s => ({ ...s, overrideFull: true }));
                    setStatus('已切回全托陪伴模式，当前可直接获取完整分步引导。');
                  }}
                >
                  {data.autonomy.craftFirst.escapeActionLabel}
                </Button>
              </div>
              {data.autonomy.selfCheckLens.map(item => (
                <div key={item.id} className="sc-note">
                  <p>{autonomyUi.revealed[item.id] ? '已展开完整批改建议（零惩罚）。' : item.veiledPrompt}</p>
                  <Button
                    variant="tonal"
                    size="sm"
                    onClick={() => setAutonomyUi(s => ({ ...s, revealed: { ...s.revealed, [item.id]: true } }))}
                  >
                    {item.revealActionLabel}
                  </Button>
                </div>
              ))}
            </>
          ) : (
            <p className="sc-muted">正在读取当前陪伴档位…</p>
          )}
        </SurfaceCard>
      )}
    </section>
  );
}

export default StudioCritiqueSurface;
