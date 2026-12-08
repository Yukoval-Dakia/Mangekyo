import { createContext, useCallback, useContext, useMemo, useRef, useState } from 'react';
import { drawingStroke, isRecord, type PivotActionsNodeV2 } from '@mangekyo/contracts/presentation';
import { artifactRequiresSubmission } from '../../../shared/presentation/index.ts';
import { ApiError } from '../api';
import { ErrorBoundary } from '../ui/ErrorBoundary';
import { assessmentMessage } from './artifact-assessment';
import { ArtifactView } from './ArtifactView';
import { editorDrafts } from './editor-draft.ts';
import { StrokeFigure, type MountedStroke } from './graphics';
import { sendIntent, type ArtifactIntentV1, type ArtifactSnapshotV1 } from './session-artifacts';
import { artifactAssetResolver } from './shadow-loop';

export type ApplySnapshot = (sent: ArtifactSnapshotV1, input: unknown) => void;
export type PivotActionItem = PivotActionsNodeV2['actions'][number];
type BridgePayload = Readonly<Record<string, unknown>>;
export type TurnArtifactCallbacks = {
  readonly onPivotAction?: ((prompt: string, action: PivotActionItem, snapshot: ArtifactSnapshotV1) => void) | undefined;
  readonly onBridgeStateChange?: ((mountId: string, patch: BridgePayload, snapshot: ArtifactSnapshotV1) => void) | undefined;
  readonly onBridgeSubmit?: ((mountId: string, capturePayload: BridgePayload, snapshot: ArtifactSnapshotV1) => void) | undefined;
};
export const TurnArtifactInteractionContext = createContext<TurnArtifactCallbacks | undefined>(undefined);

function readPersistedBridgeState(key: string): Readonly<Record<string, unknown>> {
  try {
    const raw = typeof sessionStorage !== 'undefined' ? sessionStorage.getItem(key) : null;
    const parsed: unknown = raw ? JSON.parse(raw) : null;
    return isRecord(parsed) ? parsed : {};
  } catch { return {}; }
}

function writePersistedBridgeState(key: string, state: Readonly<Record<string, unknown>>): void {
  try { if (typeof sessionStorage !== 'undefined') sessionStorage.setItem(key, JSON.stringify(state)); }
  catch { /* ignore storage quota or restricted context errors */ }
}

export function formatCanvasStateSummary(
  statesByMount: Readonly<Record<string, Readonly<Record<string, unknown>>>>, maxChars = 180,
): string {
  const flat = new Map<string, string>();
  for (const state of Object.values(statesByMount)) {
    for (const [key, val] of Object.entries(state)) {
      if (!key || key.startsWith('__') || key.endsWith(':params') || key === 'activePivot' || val == null) continue;
      if (typeof val === 'number' && Number.isFinite(val)) flat.set(key, Number(val.toFixed(3)).toString());
      else if (typeof val === 'boolean') flat.set(key, val ? 'true' : 'false');
      else if (typeof val === 'string' && val.trim()) {
        const trimmed = val.trim();
        flat.set(key, trimmed.length > 24 ? `${trimmed.slice(0, 23)}…` : trimmed);
      } else if (Array.isArray(val) && val.length > 0 && val.length <= 6 && !key.endsWith(':sketch')) {
        const items = val.filter(v => typeof v === 'string' || (typeof v === 'number' && Number.isFinite(v))).map(String);
        if (items.length) flat.set(key, `[${items.join(',')}]`);
      }
    }
  }
  if (!flat.size) return '';
  const prefix = '（当前交互画布状态：';
  const budget = Math.max(0, maxChars - prefix.length - 1);
  const parts: string[] = [];
  let used = 0;
  for (const [k, v] of flat) {
    const piece = `${k}=${v}`;
    const sep = parts.length ? 2 : 0;
    if (used + sep + piece.length > budget) break;
    parts.push(piece);
    used += sep + piece.length;
  }
  return parts.length ? `${prefix}${parts.join(', ')}）` : '';
}

