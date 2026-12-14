import { useCallback, useEffect, useRef, useState } from 'react';
import { api, ApiError, formatLearnerError } from '../api';
import { observedDeletionWatermark } from '../deletion-watermark';
import { showUndoToast } from '../ui/UndoToast';
import { ProcessTraceAnchorPill, type RevisionPair } from '../ui/ProcessTraceAnchorPill';
import { CuriosityEcho, exploreCuriosity, type Echo } from '../CuriosityEcho';
import MathText from '../math-text';
import { Banner, Button, Chip, ConnectedGroup, isImeComposing, SurfaceCard } from '../ui';
import { openDeskLens } from '../shell/desk-lens-events';
import { PressureEditor } from './PressureEditor';
import './studio-critique.css';

type Tab = 'studio' | 'curiosity' | 'autonomy';
type Lens = 'reviewer' | 'layperson' | 'future_maintainer';
type StudioProjectView = {
  rev?: number;
  id: string;
  title: string;
  kind?: 'essay' | 'code' | 'research' | 'project';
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
  revisionPairs?: RevisionPair[];
  allowedNextLayers?: string[];
  latestDiff: { summary: string } | null;
};
type CuriosityNoteView = { id: string; topic: string; excerpt: string };
type Shelf = { pages?: { title: string }[]; legacyNotes?: { title: string }[] };
type AutonomyView = {
  decision: { calmLabel: string };
  craftFirst: { prompt: string; escapeActionLabel: string };
  selfCheckLens: { id: string; veiledPrompt: string; revealActionLabel: string }[];
  soloFlight: { durationMinutes: number; exitActionLabel: string };
};

