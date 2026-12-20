import { useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react';
import {
  api, ApiError, AUTH_REQUIRED_EVENT, AUTH_RESTORED_EVENT, formatLearnerError, isAuthRequired, requestId,
} from '../api';
import {
  latestKey, observedDeletionWatermark, subscribeDeletionWatermark, subscribeMaterialAccess,
} from '../deletion-watermark';
import { dismissUndoToast, showUndoToast } from '../ui/UndoToast';
import {
  classifyCuriositySaveError, CuriosityEcho, exploreCuriosity, readPendingCuriosity, sameCuriosityPayload,
  writePendingCuriosity, type Echo, type PendingCuriositySave,
} from '../CuriosityEcho';
import MathText from '../math-text';
import { Banner, Button, Chip, ConnectedGroup, isImeComposing, SurfaceCard } from '../ui';
import { openDeskLens } from '../shell/desk-lens-events';
import { PressureEditor } from './PressureEditor';
import {
  AutonomyPanel, ConflictReview, CreateProjectFormPanel, CritiqueAnnotationsAside, DraftHistory, ReaderLensNoteCard,
  type CreateProjectForm, type CritiqueFeedbackMeta, type ProjectEdit, type ReaderLensFeedback, type StudioProjectView,
} from './StudioCritiquePanels';
import {
  inferCritiqueSource, kindMeta, lensLabel,
  type ReaderLens, type StudioDegradedCode, type StudioProjectKind,
} from './studio-kinds';
import './studio-critique.css';

type Tab = 'studio' | 'curiosity' | 'autonomy';
type Lens = ReaderLens;
type CuriosityNoteView = { id: string; topic: string; excerpt: string };
type Shelf = { pages?: { title: string }[]; legacyNotes?: { title: string }[] };
type RegionRead = { readonly phase: 'loading' | 'ready' | 'failed'; readonly hasSnapshot: boolean };
type StudioActionResponse = {
  project?: StudioProjectView;
  undo_token?: string;
  unchanged?: boolean;
  skillSource?: 'llm' | 'fallback';
  degraded?: boolean;
  degradedCode?: StudioDegradedCode;
  degradedReason?: string;
  readerLensNote?: string;
  readerLensDraftVersion?: number;
  readerLens?: Lens;
};

const STAGE_LABELS: Record<StudioProjectView['stage'], string> = {
  brief: '开题简报',
  spine: '已定主干',
  draft: '正文打磨',
};
const TAB_OPTIONS: { value: Tab; label: string }[] = [
  { value: 'studio', label: '作品打磨' },
  { value: 'curiosity', label: '随手灵感' },
  { value: 'autonomy', label: '独立演练' },
];
const LENSES: readonly Lens[] = ['reviewer', 'layperson', 'future_maintainer'];

const STUDIO_CURIOSITY_KEY = 'mangekyo:pending-curiosity:studio';
type CuriosityStatus = {
  readonly phase: 'saved' | 'saved_refresh_failed' | 'refresh_failed' | 'uncertain' | 'rejected';
  readonly message: string;
};

function newCreateForm(): CreateProjectForm {
  return { title: '', kind: 'essay', goal: kindMeta('essay').defaultGoal, goalTouched: false };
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
  const [createForm, setCreateForm] = useState<CreateProjectForm | null>(null);
  const [creating, setCreating] = useState(false);
  const [composing, setComposing] = useState(false);
  const composingRef = useRef(false);
  const restoredCuriosity = useRef<PendingCuriositySave | null | undefined>(undefined);
  if (restoredCuriosity.current === undefined) {
    restoredCuriosity.current = readPendingCuriosity(STUDIO_CURIOSITY_KEY);
  }
  const [openQ, setOpenQ] = useState(() => restoredCuriosity.current?.question ?? '');
  const pendingCuriosityRef = useRef<PendingCuriositySave | null>(restoredCuriosity.current);
  const curiositySavingRef = useRef(false);
  const curiosityDraftGen = useRef(0);
  const [curiosityBusy, setCuriosityBusy] = useState(false);
  const [curiosityStatus, setCuriosityStatus] = useState<CuriosityStatus | null>(null);
  const [edits, setEdits] = useState(new Map<string, ProjectEdit>());
  const [lensFeedbacks, setLensFeedbacks] = useState(new Map<string, ReaderLensFeedback>());
  const [critiqueMetas, setCritiqueMetas] = useState(new Map<string, CritiqueFeedbackMeta>());
  const [verifying, setVerifying] = useState(false);
  const [projectsRead, setProjectsRead] = useState<RegionRead>({ phase: 'loading', hasSnapshot: false });
  const [curiosityRead, setCuriosityRead] = useState<RegionRead>({ phase: 'loading', hasSnapshot: false });
  const access = useRef(0);
  const toast = useRef<string | undefined>(undefined);
  const conflictNotice = useRef<HTMLElement>(null);
  const [status, setStatus] = useState('');

  const latestLoad = useRef(0);
  const latestProjects = useRef(0);
  const revisions = useRef(new Map<string, number>());
  const lensSeqs = useRef(new Map<string, number>());
  const projectWriteTail = useRef<Promise<unknown>>(Promise.resolve());
  const latestCuriosity = useRef(0);
  const echoDismissRef = useRef({ doneGen: 0, inFlight: 0, accessGen: 0 });
  const [echoDismiss, setEchoDismiss] = useState<'idle' | 'saving' | 'saving_hidden' | 'error'>('idle');
  const activeIdRef = useRef(activeId);
  activeIdRef.current = activeId;

  const invalidate = useCallback(() => {
    access.current++;
    latestLoad.current++;
    latestCuriosity.current++;
    echoDismissRef.current.inFlight = 0;
    lensSeqs.current.clear();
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
    setLensFeedbacks(new Map());
    setCritiqueMetas(new Map());
    setCreateForm(null);
    setOpenQ('');
    setCuriosityStatus(null);
    setEchoDismiss('idle');
    setVerifying(true);
    setProjectsRead({ phase: 'failed', hasSnapshot: false });
    setCuriosityRead({ phase: 'failed', hasSnapshot: false });
  }, [clearPendingCuriosity, invalidate]);

  const loadCuriosity = useCallback(async (project?: StudioProjectView): Promise<boolean> => {
    const load = ++latestCuriosity.current;
    const dismissGenAtStart = echoDismissRef.current.doneGen;
    setCuriosityRead(prev => ({ ...prev, phase: 'loading' }));
    let recentTitle: string | undefined;
    if (!project) {
      const shelf = await api<Shelf>('/textbooks', { cache: 'no-store' })
        .catch(error => error instanceof ApiError && [401, 403].includes(error.status) ? 'denied' as const : null);
      if (load !== latestCuriosity.current) return false;
      if (shelf === 'denied') {
        denyAccess();
        return false;
      }
      recentTitle = shelf?.pages?.[0]?.title ?? shelf?.legacyNotes?.[0]?.title;
    }
    const keywords = project ? [project.title, project.brief.goal].join(',') : recentTitle;
    const query = new URLSearchParams(keywords ? { keywords } : { context: 'recent' });
    const cRes = await api<{ notes?: CuriosityNoteView[]; echo?: Echo }>(`/curiosity/wilderness?${query}`, {
      cache: 'no-store',
    }).catch(error => error instanceof ApiError && [401, 403].includes(error.status) ? 'denied' as const : null);
    if (load !== latestCuriosity.current) return false;
    if (cRes === 'denied') {
      denyAccess();
      return false;
    }
    if (!cRes || !Array.isArray(cRes.notes)) {
      setCuriosityRead(prev => ({ ...prev, phase: 'failed' }));
      return false;
    }
    const staleEcho = dismissGenAtStart !== echoDismissRef.current.doneGen;
    const nextEcho = staleEcho ? null : (cRes.echo ?? null);
    if (!staleEcho && !echoDismissRef.current.inFlight) setEchoDismiss(prev => prev === 'error' ? 'idle' : prev);
    setCuriosityRead({ phase: 'ready', hasSnapshot: true });
    setData(prev => ({
      ...prev,
      notes: cRes.notes!,
      echo: echoDismissRef.current.inFlight && prev.echo && nextEcho?.noteId === prev.echo.noteId
        ? prev.echo : nextEcho,
    }));
    return true;
  }, [denyAccess]);

  const loadProjects = useCallback(async function refresh(
    options: { readonly refreshCuriosity?: boolean } = {},
  ): Promise<boolean> {
    const load = ++latestLoad.current;
    setProjectsRead(prev => ({ ...prev, phase: 'loading' }));
    const projectsEpoch = latestProjects.current;
    const response = await api<{ projects: StudioProjectView[] }>('/studio-critique/projects', { cache: 'no-store' })
      .catch(error => error instanceof ApiError && [401, 403].includes(error.status) ? 'denied' as const : null);
    if (load !== latestLoad.current) return false;
    if (response === 'denied') {
      denyAccess();
      return false;
    }
    if (!Array.isArray(response?.projects)) {
      setProjectsRead(prev => ({ ...prev, phase: 'failed' }));
      if (options.refreshCuriosity) void loadCuriosity();
      return false;
    }
    // Re-read across a racing write. A receipt must never fill a missing head.
    if (projectsEpoch !== latestProjects.current) return refresh(options);
    const projects = response.projects;
    const visible = new Map(projects.map(item => [item.id, item.rev]));
    if ([...revisions.current.keys()].some(id => !visible.has(id))) invalidate();
    revisions.current = visible;
    setProjectsRead({ phase: 'ready', hasSnapshot: true });
    setVerifying(false);
    setEdits(prev => new Map([...prev].filter(([id]) => visible.has(id))));
    setLensFeedbacks(prev => new Map([...prev].filter(([id]) => visible.has(id))));
    setCritiqueMetas(prev => new Map(
      [...prev].filter(([id, meta]) => visible.get(id) === meta.projectRev),
    ));
    setActiveId(id => visible.has(id) ? id : projects[0]?.id ?? '');
    setData(prev => ({ ...prev, projects }));
    if (options.refreshCuriosity) {
      void loadCuriosity(projects.find(p => p.id === activeIdRef.current) ?? projects[0]);
    }
    return true;
  }, [denyAccess, invalidate, loadCuriosity]);

  const loadAll = useCallback(() => loadProjects({ refreshCuriosity: true }), [loadProjects]);

  useLayoutEffect(() => {
    void loadAll();
    const revoke = subscribeDeletionWatermark(() => {
      invalidate();
      clearPendingCuriosity();
      revisions.current.clear();
      setVerifying(true);
      setData({ projects: [], notes: [], echo: null });
      setLensFeedbacks(new Map());
      setCritiqueMetas(new Map());
      setProjectsRead({ phase: 'loading', hasSnapshot: false });
      setCuriosityRead({ phase: 'loading', hasSnapshot: false });
      setStatus('');
      setCuriosityStatus(null);
      setEchoDismiss('idle');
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
  const activeKind = kindMeta(active?.kind);
  const latestDraft = active?.drafts.at(-1) ?? null;
  const edit = active && edits.get(active.id);
  const draftText = edit?.text ?? latestDraft?.body ?? '';
  const brief = edit?.brief ?? (active?.stage === 'brief');
  const conflict = edit?.conflict;
  const outline = draftText.split(/\r?\n/).map(line => line.trim()).filter(Boolean);
  const valid = brief ? outline.length >= 3 : !!draftText.trim();
  const nextLayer = active?.allowedNextLayers?.at(-1)?.toLowerCase()
    ?? (latestDraft && !latestDraft.annotations.length ? 'macro' : undefined);
  const canCritique = Boolean(
    latestDraft && nextLayer && !latestDraft.annotations.some(note => note.layer.toLowerCase() === nextLayer),
  );
  const currentCritiqueLayer = latestDraft?.critiqueLayer?.toLowerCase()
    ?? latestDraft?.annotations[0]?.layer?.toLowerCase();
  const rawLensFeedback = active ? lensFeedbacks.get(active.id) : undefined;
  const matchedLensFeedback = active && latestDraft && rawLensFeedback &&
    rawLensFeedback.projectId === active.id &&
    rawLensFeedback.draftVersion === latestDraft.version &&
    rawLensFeedback.lens === active.activeLens
    ? rawLensFeedback
    : null;
  const persistedCritiqueSource = latestDraft?.critiqueSource;
  const rawCritiqueMeta = active ? critiqueMetas.get(active.id) : undefined;
  const matchedCritiqueMeta = active && latestDraft && rawCritiqueMeta &&
    rawCritiqueMeta.projectId === active.id &&
    rawCritiqueMeta.projectRev === active.rev &&
    rawCritiqueMeta.draftVersion === latestDraft.version &&
    rawCritiqueMeta.layer === currentCritiqueLayer &&
    (!persistedCritiqueSource || rawCritiqueMeta.source === persistedCritiqueSource)
    ? rawCritiqueMeta
    : null;
  const effectiveCritiqueSource = latestDraft?.annotations.length
    ? (persistedCritiqueSource ?? matchedCritiqueMeta?.source ?? inferCritiqueSource(latestDraft))
    : null;
  const canReevaluateCritique = Boolean(
    active && latestDraft && currentCritiqueLayer && effectiveCritiqueSource === 'fallback',
  );

  useEffect(() => {
    if (conflict && tab === 'studio' && projectsRead.phase !== 'loading') {
      conflictNotice.current?.scrollIntoView({ block: 'start', behavior: 'instant' });
    }
  }, [conflict, tab, projectsRead.phase]);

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
    if (
      conflict &&
      (reviewedRev !== active.rev || projectsRead.phase !== 'ready' || active.rev <= conflict.after)
    ) return;
    const id = active.id;
    const expectedRev = reviewedRev ?? edit.baseRev;
    if (!Number.isSafeInteger(expectedRev) || expectedRev < 1) return;
    const reqId = edit.requestId ?? requestId();
    updateEdit(id, prev => prev && { ...prev, saving: true, requestId: reqId });
    const action = brief
      ? { op: 'lock_spine', thesis: outline[0], structureNodes: outline.slice(1) }
      : { op: 'draft', body: draftText };
    void postAction(
      '/studio-critique/projects',
      { ...action, id, expectedRev, requestId: reqId },
      brief ? '已锁定作品主干，可以提交初稿。' : '已记录新稿版本。',
    );
  }

  function requestLens(projectId: string, lens: Lens) {
    const seq = (lensSeqs.current.get(projectId) ?? 0) + 1;
    lensSeqs.current.set(projectId, seq);
    void postAction(
      '/studio-critique/projects',
      { op: 'lens', id: projectId, lens },
      '已切换读者视角。',
      { lensSeq: seq },
    );
  }

  function requestCritique(projectId: string, layer: string) {
    void postAction(
      '/studio-critique/projects',
      { op: 'critique', id: projectId, layer },
      '已为本稿标注修改建议。',
    );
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

  async function postAction(
    path: string,
    body: Record<string, unknown>,
    okMsg: string,
    options?: { readonly lensSeq?: number },
  ) {
    // Editor requests carry their original or explicitly reviewed revision through the queue.
    const editId = typeof body.expectedRev === 'number' && typeof body.id === 'string' ? body.id : undefined;
    const generation = access.current;
    const obsolete = () => generation !== access.current;
    const run = async () => {
      try {
        if (obsolete()) return false;
        const targetId = typeof body.id === 'string' ? body.id : undefined;
        const current = targetId ? revisions.current.get(targetId) : undefined;
        const expectedRev = body.expectedRev ?? (current ?? (targetId && targetId === active?.id ? active.rev : 0));
        const readAtStart = latestLoad.current;
        const result = await api<StudioActionResponse>(path, {
          method: 'POST',
          body: expectedRev ? { ...body, expectedRev } : body,
        });
        if (obsolete()) return false;
        const project = result?.project;
        if (project) {
          // A new ID can disappear before its first receipt, without shrinking the previous list.
          if (body.op === 'create' && readAtStart !== latestLoad.current && !revisions.current.has(project.id)) {
            await loadProjects();
            if (obsolete() || !revisions.current.has(project.id)) return true;
          }
          const token = result.unchanged ? undefined : result.undo_token;
          const deletionWatermark = observedDeletionWatermark();
          if (token) toast.current = showUndoToast({
            phase: 'success',
            message: okMsg,
            undoToken: token,
            undoLabel: '撤回',
            onUndo: async () => {
              if (obsolete()) return;
              try {
                await api(`/commands/${encodeURIComponent(token)}/undo`, {
                  method: 'POST',
                  body: { deletionWatermark },
                });
                if (obsolete()) return;
                setLensFeedbacks(prev => {
                  const next = new Map(prev);
                  next.delete(project.id);
                  return next;
                });
                setCritiqueMetas(prev => {
                  const next = new Map(prev);
                  next.delete(project.id);
                  return next;
                });
                setVerifying(true);
                showUndoToast({ phase: 'success', message: '已撤回这次修改。', durationMs: 2800 });
                setStatus('已撤回这次修改。');
                await loadProjects();
              } catch (error) {
                if (obsolete()) return;
                if (error instanceof ApiError && [401, 403].includes(error.status)) denyAccess();
                showUndoToast({
                  phase: 'error',
                  message: formatLearnerError(error, '作品已有新修改，请刷新后查看。'),
                });
              }
            },
          });
          latestProjects.current++;
          revisions.current.set(project.id, Math.max(revisions.current.get(project.id) ?? 0, project.rev));
          setProjectsRead({ phase: 'ready', hasSnapshot: true });
          if (editId === project.id) {
            updateEdit(editId, prev => prev && !prev.brief && prev.text !== body.body
              ? { text: prev.text, brief: false, baseRev: project.rev, sourceVersion: project.drafts.at(-1)?.version }
              : undefined);
          }
          if (body.op === 'lens' && options?.lensSeq === lensSeqs.current.get(project.id)) {
            const latest = project.drafts.at(-1);
            const note = typeof result.readerLensNote === 'string' ? result.readerLensNote.trim() : '';
            const returnedVersion = typeof result.readerLensDraftVersion === 'number'
              ? result.readerLensDraftVersion
              : latest?.version;
            const returnedLens = result.readerLens ?? (body.lens as Lens | undefined);
            setLensFeedbacks(prev => {
              const next = new Map(prev);
              if (
                latest && note && returnedVersion === latest.version &&
                returnedLens && project.activeLens === returnedLens
              ) {
                next.set(project.id, {
                  projectId: project.id,
                  draftVersion: latest.version,
                  lens: returnedLens,
                  note,
                  source: result.skillSource === 'llm' && !result.degraded ? 'llm' : 'fallback',
                  degraded: Boolean(result.degraded || result.skillSource !== 'llm'),
                  degradedCode: result.degradedCode,
                  degradedReason: result.degradedReason,
                });
              } else {
                next.delete(project.id);
              }
              return next;
            });
          }
          if (body.op === 'critique') {
            const latest = project.drafts.at(-1);
            const layer = latest?.critiqueLayer?.toLowerCase() ?? latest?.annotations[0]?.layer?.toLowerCase();
            if (latest && layer && (result.skillSource === 'llm' || result.skillSource === 'fallback')) {
              setCritiqueMetas(prev => {
                const next = new Map(prev);
                next.set(project.id, {
                  projectId: project.id,
                  projectRev: project.rev,
                  draftVersion: latest.version,
                  layer,
                  source: result.skillSource === 'llm' && !result.degraded ? 'llm' : 'fallback',
                  degraded: Boolean(result.degraded || result.skillSource !== 'llm'),
                  degradedCode: result.degradedCode,
                  degradedReason: result.degradedReason,
                });
                return next;
              });
            }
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
        if (!project) await loadProjects();
        return true;
      } catch (err) {
        if (obsolete()) return false;
        if (err instanceof ApiError && [401, 403].includes(err.status)) {
          denyAccess();
          return false;
        }
        if (err instanceof ApiError && err.status === 409) {
          if (editId && typeof body.expectedRev === 'number') {
            const submitted = typeof body.body === 'string' ? body.body : draftText;
            const conflict = { after: body.expectedRev, submitted };
            updateEdit(editId, prev => prev && { ...prev, conflict });
            setStatus('');
          } else {
            setStatus('作品已有新修改，请核对最新内容后再提交。');
          }
          await loadProjects();
          return false;
        }
        setStatus(
          err instanceof ApiError ? '这次没能保存，请检查作品主干或批注顺序。' : '网络暂时不太稳定，请稍后重试。',
        );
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
    if (!createForm || composingRef.current || composing || creating) return;
    const trimmedTitle = createForm.title.trim();
    const trimmedGoal = createForm.goal.trim();
    if (!trimmedTitle || !trimmedGoal) return;
    setCreating(true);
    const meta = kindMeta(createForm.kind);
    const created = await postAction('/studio-critique/projects', {
      op: 'create',
      title: trimmedTitle,
      kind: createForm.kind,
      goal: trimmedGoal,
      audience: meta.defaultAudience,
    }, '已创建作品简报。');
    setCreating(false);
    if (created) {
      composingRef.current = false;
      setComposing(false);
      setCreateForm(null);
    }
  }

  function cancelCreate() {
    if (creating) return;
    composingRef.current = false;
    setComposing(false);
    setCreateForm(null);
  }

  function handleCreateKindChange(nextKind: StudioProjectKind) {
    setCreateForm(prev => {
      if (!prev) return prev;
      const prevDefault = kindMeta(prev.kind).defaultGoal;
      const nextDefault = kindMeta(nextKind).defaultGoal;
      const keepGoal = prev.goalTouched && prev.goal.trim().length > 0 && prev.goal !== prevDefault;
      return { ...prev, kind: nextKind, goal: keepGoal ? prev.goal : nextDefault };
    });
  }

  function handleCreateKeyDown(event: React.KeyboardEvent<HTMLElement>) {
    if (composingRef.current || composing || isImeComposing(event)) {
      if (event.key === 'Enter') event.preventDefault();
      return;
    }
    if (event.key === 'Escape') {
      event.preventDefault();
      cancelCreate();
    } else if (event.key === 'Enter') {
      event.preventDefault();
      void createProject();
    }
  }

  function handleEchoDismiss(phase: 'saving' | 'done' | 'error') {
    const tracker = echoDismissRef.current;
    if (phase === 'saving') {
      tracker.accessGen = access.current;
      tracker.inFlight++;
      return setEchoDismiss('saving');
    }
    if (tracker.accessGen !== access.current) return;
    tracker.inFlight = Math.max(0, tracker.inFlight - 1);
    if (phase === 'error') return setEchoDismiss('error');
    tracker.doneGen++;
    setEchoDismiss('idle');
    setData(prev => ({ ...prev, echo: null }));
  }

  function handleTabChange(nextTab: Tab) {
    if (nextTab !== 'curiosity' && echoDismissRef.current.inFlight > 0) setEchoDismiss('saving_hidden');
    setTab(nextTab);
  }

  function moveWrappedRadioFocus(event: React.KeyboardEvent<HTMLDivElement>) {
    if (!(event.target instanceof HTMLButtonElement)) return;
    const buttons = [...event.currentTarget.querySelectorAll<HTMLButtonElement>('button:not(:disabled)')];
    const index = buttons.indexOf(event.target);
    const step = event.key === 'ArrowUp' ? -1 : event.key === 'ArrowDown' ? 1 : 0;
    const target = index < 0 || buttons.length < 2 ? undefined
      : step ? buttons[(index + step + buttons.length) % buttons.length]
        : event.key === 'Home' ? buttons[0] : event.key === 'End' ? buttons.at(-1) : undefined;
    if (!target) return;
    event.preventDefault();
    target.focus();
    target.click();
  }

  if (verifying) return projectsRead.phase === 'failed'
    ? <Button onClick={() => void loadAll()}>重新核实作品访问权限</Button>
    : <p role="status">正在核实作品访问权限…</p>;

  const canSubmitCreate = Boolean(createForm && createForm.title.trim() && createForm.goal.trim());
  const showingCuriosityRefreshAlert = Boolean(
    curiosityStatus && (curiosityStatus.phase === 'saved_refresh_failed' || curiosityStatus.phase === 'refresh_failed'),
  );

  return (
    <section className="sc-root" aria-label="长文打磨与随手灵感">
      <header className="sc-header">
        <div>
          <h1 className="sc-title">长文打磨与随手灵感</h1>
          <p className="sc-sub">逐稿批注修改写作、代码、研究或项目作品，随手记录不计入复习计划的问题。</p>
        </div>
        <ConnectedGroup
          role="tablist"
          size="sm"
          ariaLabel="工作区模式"
          className="sc-tabs"
          value={tab}
          onChange={handleTabChange}
          options={TAB_OPTIONS}
        />
      </header>
      {status && <Banner tone="info">{status}</Banner>}
      {dirty && (
        <p className="sc-muted">
          有 {edits.size} 件作品未提交。切换作品会保留输入，离开工作室、刷新或清除访问权限后会丢失。
        </p>
      )}

      {tab === 'studio' && (
        <div className="sc-grid">
          <SurfaceCard tone="low" className="sc-panel">
            {!projectsRead.hasSnapshot ? (
              projectsRead.phase === 'loading' ? (
                <p role="status" className="sc-muted">正在读取作品列表…</p>
              ) : (
                <div className="sc-read-state" role="alert" data-read-state="failed">
                  <span>暂时未能读取作品列表，请稍后重试。</span>
                  <Button size="sm" variant="outlined" onClick={() => void loadProjects()}>重试读取作品</Button>
                </div>
              )
            ) : (
              <>
                {projectsRead.phase === 'failed' && (
                  <div className="sc-read-state" role="alert" data-read-state="stale">
                    <span>作品列表暂时未能刷新，当前保留此前读取的内容（未刷新），本地修改未清空。</span>
                    <Button size="sm" variant="text" onClick={() => void loadProjects()}>重试刷新作品</Button>
                  </div>
                )}
                {active && (
                  <div className="sc-project-switcher-wrap" onKeyDown={moveWrappedRadioFocus}>
                    <ConnectedGroup
                      ariaLabel="选择开放作品" className="sc-project-switcher" size="sm" roving value={active.id}
                      options={data.projects.map(p => ({
                        value: p.id,
                        label: `${p.title} · ${kindMeta(p.kind).label}` +
                          `（${edits.has(p.id) ? '未提交' : STAGE_LABELS[p.stage]}）`,
                        disabled: creating,
                      }))}
                      onChange={id => {
                        setActiveId(id);
                        void loadCuriosity(data.projects.find(p => p.id === id));
                      }}
                    />
                  </div>
                )}
                {createForm === null ? (
                  <Button size="sm" onClick={() => setCreateForm(newCreateForm())}>新建作品</Button>
                ) : (
                  <CreateProjectFormPanel
                    form={createForm}
                    creating={creating}
                    composing={composing}
                    canSubmit={canSubmitCreate}
                    onKindChange={handleCreateKindChange}
                    onTitleChange={nextTitle => setCreateForm(prev => prev && { ...prev, title: nextTitle })}
                    onGoalChange={nextGoal => setCreateForm(prev => prev && {
                      ...prev,
                      goal: nextGoal,
                      goalTouched: nextGoal.trim().length > 0 && nextGoal !== kindMeta(prev.kind).defaultGoal,
                    })}
                    onCompositionStart={() => { composingRef.current = true; setComposing(true); }}
                    onCompositionEnd={() => { composingRef.current = false; setComposing(false); }}
                    onKeyDown={handleCreateKeyDown}
                    onSubmit={() => void createProject()}
                    onCancel={cancelCreate}
                  />
                )}
                {active ? (
                  <>
                    <div className="sc-markdown">
                      <MathText text={active.summaryMarkdown} />
                    </div>
                    <div className="sc-row">
                      {active.stage === 'brief' && (
                        <Button
                          size="sm"
                          variant="tonal"
                          onClick={() => openDeskLens('companion', {
                            title: active.title,
                            prompt: activeKind.briefTalkPrompt,
                            summary: '作品目标：' + active.brief.goal,
                          })}
                        >
                          和同伴聊聊开题思路
                        </Button>
                      )}
                      {LENSES.map(lens => (
                        <Chip
                          key={lens}
                          selected={active.activeLens === lens}
                          onClick={() => requestLens(active.id, lens)}
                        >
                          {lensLabel(lens, active.kind)}
                        </Chip>
                      ))}
                    </div>
                    {matchedLensFeedback ? (
                      <ReaderLensNoteCard
                        project={active}
                        feedback={matchedLensFeedback}
                        onRetry={requestLens}
                      />
                    ) : active.activeLens && !latestDraft ? (
                      <p className="sc-muted">
                        已设为「{lensLabel(active.activeLens, active.kind)}」视角；保存初稿后再切换即可查看该视角追问。
                      </p>
                    ) : null}
                    {brief && outline.length < 3 && (
                      <p className="sc-muted" id="studio-spine-hint" data-project-kind={activeKind.value}>
                        {activeKind.spineHint}
                      </p>
                    )}
                    {latestDraft && (
                      <DraftHistory
                        key={JSON.stringify(['history', active.id, active.rev])}
                        project={active}
                        blocked={!!edit}
                        resume={draft => {
                          if (draft !== latestDraft) {
                            updateEdit(active.id, prev => prev ?? {
                              baseRev: active.rev,
                              brief: false,
                              text: draft.body,
                              sourceVersion: draft.version,
                            });
                          }
                          document.getElementById('studio-editor')?.focus();
                        }}
                      />
                    )}
                    <p className="sc-muted" id="studio-state">
                      {edit
                        ? <>{edit.saving ? '提交中' : '未提交'} · 起稿修订 {edit.baseRev}
                            {edit.sourceVersion !== undefined && ` · 从正文 v${edit.sourceVersion} 接写`}</>
                        : latestDraft
                          ? `当前内容已保存 · 正文 v${latestDraft.version}`
                          : brief ? '填写主干' : '撰写初稿'}
                      {' · 当前修订 '}{active.rev}
                    </p>
                    {conflict && (
                      <strong role="alert" id="studio-conflict" ref={conflictNotice}>
                        作品已变更，未提交。下方是你的本地稿（起稿修订 {edit.baseRev}），请与远端核对。
                      </strong>
                    )}
                    <PressureEditor
                      key={active.id}
                      scope={active.stage}
                      projectKind={active.kind}
                      data-project-kind={activeKind.value}
                      id="studio-editor"
                      className="sc-field"
                      aria-label={brief ? activeKind.spineLabel : activeKind.draftLabel}
                      aria-describedby={conflict
                        ? 'studio-conflict'
                        : brief && outline.length < 3 ? 'studio-spine-hint' : 'studio-state'}
                      rows={5}
                      disabled={brief && edit?.saving}
                      autoComplete="off"
                      value={draftText}
                      onValue={text => updateEdit(active.id, prev => {
                        if (
                          !brief && !prev?.conflict && (!prev || prev.baseRev === active.rev) &&
                          latestDraft && text === latestDraft.body
                        ) {
                          return undefined;
                        }
                        return {
                          ...(prev ?? { baseRev: active.rev, brief, sourceVersion: latestDraft?.version }),
                          text,
                          requestId: undefined,
                        };
                      })}
                      placeholder={brief ? activeKind.spinePlaceholder : activeKind.draftPlaceholder}
                    />
                    {conflict ? (
                      projectsRead.phase === 'loading' ? <span role="status">正在读取远端稿件…</span>
                        : projectsRead.phase === 'failed' || !(active.rev > conflict.after) ? (
                          <div className="sc-row" role="alert">
                            未能核实远端新版，本地稿已保留。
                            <Button size="sm" onClick={() => void loadProjects()}>重试读取</Button>
                          </div>
                        ) : (
                          <ConflictReview
                            key={JSON.stringify([active.id, active.rev])}
                            project={active}
                            edit={edit}
                            valid={valid}
                            submit={submitEdit}
                            discard={() => updateEdit(active.id, () => undefined)}
                          />
                        )
                    ) : (
                      <div className="sc-row">
                        <Button
                          variant="filled"
                          size="sm"
                          disabled={!edit || edit.saving || !valid}
                          onClick={() => submitEdit()}
                        >
                          {brief ? '确认并锁定主干' : '提交新稿'}
                        </Button>
                        {edit && !edit.saving && (
                          <Button
                            size="sm"
                            variant="text"
                            onClick={() => {
                              if (window.confirm('放弃这件作品的未提交修改？此操作无法撤销。')) {
                                updateEdit(active.id, () => undefined);
                              }
                            }}
                          >
                            放弃本地修改
                          </Button>
                        )}
                        {active.latestDiff && <span className="sc-muted">{active.latestDiff.summary}</span>}
                      </div>
                    )}
                    <p className="sc-muted">当前主线：{active.spine?.thesisOrGoal ?? active.brief.goal}</p>
                  </>
                ) : projectsRead.phase === 'ready' ? (
                  <p className="sc-muted" data-empty-state="projects">
                    尚未开启作品，点上方「新建作品」从半页开题简报起步。
                  </p>
                ) : null}
              </>
            )}
          </SurfaceCard>
          <CritiqueAnnotationsAside
            active={active}
            latestDraft={latestDraft}
            nextLayer={nextLayer}
            canCritique={canCritique}
            currentCritiqueLayer={currentCritiqueLayer}
            canReevaluateCritique={canReevaluateCritique}
            effectiveCritiqueSource={effectiveCritiqueSource}
            matchedCritiqueMeta={matchedCritiqueMeta}
            onRequestCritique={requestCritique}
          />
        </div>
      )}

      {tab === 'curiosity' && (
        <SurfaceCard tone="low" className="sc-panel">
          <h2 className="sc-h2">好奇心抽屉</h2>
          {data.echo && echoDismiss !== 'saving_hidden' && (
            <CuriosityEcho
              key={JSON.stringify([data.echo.noteId, data.echo.rev, active?.id, active?.title])}
              echo={data.echo}
              context={active ? { projectTitle: active.title } : {}}
              dismissState={echoDismiss === 'idle' ? undefined : echoDismiss}
              onDismissState={handleEchoDismiss}
              onDismiss={() => handleEchoDismiss('done')}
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
          {echoDismiss === 'saving_hidden' && <p role="status" className="sc-muted">正在确认收起旧日回声…</p>}
          <div className="sc-row">
            <input
              className="sc-field"
              aria-label="随手灵感"
              maxLength={240}
              value={openQ}
              onChange={e => handleOpenQChange(e.currentTarget.value)}
              placeholder="写下一个想慢慢琢磨的问题…"
            />
            <Button
              variant="tonal"
              size="sm"
              loading={curiosityBusy}
              disabled={!openQ.trim() || curiosityBusy}
              onClick={() => void saveCuriosityNote()}
            >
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
              {!curiosityBusy && showingCuriosityRefreshAlert && (
                <Button
                  type="button"
                  size="sm"
                  variant="text"
                  onClick={() => void refreshCuriosityList(curiosityStatus!.phase === 'saved_refresh_failed')}
                >
                  刷新列表
                </Button>
              )}
            </div>
          )}
          {!curiosityRead.hasSnapshot ? (
            curiosityRead.phase === 'loading' ? (
              <p role="status" className="sc-muted">正在读取好奇心抽屉…</p>
            ) : (
              <div className="sc-read-state" role="alert" data-read-state="failed">
                <span>暂时未能读取好奇心抽屉，请稍后重试。</span>
                <Button size="sm" variant="outlined" onClick={() => void loadCuriosity(active ?? undefined)}>
                  重试读取灵感
                </Button>
              </div>
            )
          ) : (
            <>
              {curiosityRead.phase === 'failed' && !showingCuriosityRefreshAlert && (
                <div className="sc-read-state" role="alert" data-read-state="stale">
                  <span>好奇心列表暂时未能刷新，当前保留此前读取的内容（未刷新）。</span>
                  <Button size="sm" variant="text" onClick={() => void loadCuriosity(active ?? undefined)}>
                    重试刷新灵感
                  </Button>
                </div>
              )}
              {data.notes.length > 0 ? (
                data.notes.map(n => (
                  <article key={n.id} className="sc-note">
                    <strong>{n.topic}</strong>
                    {n.excerpt && <p>{n.excerpt}</p>}
                    <Button type="button" size="sm" variant="text" onClick={() => exploreCuriosity(n)}>
                      和同伴一起探索
                    </Button>
                  </article>
                ))
              ) : curiosityRead.phase === 'ready' && !data.echo ? (
                <p className="sc-muted" data-empty-state="curiosity">
                  好奇心抽屉还是空的，想到什么随时记下来。
                </p>
              ) : null}
            </>
          )}
        </SurfaceCard>
      )}

      {tab === 'autonomy' && <AutonomyPanel />}
    </section>
  );
}

export default StudioCritiqueSurface;