export const isPracticeMount = (snapshot: ArtifactSnapshotV1): boolean =>
  Boolean(snapshot.assessment || snapshot.predicting || snapshot.prediction || artifactRequiresSubmission(snapshot.view));

export function TurnArtifacts({ mounts, apply, live, onPivotAction, onBridgeStateChange, onBridgeSubmit }: {
  mounts: ArtifactSnapshotV1[]; apply?: ApplySnapshot | undefined; live: boolean;
} & TurnArtifactCallbacks) {
  let announcement = '';
  const drawings = new Map<string, MountedStroke[]>();
  const works: (ArtifactSnapshotV1 | { key: string; strokes: MountedStroke[] })[] = [];
  for (const mount of mounts) {
    const { view } = mount;
    const stroke = view.version === 1 ? drawingStroke(view) : undefined;
    if (!stroke || view.version !== 1 || mount.predicting || mount.prediction || mount.submitted) {
      works.push(mount);
      continue;
    }
    const key = JSON.stringify([mount.sessionId, mount.turnId, view.drawingId, view.revision, stroke.scene.width, stroke.scene.height]);
    let strokes = drawings.get(key);
    if (!strokes) {
      strokes = [];
      drawings.set(key, strokes);
      works.push({ key, strokes });
    }
    strokes.push({ ...stroke, mountId: mount.mountId, title: view.title });
    announcement = `${view.title}，已画 ${strokes.length} 笔。${stroke.scene.description}`;
  }
  return (
    <>
      {live && <span role="status" className="visually-hidden">{announcement}</span>}
      {works.map(work =>
        'strokes' in work ? <StrokeFigure key={work.key} strokes={work.strokes} /> : (
          <TurnArtifact
            key={JSON.stringify([work.sessionId, work.turnId, work.mountId])} snapshot={work} apply={apply}
            onPivotAction={onPivotAction} onBridgeStateChange={onBridgeStateChange} onBridgeSubmit={onBridgeSubmit}
          />
        ),
      )}
    </>
  );
}

