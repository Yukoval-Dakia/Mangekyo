import { useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react';
import {
  api, ApiError, AUTH_REQUIRED_EVENT, AUTH_RESTORED_EVENT, formatLearnerError, isAuthRequired, requestId,
} from '../api';
import { latestKey, observedDeletionWatermark, subscribeDeletionWatermark, subscribeMaterialAccess } from '../deletion-watermark';
import { dismissUndoToast, showUndoToast } from '../ui/UndoToast';
import { ProcessTraceAnchorPill, type RevisionPair } from '../ui/ProcessTraceAnchorPill';
import {
  classifyCuriositySaveError, CuriosityEcho, exploreCuriosity, readPendingCuriosity, sameCuriosityPayload,
  writePendingCuriosity, type Echo, type PendingCuriositySave,
} from '../CuriosityEcho';
import MathText from '../math-text';
import { Banner, Button, Chip, ConnectedGroup, isImeComposing, SurfaceCard, useLiveResource } from '../ui';
import { CARE_PAUSE_CHANGED_EVENT } from '../shell/care-pause';
import { openDeskLens } from '../shell/desk-lens-events';
import { PressureEditor } from './PressureEditor';
import './studio-critique.css';

type Tab = 'studio' | 'curiosity' | 'autonomy';
type Lens = 'reviewer' | 'layperson' | 'future_maintainer';
type StudioProjectView = {
  rev: number;
  id: string;
  title: string;
  kind?: 'essay' | 'code' | 'research' | 'project';
  stage: 'brief' | 'spine' | 'draft';
  brief: { goal: string };
  spine: { thesisOrGoal: string; structureNodes: string[] } | null;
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
  craftFirst: { enabled: boolean; prompt: string };
  selfCheckLens: { id: string; veiledPrompt: string }[];
  soloFlight: { state: 'candidate'; blockedReason: null } | { state: 'blocked'; blockedReason: 'care_paused' | 'tired_night' };
};

function watchCarePause(reload: () => void) {
  const refresh = () => reload();
  window.addEventListener(CARE_PAUSE_CHANGED_EVENT, refresh);
  return () => window.removeEventListener(CARE_PAUSE_CHANGED_EVENT, refresh);
}

function AutonomyPanel() {
  const { data, error, refreshing } = useLiveResource<AutonomyView>({
    fetcher: signal => {
      const zone = encodeURIComponent(Intl.DateTimeFormat().resolvedOptions().timeZone || 'UTC');
      return api(`/learner/autonomy-readiness?timeZone=${zone}`, { signal, cache: 'no-store' });
    },
    pollIntervalMs: 60_000, refreshOnFocus: true, watchDeletionWatermark: true, keepStaleOnError: false, subscribe: watchCarePause,
  });
  return (
    <SurfaceCard tone="low" className="sc-panel">
      <h2 className="sc-h2">独立演练建议</h2>
      {error ? <p role="alert">暂时无法读取建议，仍可直接求助。</p>
        : !data || refreshing ? <p className="sc-muted">正在读取建议…</p>
        : data.soloFlight.state === 'blocked' ? (
          <p role="status">{data.soloFlight.blockedReason === 'care_paused'
            ? '照护已暂停，暂不安排独立演练。'
            : '夜间暂不安排独立演练，先休息吧。'}</p>
        ) : (
          <>
            <p role="status">建议采用「{data.decision.calmLabel}」。这里只提供建议，不会计时或静音同伴。</p>
            {data.craftFirst.enabled && <p className="sc-note">{data.craftFirst.prompt}</p>}
            {data.selfCheckLens.map(item => <p key={item.id} className="sc-note">{item.veiledPrompt}</p>)}
          </>
        )}
      <Button variant="tonal" size="sm" onClick={() => openDeskLens('companion')}>向同伴求助</Button>
    </SurfaceCard>
  );
}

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

type ProjectEdit = {
  text: string;
  baseRev: number;
  sourceVersion?: number | undefined;
  brief: boolean;
  requestId?: string | undefined;
  saving?: boolean;
  conflict?: { after: number; submitted: string };
};

const STUDIO_CURIOSITY_KEY = 'mangekyo:pending-curiosity:studio';
type CuriosityStatus = {
  readonly phase: 'saved' | 'saved_refresh_failed' | 'refresh_failed' | 'uncertain' | 'rejected';
  readonly message: string;
};

function DraftHistory({ project, blocked, resume }: {
  project: StudioProjectView;
  blocked: boolean;
  resume: (draft: StudioProjectView['drafts'][number]) => void;
}) {
  const [index, setIndex] = useState(project.drafts.length - 1);
  const draft = project.drafts[index];
  if (!draft) return null;
  return (
    <details className="sc-history">
      <summary>查看已保存的正文 · 共 {project.drafts.length} 版</summary>
      <div className="sc-note">
        <select className="sc-field" aria-label="已保存版本" value={index}
          onChange={event => setIndex(Number(event.currentTarget.value))}>
          {project.drafts.map((item, i) => (
            <option key={item.version} value={i}>正文 v{item.version}{i === project.drafts.length - 1 ? '（当前版）' : ''}</option>
          ))}
        </select>
        <pre className="sc-body">{draft.body}</pre>
        <span className="sc-muted">
          {blocked ? '请先处理编辑区的未交稿，再从这里接写。' : '接写只载入编辑区。提交后会新增一版，保留原文。'}
        </span>
        <Button size="sm" variant="tonal" disabled={blocked} onClick={() => resume(draft)}>
          从 v{draft.version} 接写
        </Button>
      </div>
    </details>
  );
}

function ConflictReview({ project, edit, valid, submit, discard }: {
  project: StudioProjectView;
  edit: ProjectEdit;
  valid: boolean;
  submit: (reviewedRev: number) => void;
  discard: () => void;
}) {
  const [checked, setChecked] = useState(false);
  const draft = project.drafts.at(-1);
  const spine = project.spine;
  const remote = draft?.body ?? (spine ? [spine.thesisOrGoal, ...spine.structureNodes].join('\n') : project.brief.goal);
  const sameStage = edit.brief === (project.stage === 'brief');
  return (
    <div className="sc-note">
      <strong>远端修订 {project.rev} · {draft ? `正文 v${draft.version}` : spine ? '已锁定的主干' : '作品目标'}</strong>
      <textarea className="sc-field" readOnly rows={5} aria-label="远端内容" value={remote} />
      {sameStage
        ? <span>{edit.brief ? '请核对后再锁定主干。' : '可在上方合并修改。另存新版会让你的稿子成为当前稿，旧版仍保留。'}</span>
        : <span>作品阶段已改变。请先复制要保留的内容，再放弃本地修改。</span>}
      <label>
        <input type="checkbox" checked={checked} disabled={edit.saving}
          onChange={event => setChecked(event.currentTarget.checked)} />
        我已核对本地稿和远端修订 {project.rev}
      </label>
      <div className="sc-row">
        {sameStage && (
          <Button size="sm" disabled={!checked || edit.saving || !valid}
            onClick={() => submit(project.rev)}>
            {edit.brief ? '确认并锁定主干' : edit.text === edit.conflict?.submitted ? '以我的稿另存新版' : '提交合并稿'}
          </Button>
        )}
        <Button size="sm" variant="text" disabled={!checked || edit.saving} onClick={discard}>放弃本地修改</Button>
      </div>
    </div>
  );
}

export function StudioCritiqueSurface() {
  // The host serves one learner per session. Never carry even matching project IDs through a new session.
  const [session, setSession] = useState(0);
  const [locked, setLocked] = useState(isAuthRequired);
  useLayoutEffect(() => {
    const reset = () => {
      writePendingCuriosity(STUDIO_CURIOSITY_KEY, null);
      setSession(previous => previous + 1);
    };
    const lock = () => { setLocked(true); reset(); };
    const unlock = () => { setLocked(false); reset(); };
    const clear = (event: StorageEvent) => {
      if (event.key === null || (event.key === latestKey && event.newValue === null)) reset();
    };
    window.addEventListener(AUTH_REQUIRED_EVENT, lock);
    window.addEventListener(AUTH_RESTORED_EVENT, unlock);
    window.addEventListener('storage', clear);
    return () => {
      window.removeEventListener(AUTH_REQUIRED_EVENT, lock);
      window.removeEventListener(AUTH_RESTORED_EVENT, unlock);
      window.removeEventListener('storage', clear);
    };
  }, []);
  return locked ? null : <StudioSession key={session} />;
}

function StudioSession() {
  const [tab, setTab] = useState<Tab>('studio');
  const [data, setData] = useState<{
    projects: StudioProjectView[];
    notes: CuriosityNoteView[];
    echo: Echo | null;
  }>({ projects: [], notes: [], echo: null });
  const [activeId, setActiveId] = useState('');
  const [title, setTitle] = useState<string | null>(null);
  const [creating, setCreating] = useState(false);
  const [composing, setComposing] = useState(false);
  const restoredCuriosity = useRef<PendingCuriositySave | null | undefined>(undefined);
  if (restoredCuriosity.current === undefined) restoredCuriosity.current = readPendingCuriosity(STUDIO_CURIOSITY_KEY);
  const [openQ, setOpenQ] = useState(() => restoredCuriosity.current?.question ?? '');
  const pendingCuriosityRef = useRef<PendingCuriositySave | null>(restoredCuriosity.current);
  const curiositySavingRef = useRef(false);
  const curiosityDraftGen = useRef(0);
  const [curiosityBusy, setCuriosityBusy] = useState(false);
  const [curiosityStatus, setCuriosityStatus] = useState<CuriosityStatus | null>(null);
  const [edits, setEdits] = useState(new Map<string, ProjectEdit>());
  const [verifying, setVerifying] = useState(false);
  const access = useRef(0);
  const toast = useRef<string | undefined>(undefined);
  const [projectRead, setProjectRead] = useState<'loading' | 'failed' | 'ready'>('loading');
  const conflictNotice = useRef<HTMLElement>(null);
  const [status, setStatus] = useState('');

  const latestLoad = useRef(0);
  const latestProjects = useRef(0);
  const revisions = useRef(new Map<string, number>());
  const projectWriteTail = useRef<Promise<unknown>>(Promise.resolve());
  const latestCuriosity = useRef(0);
  const activeIdRef = useRef(activeId);
  activeIdRef.current = activeId;

  const invalidate = useCallback(() => {
    access.current++;
    latestLoad.current++;
    latestCuriosity.current++;
    if (toast.current) dismissUndoToast(toast.current);
  }, []);

  const clearPendingCuriosity = useCallback(() => {
    curiosityDraftGen.current++;
    pendingCuriosityRef.current = null;
    writePendingCuriosity(STUDIO_CURIOSITY_KEY, null);
  }, []);

  const denyAccess = useCallback(() => {
    invalidate();
    clearPendingCuriosity();
    revisions.current.clear();
    setData({ projects: [], notes: [], echo: null });
    setEdits(new Map());
    setTitle(null);
    setOpenQ('');
    setCuriosityStatus(null);
    setVerifying(true);
    setProjectRead('failed');
  }, [clearPendingCuriosity, invalidate]);

  const loadCuriosity = useCallback(async (project?: StudioProjectView): Promise<boolean> => {
    const load = ++latestCuriosity.current;
    const shelf = project ? undefined : await safeApi<Shelf>('/textbooks', {});
    if (load !== latestCuriosity.current) return false;
    const recent = shelf?.pages?.[0] ?? shelf?.legacyNotes?.[0];
    const keywords = project ? [project.title, project.brief.goal].join(',') : recent?.title;
    const query = new URLSearchParams(keywords ? { keywords } : { context: 'recent' });
    const cRes = await api<{ notes?: CuriosityNoteView[]; echo?: Echo }>(`/curiosity/wilderness?${query}`, {
      cache: 'no-store',
    }).catch(() => null);
    if (load !== latestCuriosity.current) return false;
    if (!cRes || !Array.isArray(cRes.notes)) return false;
    setData(prev => ({
      ...prev,
      notes: cRes.notes!,
      echo: cRes.echo ?? null,
    }));
    return true;
  }, []);

  const loadAll = useCallback(async function refresh(): Promise<void> {
    const load = ++latestLoad.current;
    setProjectRead('loading');
    const projectsEpoch = latestProjects.current;
    const response = await api<{ projects: StudioProjectView[] }>('/studio-critique/projects', { cache: 'no-store' })
      .catch(error => error instanceof ApiError && [401, 403].includes(error.status) ? 'denied' as const : null);
    if (load !== latestLoad.current) return;
    if (response === 'denied') {
      denyAccess();
      return;
    }
    if (!Array.isArray(response?.projects)) {
      setProjectRead('failed');
      void loadCuriosity();
      return;
    }
    // Re-read across a racing write. A receipt must never fill a missing head.
    if (projectsEpoch !== latestProjects.current) return refresh();
    const projects = response.projects;
    const visible = new Map(projects.map(item => [item.id, item.rev]));
    if ([...revisions.current.keys()].some(id => !visible.has(id))) invalidate();
    revisions.current = visible;
    setProjectRead('ready');
    setVerifying(false);
    setEdits(prev => new Map([...prev].filter(([id]) => visible.has(id))));
    setActiveId(id => visible.has(id) ? id : projects[0]?.id ?? '');
    setData(prev => ({ ...prev, projects }));
    void loadCuriosity(projects.find(p => p.id === activeIdRef.current) ?? projects[0]);
  }, [denyAccess, invalidate, loadCuriosity]);

  useLayoutEffect(() => {
    void loadAll();
    const revoke = subscribeDeletionWatermark(() => {
      invalidate();
      clearPendingCuriosity();
      setVerifying(true);
      setData({ projects: [], notes: [], echo: null });
      setStatus('');
      setCuriosityStatus(null);
    }, true);
    const unsubscribe = subscribeMaterialAccess(() => void loadAll());
    return () => {
      revoke();
      unsubscribe();
      invalidate();
    };
  }, [clearPendingCuriosity, invalidate, loadAll]);

  const dirty = edits.size > 0;
  useEffect(() => {
    if (!dirty) return;
    const warn = (event: BeforeUnloadEvent) => event.preventDefault();
    window.addEventListener('beforeunload', warn);
    return () => window.removeEventListener('beforeunload', warn);
  }, [dirty]);

  const active = data.projects.find(p => p.id === activeId) ?? data.projects[0] ?? null;
  const latestDraft = active?.drafts.at(-1) ?? null;
  const edit = active && edits.get(active.id);
  const draftText = edit?.text ?? latestDraft?.body ?? '';
  const brief = edit?.brief ?? (active?.stage === 'brief');
  const conflict = edit?.conflict;
  const outline = draftText.split(/\r?\n/).map(line => line.trim()).filter(Boolean);
  const valid = brief ? outline.length >= 3 : !!draftText.trim();
  const nextLayer = active?.allowedNextLayers?.at(-1)?.toLowerCase()
    ?? (latestDraft && !latestDraft.annotations.length ? 'macro' : undefined);
  const canCritique = latestDraft && nextLayer && !latestDraft.annotations.some(note => note.layer.toLowerCase() === nextLayer);

  useEffect(() => {
    if (conflict && tab === 'studio' && projectRead !== 'loading') {
      conflictNotice.current?.scrollIntoView({ block: 'start', behavior: 'instant' });
    }
  }, [conflict, tab, projectRead]);

  function updateEdit(id: string, change: (prev: ProjectEdit | undefined) => ProjectEdit | undefined) {
    setEdits(prev => {
      const next = new Map(prev);
      const value = change(prev.get(id));
      if (value) next.set(id, value);
      else next.delete(id);
      return next;
    });
  }

  function submitEdit(reviewedRev?: number) {
    if (!active || !edit || edit.saving || !valid) return;
    if (conflict && (reviewedRev !== active.rev || projectRead !== 'ready' || active.rev <= conflict.after)) return;
    const id = active.id;
    const expectedRev = reviewedRev ?? edit.baseRev;
    if (!Number.isSafeInteger(expectedRev) || expectedRev < 1) return;
    const reqId = edit.requestId ?? requestId();
    updateEdit(id, prev => prev && { ...prev, saving: true, requestId: reqId });
    const action = brief
      ? { op: 'lock_spine', thesis: outline[0], structureNodes: outline.slice(1) }
      : { op: 'draft', body: draftText };
    void postAction('/studio-critique/projects', { ...action, id, expectedRev, requestId: reqId },
      brief ? '已锁定作品主干，可以提交初稿。' : '已记录新稿版本。');
  }

  function handleOpenQChange(next: string) {
    setOpenQ(next);
    curiosityDraftGen.current++;
    if (!sameCuriosityPayload(pendingCuriosityRef.current, { question: next.trim() })) {
      pendingCuriosityRef.current = null;
      writePendingCuriosity(STUDIO_CURIOSITY_KEY, null);
    }
    setCuriosityStatus(null);
  }

  async function refreshCuriosityList(afterSave = false) {
    const generation = access.current;
    const ok = await loadCuriosity(active ?? undefined);
    if (generation !== access.current) return;
    setCuriosityStatus(ok
      ? { phase: 'saved', message: '已刷新好奇心抽屉。' }
      : afterSave
        ? { phase: 'saved_refresh_failed', message: '灵感已保存，但暂时未能刷新列表。请稍后再试刷新，无需重复提交。' }
        : { phase: 'refresh_failed', message: '暂时未能刷新好奇心列表，请稍后再试。' });
  }

  async function saveCuriosityNote() {
    const raw = openQ;
    const trimmed = raw.trim();
    if (!trimmed || curiositySavingRef.current) return;
    const generation = access.current;
    const draftGen = curiosityDraftGen.current;
    const obsolete = () => generation !== access.current;
    const persisted = readPendingCuriosity(STUDIO_CURIOSITY_KEY);
    const existing = sameCuriosityPayload(pendingCuriosityRef.current, { question: trimmed })
      ? pendingCuriosityRef.current
      : sameCuriosityPayload(persisted, { question: trimmed })
        ? persisted
        : null;
    const pending: PendingCuriositySave = existing ?? { requestId: requestId(), question: trimmed };
    pendingCuriosityRef.current = pending;
    writePendingCuriosity(STUDIO_CURIOSITY_KEY, pending);
    curiositySavingRef.current = true;
    setCuriosityBusy(true);
    setCuriosityStatus(null);
    let posted = false;
    try {
      await api('/me/open-questions', {
        method: 'POST',
        body: { action: 'add', question: raw, purpose: 'curiosity', requestId: pending.requestId },
      });
      posted = true;
      if (obsolete()) return;
      if (readPendingCuriosity(STUDIO_CURIOSITY_KEY)?.requestId === pending.requestId) {
        writePendingCuriosity(STUDIO_CURIOSITY_KEY, null);
      }
      if (pendingCuriosityRef.current?.requestId === pending.requestId) pendingCuriosityRef.current = null;
      setOpenQ(q => q === raw ? '' : q);
    } catch (error) {
      if (obsolete()) return;
      const classified = classifyCuriositySaveError(error);
      if (classified.kind === 'auth') {
        denyAccess();
        return;
      }
      if (classified.rotateRequestId && pendingCuriosityRef.current?.requestId === pending.requestId) {
        pendingCuriosityRef.current = null;
        writePendingCuriosity(STUDIO_CURIOSITY_KEY, null);
      }
      if (curiosityDraftGen.current === draftGen) {
        setCuriosityStatus({
          phase: classified.kind === 'uncertain' ? 'uncertain' : 'rejected',
          message: classified.message,
        });
      }
      return;
    } finally {
      curiositySavingRef.current = false;
      setCuriosityBusy(false);
    }
    if (!posted || obsolete()) return;
    const refreshed = await loadCuriosity(active ?? undefined);
    if (obsolete() || curiosityDraftGen.current !== draftGen) return;
    setCuriosityStatus(refreshed
      ? { phase: 'saved', message: '已放进好奇心抽屉。' }
      : { phase: 'saved_refresh_failed', message: '灵感已保存，但暂时未能刷新列表。请仅刷新列表，无需重复提交。' });
  }

  async function postAction(path: string, body: Record<string, unknown>, okMsg: string) {
    // Editor requests carry their original or explicitly reviewed revision through the queue.
    const editId = typeof body.expectedRev === 'number' && typeof body.id === 'string' ? body.id : undefined;
    const generation = access.current;
    const obsolete = () => generation !== access.current;
    const run = async () => {
      try {
        if (obsolete()) return false;
        const current = typeof body.id === 'string' ? revisions.current.get(body.id) : undefined;
        const expectedRev = body.expectedRev ?? (body.id === active?.id
          ? Math.max(current ?? 0, active?.rev ?? 0) : 0);
        const readAtStart = latestLoad.current;
        const result = await api<{ project?: StudioProjectView; undo_token?: string; unchanged?: boolean }>(path, {
          method: 'POST', body: expectedRev ? { ...body, expectedRev } : body,
        });
        if (obsolete()) return false;
        const project = result?.project;
        if (project) {
          // A new ID can disappear before its first receipt, without shrinking the previous list.
          if (body.op === 'create' && readAtStart !== latestLoad.current && !revisions.current.has(project.id)) {
            await loadAll();
            if (obsolete() || !revisions.current.has(project.id)) return true;
          }
          const token = result.unchanged ? undefined : result.undo_token;
          const deletionWatermark = observedDeletionWatermark();
          if (token) toast.current = showUndoToast({
            phase: 'success', message: okMsg, undoToken: token, undoLabel: '撤回',
            onUndo: async () => {
              if (obsolete()) return;
              try {
                await api(`/commands/${encodeURIComponent(token)}/undo`, { method: 'POST', body: { deletionWatermark } });
                if (obsolete()) return;
                setVerifying(true);
                showUndoToast({ phase: 'success', message: '已撤回这次修改。', durationMs: 2800 });
                setStatus('已撤回这次修改。');
                await loadAll();
              } catch (error) {
                if (obsolete()) return;
                if (error instanceof ApiError && [401, 403].includes(error.status)) denyAccess();
                showUndoToast({ phase: 'error', message: formatLearnerError(error, '作品已有新修改，请刷新后查看。') });
              }
            },
          });
          latestProjects.current++;
          revisions.current.set(project.id, Math.max(revisions.current.get(project.id) ?? 0, project.rev));
          if (editId === project.id) {
            updateEdit(editId, prev => prev && !prev.brief && prev.text !== body.body
              ? { text: prev.text, brief: false, baseRev: project.rev, sourceVersion: project.drafts.at(-1)?.version }
              : undefined);
          }
          if (body.op === 'create') {
            setActiveId(project.id);
            void loadCuriosity(project);
          }
          setData(prev => ({
            ...prev,
            projects: prev.projects.some(item => item.id === project.id)
              ? prev.projects.map(item => item.id === project.id && item.rev <= project.rev ? project : item)
              : [...prev.projects, project],
          }));
        }
        setStatus(result?.unchanged ? '当前内容已保存，没有新的修改。' : project ? '' : okMsg);
        if (!project) await loadAll();
        return true;
      } catch (err) {
        if (obsolete()) return false;
        if (err instanceof ApiError && [401, 403].includes(err.status)) {
          denyAccess();
          return false;
        }
        if (err instanceof ApiError && err.status === 409) {
          if (editId && typeof body.expectedRev === 'number') {
            const conflict = { after: body.expectedRev, submitted: draftText };
            updateEdit(editId, prev => prev && { ...prev, conflict });
            setStatus('');
          } else {
            setStatus('作品已有新修改，请核对最新内容后再提交。');
          }
          await loadAll();
          return false;
        }
        setStatus(err instanceof ApiError ? '这次没能保存，请检查作品主干或批注顺序。' : '网络暂时不太稳定，请稍后重试。');
        return false;
      } finally {
        if (editId) updateEdit(editId, prev => prev?.saving ? { ...prev, saving: false } : prev);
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

  if (verifying) return projectRead === 'failed'
    ? <Button onClick={() => void loadAll()}>重新核实作品访问权限</Button>
    : <p role="status">正在核实作品访问权限…</p>;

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
      {dirty && <p className="sc-muted">有 {edits.size} 件作品未提交。切换作品会保留输入，离开工作室、刷新或清除访问权限后会丢失。</p>}

      {tab === 'studio' && (
        <div className="sc-grid">
          <SurfaceCard tone="low" className="sc-panel">
            {active && <ConnectedGroup ariaLabel="选择开放作品" size="sm" roving value={active.id}
              options={data.projects.map(p => ({
                value: p.id, label: `${p.title}（${edits.has(p.id) ? '未提交' : STAGE_LABELS[p.stage]}）`, disabled: creating,
              }))}
              onChange={id => {
                setActiveId(id);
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
                {brief && outline.length < 3 && (
                  <p className="sc-muted" id="studio-spine-hint">
                    先写一行核心论点，再分行写至少两个结构要点。锁定主干后就能提交新稿。
                  </p>
                )}
                {latestDraft && (
                  <DraftHistory key={JSON.stringify(['history', active.id, active.rev])} project={active} blocked={!!edit}
                    resume={draft => {
                      if (draft !== latestDraft) {
                        updateEdit(active.id, prev => prev ?? {
                          baseRev: active.rev, brief: false, text: draft.body, sourceVersion: draft.version,
                        });
                      }
                      document.getElementById('studio-editor')?.focus();
                    }} />
                )}
                <p className="sc-muted" id="studio-state">
                  {edit
                    ? <>{edit.saving ? '提交中' : '未提交'} · 起稿修订 {edit.baseRev}
                        {edit.sourceVersion !== undefined && ` · 从正文 v${edit.sourceVersion} 接写`}</>
                    : latestDraft ? `当前内容已保存 · 正文 v${latestDraft.version}` : brief ? '填写主干' : '撰写初稿'}
                  {' · 当前修订 '}{active.rev}
                </p>
                {conflict && (
                  <strong role="alert" id="studio-conflict" ref={conflictNotice}>
                    作品已变更，未提交。下方是你的本地稿（起稿修订 {edit.baseRev}），请与远端核对。
                  </strong>
                )}
                <PressureEditor key={active.id} scope={active.stage} projectKind={active.kind}
                  id="studio-editor"
                  className="sc-field"
                  aria-label={brief ? '作品主干' : '作品草稿内容'}
                  aria-describedby={conflict ? 'studio-conflict' : brief && outline.length < 3 ? 'studio-spine-hint' : 'studio-state'}
                  rows={5}
                  disabled={brief && edit?.saving}
                  autoComplete="off"
                  value={draftText}
                  onValue={text => updateEdit(active.id, prev => {
                    if (!brief && !prev?.conflict && (!prev || prev.baseRev === active.rev) &&
                        latestDraft && text === latestDraft.body) {
                      return undefined;
                    }
                    return {
                      ...(prev ?? { baseRev: active.rev, brief, sourceVersion: latestDraft?.version }),
                      text,
                      requestId: undefined,
                    };
                  })}
                  placeholder={brief ? '首行写核心论点，再分行列出至少两个结构要点。' : '在此打磨草稿…'}
                />
                {conflict ? (
                  projectRead === 'loading' ? <span role="status">正在读取远端稿件…</span>
                    : projectRead === 'failed' || !(active.rev > conflict.after) ? (
                      <div className="sc-row" role="alert">
                        未能核实远端新版，本地稿已保留。
                        <Button size="sm" onClick={() => void loadAll()}>重试读取</Button>
                      </div>
                    ) : (
                      <ConflictReview key={JSON.stringify([active.id, active.rev])} project={active} edit={edit}
                        valid={valid} submit={submitEdit} discard={() => updateEdit(active.id, () => undefined)} />
                    )
                ) : (
                  <div className="sc-row">
                    <Button variant="filled" size="sm" disabled={!edit || edit.saving || !valid}
                      onClick={() => submitEdit()}>{brief ? '确认并锁定主干' : '提交新稿'}</Button>
                    {edit && !edit.saving && (
                      <Button size="sm" variant="text" onClick={() => {
                        if (window.confirm('放弃这件作品的未提交修改？此操作无法撤销。')) updateEdit(active.id, () => undefined);
                      }}>放弃本地修改</Button>
                    )}
                    {active.latestDiff && <span className="sc-muted">{active.latestDiff.summary}</span>}
                  </div>
                )}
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
            <CuriosityEcho
              key={JSON.stringify([data.echo.noteId, data.echo.rev, active?.id, active?.title])}
              echo={data.echo}
              context={active ? { projectTitle: active.title } : {}}
              onArchive={(id, reason) => {
                setData(prev => ({
                  ...prev,
                  echo: prev.echo?.noteId === id ? null : prev.echo,
                  notes: prev.notes.filter(n => n.id !== id),
                }));
                if (reason === 'already_archived') {
                  setCuriosityStatus({ phase: 'saved', message: '这条随手灵感已在别处收好，已更新列表。' });
                }
              }}
              onRefresh={() => void refreshCuriosityList(false)}
            />
          )}
          <div className="sc-row">
            <input className="sc-field" aria-label="随手灵感" maxLength={240} value={openQ}
              onChange={e => handleOpenQChange(e.currentTarget.value)} placeholder="写下一个想慢慢琢磨的问题…" />
            <Button variant="tonal" size="sm"
              loading={curiosityBusy}
              disabled={!openQ.trim() || curiosityBusy}
              onClick={() => void saveCuriosityNote()}>
              {curiosityStatus?.phase === 'uncertain'
                ? '重试确认'
                : curiosityStatus?.phase === 'rejected'
                  ? '重新保存'
                  : '记下来'}
            </Button>
          </div>
          {(curiosityBusy || curiosityStatus) && (
            <div className="sc-row" role={curiosityBusy || curiosityStatus?.phase === 'saved' ? 'status' : 'alert'}>
              <span>{curiosityBusy ? '正在保存灵感…' : curiosityStatus!.message}</span>
              {!curiosityBusy && (curiosityStatus?.phase === 'saved_refresh_failed' ||
                curiosityStatus?.phase === 'refresh_failed') && (
                <Button type="button" size="sm" variant="text"
                  onClick={() => void refreshCuriosityList(curiosityStatus.phase === 'saved_refresh_failed')}>
                  刷新列表
                </Button>
              )}
            </div>
          )}
          {data.notes.map(n => (
            <article key={n.id} className="sc-note">
              <strong>{n.topic}</strong>
              {n.excerpt && <p>{n.excerpt}</p>}
              <Button type="button" size="sm" variant="text"
                onClick={() => exploreCuriosity(n)}>和同伴一起探索</Button>
            </article>
          ))}
        </SurfaceCard>
      )}

      {tab === 'autonomy' && <AutonomyPanel />}
    </section>
  );
}

export default StudioCritiqueSurface;
