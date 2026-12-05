import { useCallback, useEffect, useState } from 'react';
import MathText from '../math-text';
import { ArtifactView } from '../presentation/ArtifactView';
import './studio-critique.css';

type Tab = 'studio' | 'curiosity' | 'autonomy';
type Lens = 'reviewer' | 'layperson' | 'future_maintainer';
type StudioProjectView = {
  id: string; title: string; stage: 'brief' | 'spine' | 'draft';
  brief: { goal: string }; spine: { thesisOrGoal: string } | null;
  drafts: { version: number; body: string; annotations: { id: string; layer: string; quote: string; observation: string; promptQuestion: string }[] }[];
  activeLens: Lens | null; summaryMarkdown: string; latestDiff: { summary: string } | null;
};
type CuriosityNoteView = { id: string; topic: string; excerpt: string };
type OpenQuestionView = { id: string; question: string; status: 'active' | 'archived' };
type AutonomyView = {
  decision: { calmLabel: string }; craftFirst: { prompt: string; escapeActionLabel: string };
  selfCheckLens: { id: string; veiledPrompt: string; revealActionLabel: string }[];
  soloFlight: { durationMinutes: number; exitActionLabel: string };
};

const TABS: readonly Tab[] = ['studio', 'curiosity', 'autonomy'];
const LENS_LABELS: Record<Lens, string> = { reviewer: '审稿人', layperson: '外行读者', future_maintainer: '半年后维护者' };
const STAGE_LABELS: Record<StudioProjectView['stage'], string> = { brief: '开题简报', spine: '已定主干', draft: '正文打磨' };
const LAYER_LABELS: Record<string, string> = { macro: '结构', meso: '段落', micro: '字句' };
const fetchJson = <T,>(url: string, fallback: T) => fetch(url).then(r => (r.ok ? r.json() : fallback)).catch(() => fallback);

