import { useMemo, useRef, useState } from 'react';
import { drawingStroke, isRecord } from '@mangekyo/presentation-runtime';
import { artifactNodes, artifactRequiresSubmission, operationLocks } from '../../../shared/presentation/index.ts';
import { ApiError } from '../api';
import { ErrorBoundary } from '../ui/ErrorBoundary';
import { assessmentMessage } from './artifact-assessment';
import { ArtifactView } from './ArtifactView';
import { editorDrafts } from './editor-draft.ts';
import { StrokeFigure, type MountedStroke } from './graphics';
import { sendIntent, type ArtifactIntentV1, type ArtifactSnapshotV1 } from './session-artifacts';
import { artifactAssetResolver } from './shadow-loop';

export type ApplySnapshot = (sent: ArtifactSnapshotV1, input: unknown) => void;
function readPersistedBridgeState(key: string): Readonly<Record<string, unknown>> {
  try {
    const raw = typeof sessionStorage !== 'undefined' ? sessionStorage.getItem(key) : null;
    const parsed: unknown = raw ? JSON.parse(raw) : null;
    return isRecord(parsed) ? parsed : {};
  } catch { return {}; }
}

export const isPracticeMount = (snapshot: ArtifactSnapshotV1): boolean =>
  Boolean(snapshot.assessment || snapshot.predicting || snapshot.prediction || artifactRequiresSubmission(snapshot.view));

export function TurnArtifacts({ mounts, apply, live }: {
  mounts: ArtifactSnapshotV1[]; apply?: ApplySnapshot | undefined; live: boolean;
}) {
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
          />
        ),
      )}
    </>
  );
}

export function TurnArtifact({ snapshot, apply }: {
  snapshot: ArtifactSnapshotV1; apply?: ApplySnapshot | undefined;
}) {
  const [pending, setPending] = useState(false);
  const [problem, setProblem] = useState('');
  const [receipt, setReceipt] = useState('');
  const bridgeStorageKey = `mangekyo:bridge:${snapshot.mountId}`;
  const [localBridgeState] = useState<Readonly<Record<string, unknown>>>(() =>
    readPersistedBridgeState(bridgeStorageKey),
  );
  const sending = useRef(false);
  const retry = useRef<ArtifactIntentV1 | undefined>(undefined);
  const practice = snapshot.view.version === 1 && isPracticeMount(snapshot);
  const readOnly = !apply || snapshot.submitted || pending;
  const locks = operationLocks(snapshot.view, snapshot, snapshot.hostState);
  const canSubmit = practice && !readOnly && artifactNodes(snapshot.view).some(node =>
    node.kind === 'action' && node.intent === 'submit' && !locks.has(node.id) && !Object.hasOwn(snapshot.unavailable, node.id));
  const mergedBridgeState = useMemo(
    () => ({ ...(snapshot.bridgeState ?? {}), ...localBridgeState }),
    [snapshot.bridgeState, localBridgeState],
  );

  async function dispatch(intent: ArtifactIntentV1) {
    if (snapshot.view.version === 2 || !apply || sending.current || snapshot.submitted) return;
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
      } else setProblem('还不能确认是否成功，可以重试。');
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
          {canSubmit && <span className="artifact-role-hint">完成当前独立作答后可提交检验</span>}
        </div>
      )}
      <fieldset disabled={snapshot.view.version === 1 && readOnly} className="artifact-controls">
        <ErrorBoundary scope="card" resetKey={snapshot.viewSeq} title="这张互动图解暂时无法展示">
          <ArtifactView
            key={JSON.stringify([snapshot.viewSeq, snapshot.predicting])}
            drafts={apply ? editorDrafts : undefined} view={snapshot.view} mount={snapshot} sessionId={snapshot.sessionId}
            resolveAsset={artifactAssetResolver(snapshot.sessionId)} hostState={snapshot.hostState}
            unavailable={snapshot.unavailable} saved={snapshot.saved} bridgeState={mergedBridgeState}
            calcBindings={snapshot.calcBindings}
            calcVerification={snapshot.calcVerification} calcSnapshots={snapshot.calcSnapshots}
            readOnly={readOnly} onAction={dispatch}
          />
        </ErrorBoundary>
      </fieldset>
      {snapshot.prediction && <p>当时的预测 · {snapshot.prediction.answer.text}</p>}
      {snapshot.commandId && <p>{snapshot.submitted ? '已提交' : '已保存'}</p>}
      {problem && retry.current && <button onClick={() => dispatch(retry.current!)}>重试</button>}
      <div className="artifact-status" role="status">
        {snapshot.assessment && <p><strong>{assessmentMessage(snapshot.assessment)}</strong></p>}
        {receipt && <p>{receipt}</p>}
        {pending && <p>正在确认结果…</p>}
        {problem && <p>{problem}</p>}
      </div>
    </div>
  );
}