function lensLabel(lens: Lens, kind: StudioProjectView['kind']) {
  if (lens === 'future_maintainer') return kind === 'code' ? '半年后维护者' : '半年后的自己';
  return lens === 'reviewer' ? '审稿人' : '外行读者';
}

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
    echo: Echo | null;
    autonomy: AutonomyView | null;
  }>({ projects: [], notes: [], echo: null, autonomy: null });
  const [activeId, setActiveId] = useState('');
  const [title, setTitle] = useState<string | null>(null);
  const [creating, setCreating] = useState(false);
  const [composing, setComposing] = useState(false);
  const [forms, setForms] = useState({ draftText: '', openQ: '' });
  const [autonomyUi, setAutonomyUi] = useState<{ overrideFull: boolean; soloActive: boolean; revealed: Record<string, boolean> }>({
    overrideFull: false,
    soloActive: false,
    revealed: {},
  });
  const [status, setStatus] = useState('');

  const latestLoad = useRef(0);
  const latestProjects = useRef(0);
  const writtenProjects = useRef(new Map<string, { epoch: number; project: StudioProjectView }>());
  const projectWriteTail = useRef<Promise<unknown>>(Promise.resolve());
  const latestCuriosity = useRef(0);
  const activeIdRef = useRef(activeId);
  activeIdRef.current = activeId;

  const loadCuriosity = useCallback(async (project?: StudioProjectView) => {
    const load = ++latestCuriosity.current;
    const shelf = project ? undefined : await safeApi<Shelf>('/textbooks', {});
    const recent = shelf?.pages?.[0] ?? shelf?.legacyNotes?.[0];
    const keywords = project ? [project.title, project.brief.goal].join(',') : recent?.title;
    const query = new URLSearchParams(keywords ? { keywords } : { context: 'recent' });
    const cRes = await safeApi<{ notes?: CuriosityNoteView[]; echo?: Echo }>(`/curiosity/wilderness?${query}`, {});
    if (load !== latestCuriosity.current) return;
    setData(prev => ({
      ...prev,
      notes: Array.isArray(cRes.notes) ? cRes.notes : [],
      echo: cRes.echo ?? null,
    }));
  }, []);

  const loadAll = useCallback(async (fullSupport: boolean) => {
    const load = ++latestLoad.current;
    const projectsEpoch = latestProjects.current;
    const [pRes, aRes] = await Promise.all([
      safeApi<{ projects?: StudioProjectView[] }>('/studio-critique/projects', {}),
      safeApi<AutonomyView | null>(
        `/learner/autonomy-readiness?override=${fullSupport ? 'full_support' : 'auto'}`,
        null,
      ),
    ]);
    if (load !== latestLoad.current) return;
    const fetched = Array.isArray(pRes.projects) ? pRes.projects : [];
    const merged = fetched.map(item => {
      const newer = writtenProjects.current.get(item.id);
      return newer && newer.epoch > projectsEpoch ? newer.project : item;
    });
    for (const [pid, entry] of writtenProjects.current) {
      if (entry.epoch > projectsEpoch && !merged.some(item => item.id === pid)) {
        merged.push(entry.project);
      }
    }
    setData(prev => ({
      ...prev,
      projects: merged,
      autonomy: aRes ?? prev.autonomy,
    }));
    if (projectsEpoch === latestProjects.current) {
      const project = merged.find(p => p.id === activeIdRef.current) ?? merged[0];
      await loadCuriosity(project);
    }
  }, [loadCuriosity]);

  useEffect(() => {
    void loadAll(autonomyUi.overrideFull);
  }, [loadAll, autonomyUi.overrideFull]);

  const active = data.projects.find(p => p.id === activeId) ?? data.projects[0] ?? null;
  const latestDraft = active?.drafts.at(-1) ?? null;
  const outline = forms.draftText.split(/\r?\n/).map(line => line.trim()).filter(Boolean);
  const nextLayer = active?.allowedNextLayers?.at(-1)?.toLowerCase()
    ?? (latestDraft && !latestDraft.annotations.length ? 'macro' : undefined);
  const canCritique = latestDraft && nextLayer && !latestDraft.annotations.some(note => note.layer.toLowerCase() === nextLayer);

  async function postAction(path: string, body: Record<string, unknown>, okMsg: string) {
    const run = async () => {
      try {
        const current = typeof body.id === 'string' ? writtenProjects.current.get(body.id)?.project : undefined;
        const expectedRev = body.id === active?.id ? Math.max(current?.rev ?? 0, active?.rev ?? 0) : 0;
        const result = await api<{ project?: StudioProjectView; undo_token?: string }>(path, {
          method: 'POST', body: expectedRev ? { ...body, expectedRev } : body,
        });
        const project = result?.project;
        if (project) {
          const token = result.undo_token;
          const deletionWatermark = observedDeletionWatermark();
          if (token) showUndoToast({
            phase: 'success', message: okMsg, undoToken: token, undoLabel: '撤回',
            onUndo: async () => {
              try {
                await api(`/commands/${encodeURIComponent(token)}/undo`, { method: 'POST', body: { deletionWatermark } });
                writtenProjects.current.delete(project.id);
                showUndoToast({ phase: 'success', message: '已撤回这次修改。', durationMs: 2800 });
                setStatus('已撤回这次修改。');
                await loadAll(autonomyUi.overrideFull);
              } catch (error) {
                showUndoToast({ phase: 'error', message: formatLearnerError(error, '作品已有新修改，请刷新后查看。') });
              }
            },
          });
          const epoch = ++latestProjects.current;
          writtenProjects.current.set(project.id, { epoch, project });
          if (body.op === 'create') {
            setActiveId(project.id);
            void loadCuriosity(project);
          }
          setData(prev => ({
            ...prev,
            projects: prev.projects.some(item => item.id === project.id)
              ? prev.projects.map(item => item.id === project.id ? project : item)
              : [...prev.projects, project],
          }));
        }
        if (body.op === 'lock_spine' || body.op === 'create') setForms(f => ({ ...f, draftText: '' }));
        setStatus(okMsg);
        if (!project) await loadAll(autonomyUi.overrideFull);
        return true;
      } catch (err) {
        if (err instanceof ApiError && err.status === 409) {
          setStatus('作品已有新修改，请核对最新内容后再提交。');
          await loadAll(autonomyUi.overrideFull);
          return false;
        }
        setStatus(err instanceof ApiError ? '这次没能保存，请检查作品主干或批注顺序。' : '网络暂时不太稳定，请稍后重试。');
        return false;
      }
    };
    if (path !== '/studio-critique/projects') return run();
    const next = projectWriteTail.current.then(run, run);
    projectWriteTail.current = next;
    return next;
  }

  async function createProject() {
    if (!title?.trim() || composing || creating) return;
    setCreating(true);
    const created = await postAction('/studio-critique/projects', {
      op: 'create', title: title.trim(), kind: 'essay', goal: '聚焦核心论点与结构张力',
    }, '已创建作品简报。');
    setCreating(false);
    if (created) setTitle(null);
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
            {active && <ConnectedGroup ariaLabel="选择开放作品" size="sm" roving value={active.id}
              options={data.projects.map(p => ({ value: p.id, label: `${p.title}（${STAGE_LABELS[p.stage]}）`, disabled: creating }))}
              onChange={id => {
                setActiveId(id);
                setForms(f => ({ ...f, draftText: '' }));
                void loadCuriosity(data.projects.find(p => p.id === id));
              }} />}
            {title === null ? (
              <Button size="sm" onClick={() => setTitle('')}>新建作品</Button>
            ) : (
              <div className="sc-row">
                <input autoFocus className="sc-field" aria-label="作品标题" placeholder="给这篇作品起个标题" value={title}
                  disabled={creating} onChange={e => setTitle(e.currentTarget.value)}
                  onCompositionStart={() => setComposing(true)} onCompositionEnd={() => setComposing(false)}
                  onKeyDown={e => {
                    if (composing || isImeComposing(e)) return;
                    if (e.key === 'Enter') void createProject();
                    if (e.key === 'Escape') setTitle(null);
                  }} />
                <Button size="sm" loading={creating} disabled={!title.trim() || composing}
                  onClick={createProject}>确认创建</Button>
                <Button size="sm" variant="text" disabled={creating}
                  onClick={() => { setComposing(false); setTitle(null); }}>取消</Button>
              </div>
            )}
            {active ? (
              <>
                <div className="sc-markdown">
                  <MathText text={active.summaryMarkdown} />
                </div>
                <div className="sc-row">
                  {active.stage === 'brief' && (
                    <Button size="sm" variant="tonal" onClick={() => openDeskLens('companion', {
                      title: active.title, prompt: '请和我做一次开题压力测试，换个角度问问我的想法。一次只问一题，我可以跳过。',
                      summary: '作品目标：' + active.brief.goal,
                    })}>和同伴聊聊开题思路</Button>
                  )}
                  {(['reviewer', 'layperson', 'future_maintainer'] as const).map(lens => (
                    <Chip
                      key={lens}
                      selected={active.activeLens === lens}
                      onClick={() => void postAction('/studio-critique/projects', { op: 'lens', id: active.id, lens }, '已切换读者视角。')}
                    >
                      {lensLabel(lens, active.kind)}
                    </Chip>
                  ))}
                </div>
                {active.stage === 'brief' && outline.length < 3 && (
                  <p className="sc-muted" id="studio-spine-hint">
                    先写一行核心论点，再分行写至少两个结构要点。锁定主干后就能提交新稿。
                  </p>
                )}
                <PressureEditor key={active.id} scope={active.stage} projectKind={active.kind}
                  className="sc-field"
                  aria-label={active.stage === 'brief' ? '作品主干' : '作品草稿内容'}
                  aria-describedby={active.stage === 'brief' && outline.length < 3 ? 'studio-spine-hint' : undefined}
                  rows={5}
                  value={forms.draftText}
                  onValue={draftText => setForms(f => ({ ...f, draftText }))}
                  placeholder={active.stage === 'brief' ? '首行写核心论点，再分行列出至少两个结构要点。' : '在此打磨草稿…'}
                />
                <div className="sc-row">
                  {active.stage === 'brief' ? (
                    <Button variant="filled" size="sm" disabled={outline.length < 3}
                      onClick={() => void postAction('/studio-critique/projects', {
                        op: 'lock_spine', id: active.id, thesis: outline[0], structureNodes: outline.slice(1),
                      }, '已锁定作品主干，可以提交初稿。')}>确认并锁定主干</Button>
                  ) : (
                    <Button variant="filled" size="sm" disabled={!forms.draftText.trim()}
                      onClick={() => void postAction('/studio-critique/projects', {
                        op: 'draft', id: active.id, body: forms.draftText,
                      }, '已记录新稿版本。')}>提交新稿</Button>
                  )}
                  {active.latestDiff && <span className="sc-muted">{active.latestDiff.summary}</span>}
                </div>
                <p className="sc-muted">当前主线：{active.spine?.thesisOrGoal ?? active.brief.goal}</p>
              </>
            ) : (
              <p className="sc-muted">尚未开启作品，点上方「新建作品」从半页开题简报起步。</p>
            )}
          </SurfaceCard>
          <SurfaceCard as="aside" tone="low" className="sc-panel">
            <h2 className="sc-h2">红笔批注（每轮最多 3 处）</h2>
            {active && canCritique && (
              <Button size="sm" variant="tonal" onClick={() => void postAction('/studio-critique/projects', {
                op: 'critique', id: active.id, layer: nextLayer,
              }, '已为本稿标注修改建议。')}>请求{LAYER_LABELS[nextLayer]}批注</Button>
            )}
            {active?.revisionPairs?.map(({ ref, summary }) => (
              <article key={ref.noteId} className="sc-note">
                <p>{summary}</p>
                <ProcessTraceAnchorPill trace={ref} />
              </article>
            ))}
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
              <p className="sc-muted">按「结构 → 段落 → 字句」挑出最值得先改的 3 处。</p>
            )}
          </SurfaceCard>
        </div>
      )}

      {tab === 'curiosity' && (
        <SurfaceCard tone="low" className="sc-panel">
          <h2 className="sc-h2">好奇心抽屉</h2>
          {data.echo && (
            <CuriosityEcho key={data.echo.noteId} echo={data.echo} context={active?.title ?? '随手灵感'}
              onArchive={id => setData(prev => ({ ...prev, echo: null, notes: prev.notes.filter(n => n.id !== id) }))} />
          )}
          <div className="sc-row">
            <input className="sc-field" aria-label="随手灵感" maxLength={240} value={forms.openQ}
              onChange={e => setForms(f => ({ ...f, openQ: e.target.value }))} placeholder="写下一个想慢慢琢磨的问题…" />
            <Button variant="tonal" size="sm" disabled={!forms.openQ.trim()} onClick={async () => {
              const body = { action: 'add', question: forms.openQ, purpose: 'curiosity' };
              if (await postAction('/me/open-questions', body, '已放进好奇心抽屉。')) {
                setForms(f => f.openQ === body.question ? { ...f, openQ: '' } : f);
              }
            }}>记下来</Button>
          </div>
          {data.notes.map(n => (
            <article key={n.id} className="sc-note">
              <strong>{n.topic}</strong>
              {n.excerpt && <p>{n.excerpt}</p>}
              <Button type="button" size="sm" variant="text"
                onClick={() => exploreCuriosity(n.topic, active?.title ?? '随手灵感', n.excerpt)}>和同伴一起探索</Button>
            </article>
          ))}
        </SurfaceCard>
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