export function StudioCritiqueSurface() {
  const [tab, setTab] = useState<Tab>('studio');
  const [projects, setProjects] = useState<StudioProjectView[]>([]);
  const [activeId, setActiveId] = useState('');
  const [draftText, setDraftText] = useState('');
  const [notes, setNotes] = useState<CuriosityNoteView[]>([]);
  const [questions, setQuestions] = useState<OpenQuestionView[]>([]);
  const [echoPrompt, setEchoPrompt] = useState<string | null>(null);
  const [topic, setTopic] = useState('');
  const [excerpt, setExcerpt] = useState('');
  const [openQ, setOpenQ] = useState('');
  const [autonomy, setAutonomy] = useState<AutonomyView | null>(null);
  const [overrideFull, setOverrideFull] = useState(false);
  const [soloActive, setSoloActive] = useState(false);
  const [revealedLens, setRevealedLens] = useState<Record<string, boolean>>({});
  const [status, setStatus] = useState('');

  const loadAll = useCallback(async (fullSupport: boolean) => {
    const [pRes, cRes, qRes, aRes] = await Promise.all([
      fetchJson<{ projects?: StudioProjectView[] }>('/api/studio-critique/projects', {}),
      fetchJson<{ notes?: CuriosityNoteView[]; echo?: { prompt?: string } }>('/api/curiosity/wilderness', {}),
      fetchJson<{ questions?: OpenQuestionView[] }>('/api/me/open-questions', {}),
      fetchJson<AutonomyView | null>(`/api/learner/autonomy-readiness?streak=4&accuracy=0.85&tactics=先画受力边界&override=${fullSupport ? 'full_support' : 'auto'}`, null),
    ]);
    const list = Array.isArray(pRes.projects) ? pRes.projects : [];
    setProjects(list);
    if (list[0] && !activeId) setActiveId(list[0].id);
    setNotes(Array.isArray(cRes.notes) ? cRes.notes : []);
    setEchoPrompt(cRes.echo?.prompt ?? null);
    setQuestions(Array.isArray(qRes.questions) ? qRes.questions : []);
    if (aRes) setAutonomy(aRes);
  }, [activeId]);

  useEffect(() => {
    void loadAll(overrideFull);
  }, [loadAll, overrideFull]);

  const active = projects.find(p => p.id === activeId) ?? projects[0] ?? null;
  const latestDraft = active?.drafts[active.drafts.length - 1] ?? null;

  const postJson = async (url: string, body: Record<string, unknown>, okMsg: string) => {
    try {
      const res = await fetch(url, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
      setStatus(res.ok ? okMsg : '操作未通过护栏校验，请检查主干设定或层级顺序。');
      if (res.ok) await loadAll(overrideFull);
    } catch {
      setStatus('网络暂时不太稳定，请稍后重试。');
    }
  };

  const requestFullSupport = () => {
    if (overrideFull) void loadAll(true);
    else setOverrideFull(true);
    setStatus('已切回全托陪伴模式，当前可直接获取完整分步引导。');
  };

  const submitCuriosity = async () => {
    if (!topic.trim() || !excerpt.trim()) return;
    await postJson('/api/curiosity/wilderness', { topic, excerpt, tags: ['wilderness'] }, '已收进好奇心旷野。');
    setTopic('');
    setExcerpt('');
  };

  return (
    <section className="sc-root" aria-label="精修工作室与好奇心旷野">
      <header className="sc-header">
        <div>
          <h1 className="sc-title">开放作品精修 · 好奇心旷野</h1>
          <p className="sc-sub">零打分污染 · 禁止全文代写 · 按需交权</p>
        </div>
        <div className="sc-tabs" role="tablist" aria-label="精修与探索模式">
          {TABS.map((key, i) => (
            <button key={key} type="button" role="tab" aria-selected={tab === key} tabIndex={tab === key ? 0 : -1}
              className={`sc-tab ${tab === key ? 'is-active' : ''}`} onClick={() => setTab(key)}
              onKeyDown={e => {
                const next = e.key === 'ArrowRight' ? (i + 1) % TABS.length
                  : e.key === 'ArrowLeft' ? (i - 1 + TABS.length) % TABS.length
                  : e.key === 'Home' ? 0 : e.key === 'End' ? TABS.length - 1 : -1;
                if (next < 0) return;
                e.preventDefault();
                setTab(TABS[next]!);
                (e.currentTarget.parentElement?.children[next] as HTMLElement | undefined)?.focus();
              }}>
              {key === 'studio' ? '精修工作室' : key === 'curiosity' ? '好奇心旷野' : '刻意脱拐'}
            </button>
          ))}
        </div>
      </header>
      {status ? <p className="sc-status" role="status" aria-live="polite">{status}</p> : null}

      {tab === 'studio' ? (
        <div className="sc-grid">
          <div className="sc-panel">
            <div className="sc-row">
              <select className="sc-select" aria-label="选择开放作品" value={active?.id ?? ''} onChange={e => setActiveId(e.target.value)}>
                {projects.map(p => <option key={p.id} value={p.id}>{p.title}（{STAGE_LABELS[p.stage] ?? p.stage}）</option>)}
              </select>
              <button type="button" className="sc-btn" onClick={() => postJson('/api/studio-critique/projects', { op: 'create', title: '新开放作品', kind: 'essay', goal: '聚焦核心论点与结构张力' }, '已创建作品简报。')}>新建作品</button>
            </div>
            {active ? (
              <>
                <div className="sc-markdown"><MathText text={active.summaryMarkdown} /></div>
                <div className="sc-lens-bar">
                  {(['reviewer', 'layperson', 'future_maintainer'] as const).map(lens => (
                    <button key={lens} type="button" className={`sc-chip ${active.activeLens === lens ? 'is-active' : ''}`}
                      onClick={() => postJson('/api/studio-critique/projects', { op: 'lens', id: active.id, lens }, '已切换读者透镜。')}>{LENS_LABELS[lens]}</button>
                  ))}
                </div>
                <textarea className="sc-textarea" aria-label="作品草稿内容" rows={5} value={draftText} onChange={e => setDraftText(e.target.value)} placeholder="在此打磨草稿（已定主干后可逐版迭代打磨）…" />
                <div className="sc-row">
                  <button type="button" className="sc-btn" onClick={() => postJson('/api/studio-critique/projects', { op: 'draft', id: active.id, body: draftText }, '已记录新稿版本。')}>提交新稿</button>
                  {active.latestDiff ? <span className="sc-diff">{active.latestDiff.summary}</span> : null}
                </div>
                <ArtifactView view={{ fallback: active.spine?.thesisOrGoal ?? active.brief.goal }} mount={null} onAction={() => {}} />
              </>
            ) : <p className="sc-empty">尚未开启作品，点上方「新建作品」从半页开题简报起步。</p>}
          </div>
          <aside className="sc-panel">
            <h2 className="sc-h2">分层红笔锚点（每轮 ≤ 3 处）</h2>
            {latestDraft?.annotations.length ? latestDraft.annotations.map(note => (
              <article key={note.id} className="sc-note">
                <span className="sc-badge">{LAYER_LABELS[note.layer.toLowerCase()] ?? '批注'}</span>
                <blockquote>{note.quote}</blockquote>
                <p>{note.observation}</p>
                <p className="sc-prompt">{note.promptQuestion}</p>
              </article>
            )) : <p className="sc-empty">红笔按「结构 → 段落 → 字句」依次标注最高杠杆锚点。</p>}
          </aside>
        </div>
      ) : null}

      {tab === 'curiosity' ? (
        <div className="sc-grid">
          <div className="sc-panel">
            <h2 className="sc-h2">无功利好奇心旷野（零打分 · 零复习债）</h2>
            {echoPrompt ? <div className="sc-echo">{echoPrompt}</div> : null}
            <input className="sc-input" aria-label="好奇心奇思主题" value={topic} onChange={e => setTopic(e.target.value)} placeholder="奇思主题（电影 / 鲁迅 / 街景 / 科学史）" />
            <textarea className="sc-textarea" aria-label="好奇心灵感摘录" rows={3} value={excerpt} onChange={e => setExcerpt(e.target.value)} placeholder="记下此刻的好奇，不进入复习待办…" />
            <button type="button" className="sc-btn" onClick={() => void submitCuriosity()}>收进旷野</button>
            <ul className="sc-list">{notes.map(n => <li key={n.id}><strong>{n.topic}</strong> — {n.excerpt}</li>)}</ul>
          </div>
          <aside className="sc-panel">
            <h2 className="sc-h2">常伴问题架（3–7 个长期大问题）</h2>
            <div className="sc-row">
              <input className="sc-input" aria-label="新增常伴大问题" value={openQ} onChange={e => setOpenQ(e.target.value)} placeholder="写下一个想陪你很久的问题…" />
              <button type="button" className="sc-btn" onClick={() => openQ.trim() && void postJson('/api/me/open-questions', { action: 'add', question: openQ }, '已添上常伴问题架。').then(() => setOpenQ(''))}>添上书架</button>
            </div>
            <ul className="sc-list">{questions.filter(q => q.status === 'active').map(q => <li key={q.id}>{q.question}</li>)}</ul>
          </aside>
        </div>
      ) : null}

      {tab === 'autonomy' ? (
        autonomy ? (
          <div className="sc-panel">
            <h2 className="sc-h2">刻意脱拐 · 当前陪伴档位：{autonomy.decision.calmLabel}</h2>
            <div className="sc-row">
              <button type="button" className="sc-btn" onClick={() => setOverrideFull(v => !v)}>{overrideFull ? '已切回全托（点此恢复自动）' : '切回全托陪伴'}</button>
              <button type="button" className="sc-chip" onClick={() => setSoloActive(v => !v)}>{soloActive ? autonomy.soloFlight.exitActionLabel : `开启独立实战演练（${autonomy.soloFlight.durationMinutes} 分钟）`}</button>
            </div>
            <div className="sc-note"><p>{autonomy.craftFirst.prompt}</p><button type="button" className="sc-chip" onClick={requestFullSupport}>{autonomy.craftFirst.escapeActionLabel}</button></div>
            {autonomy.selfCheckLens.map(item => (
              <div key={item.id} className="sc-note">
                <p>{revealedLens[item.id] ? '已展开完整批改建议（零惩罚）。' : item.veiledPrompt}</p>
                <button type="button" className="sc-chip" onClick={() => setRevealedLens(s => ({ ...s, [item.id]: true }))}>{item.revealActionLabel}</button>
              </div>
            ))}
          </div>
        ) : (
          <div className="sc-panel"><p className="sc-empty">正在读取当前陪伴档位…</p></div>
        )
      ) : null}
    </section>
  );
}

export default StudioCritiqueSurface;