export function TurnArtifact({ snapshot, apply, onPivotAction, onBridgeStateChange, onBridgeSubmit }: {
  snapshot: ArtifactSnapshotV1; apply?: ApplySnapshot | undefined;
} & TurnArtifactCallbacks) {
  const ctx = useContext(TurnArtifactInteractionContext);
  const effectivePivot = onPivotAction ?? ctx?.onPivotAction;
  const effectiveBridgeChange = onBridgeStateChange ?? ctx?.onBridgeStateChange;
  const effectiveBridgeSubmit = onBridgeSubmit ?? ctx?.onBridgeSubmit;
  const [pending, setPending] = useState(false);
  const [problem, setProblem] = useState('');
  const [receipt, setReceipt] = useState('');
  const bridgeStorageKey = `mangekyo:bridge:${snapshot.mountId}`;
  const [localBridgeState, setLocalBridgeState] = useState<Readonly<Record<string, unknown>>>(() =>
    readPersistedBridgeState(bridgeStorageKey),
  );
  const sending = useRef(false);
  const retry = useRef<ArtifactIntentV1 | undefined>(undefined);
  const practice = isPracticeMount(snapshot);
  const mergedBridgeState = useMemo(
    () => ({ ...(snapshot.bridgeState ?? {}), ...localBridgeState }),
    [snapshot.bridgeState, localBridgeState],
  );

  const handleBridgeStateChange = useCallback((patch: BridgePayload) => {
    setLocalBridgeState(prev => {
      const next = { ...prev, ...patch };
      writePersistedBridgeState(bridgeStorageKey, next);
      return next;
    });
    effectiveBridgeChange?.(snapshot.mountId, patch, snapshot);
  }, [bridgeStorageKey, effectiveBridgeChange, snapshot]);
  const handleBridgeSubmit = useMemo(
    () => (effectiveBridgeSubmit ? (p: BridgePayload) => effectiveBridgeSubmit(snapshot.mountId, p, snapshot) : undefined),
    [effectiveBridgeSubmit, snapshot],
  );
  const handlePivotAction = useCallback((action: PivotActionItem) => {
    if (action.actionKind === 'toggle_layer') return;
    const explicitPrompt = typeof action.payload.prompt === 'string' ? action.payload.prompt.trim() : '';
    if (action.actionKind === 'switch_dimension') {
      const statePatch: Record<string, unknown> = { activePivot: action.id };
      for (const [k, v] of Object.entries(action.payload)) if (k !== 'prompt') statePatch[k] = v;
      handleBridgeStateChange(statePatch);
      if (explicitPrompt) effectivePivot?.(explicitPrompt, action, snapshot);
      return;
    }
    effectivePivot?.(explicitPrompt || action.label, action, snapshot);
  }, [effectivePivot, handleBridgeStateChange, snapshot]);

  async function dispatch(intent: ArtifactIntentV1) {
    if (!apply || sending.current || snapshot.submitted) return;
    sending.current = true;
    setPending(true);
    setProblem('');
    retry.current = intent;
    try {
      const result = await sendIntent(snapshot, intent);
      setReceipt('已保存');
      retry.current = undefined;
      apply(snapshot, result.snapshot);
    } catch (error) {
      if (error instanceof ApiError) {
        if (error.status === 503) apply(snapshot, null);
        else if ([401, 403, 404, 409].includes(error.status)) apply(snapshot, undefined);
        if (error.status < 500) retry.current = undefined;
        setProblem(error.message);
      } else setProblem('尚未收到回执，可重发原请求。');
    } finally {
      sending.current = false;
      setPending(false);
    }
  }

  return (
    <div className={`turn-artifact ${practice ? 'turn-artifact--practice' : 'turn-artifact--demo'}`}>
      {practice && (
        <div className="artifact-role-bar">
          <span className="m3e-tonal-chip m3e-tonal-chip--amber">独立作答 · 交互练习</span>
          <span className="artifact-role-hint">完成当前独立作答后可提交检验</span>
        </div>
      )}
      <fieldset inert={!apply} disabled={!apply || snapshot.submitted || pending} className="artifact-controls">
        <ErrorBoundary scope="card" resetKey={snapshot.viewSeq} title="这张互动图解暂时无法展示">
          <ArtifactView
            key={JSON.stringify([snapshot.viewSeq, snapshot.predicting])}
            drafts={apply ? editorDrafts : undefined} view={snapshot.view} mount={snapshot} sessionId={snapshot.sessionId}
            resolveAsset={artifactAssetResolver(snapshot.sessionId)} hostState={snapshot.hostState}
            unavailable={snapshot.unavailable} saved={snapshot.saved} bridgeState={mergedBridgeState}
            onBridgeStateChange={handleBridgeStateChange} onBridgeSubmit={handleBridgeSubmit}
            onPivotAction={handlePivotAction} calcBindings={snapshot.calcBindings}
            calcVerification={snapshot.calcVerification} calcSnapshots={snapshot.calcSnapshots}
            readOnly={!apply || snapshot.submitted || pending} onAction={dispatch}
          />
        </ErrorBoundary>
      </fieldset>
      {snapshot.prediction && <p>当时的预测 · {snapshot.prediction.answer.text}</p>}
      {snapshot.commandId && <p>{snapshot.submitted ? '已提交' : '已保存'}</p>}
      {problem && retry.current && <button onClick={() => dispatch(retry.current!)}>重发原请求</button>}
      <div className="artifact-status" role="status">
        {snapshot.assessment && <p><strong>{assessmentMessage(snapshot.assessment)}</strong></p>}
        {receipt && <p>{receipt}</p>}
        {pending && <p>正在等待操作回执…</p>}
        {problem && <p>{problem}</p>}
      </div>
    </div>
  );
}
