import {createContext, useContext, useEffect, useRef, useState, useSyncExternalStore, type ReactNode} from 'react';
import type { StuckReorientation } from './workbook-v2/types.ts';
import {api, ApiError} from './api';
import {capsuleLabel, type ReadingContextEntry} from './paper-reading-capsule';
import {
  CalcBindingStrip,
  type CalcArtifactBinding,
  type CalcBindingsFreezeVerification,
} from './presentation/CalcBindingBadge';

export {
  CalcBindingStrip,
  type CalcArtifactBinding,
  type CalcBindingsFreezeVerification,
};

function onVisibilityChange(notify: () => void) {
  document.addEventListener('visibilitychange', notify);
  return () => document.removeEventListener('visibilitychange', notify);
}
export function useVisibleDocument() {
  return useSyncExternalStore(onVisibilityChange, () => document.visibilityState === 'visible');
}

type Pinned = {id: string; rev: number};
type QuestionPermit = {
  paper: Pinned;
  permit: string;
  items: readonly string[];
  attempt?: Pinned;
  calcBindings?: readonly CalcArtifactBinding[];
  calcVerification?: CalcBindingsFreezeVerification;
};
type DeferredLabels = {
  paperRev: number;
  attemptRef?: Pinned;
  calcBindings?: readonly CalcArtifactBinding[];
  calcVerification?: CalcBindingsFreezeVerification;
  items: {
    itemId: string;
    readingContext: ReadingContextEntry[];
    calcBindings?: readonly CalcArtifactBinding[];
    calcVerification?: CalcBindingsFreezeVerification;
  }[];
};
const Presentation = createContext<{
  grant: QuestionPermit | null;
  labels?: DeferredLabels | undefined;
  calcBindings?: readonly CalcArtifactBinding[] | undefined;
  calcVerification?: CalcBindingsFreezeVerification | undefined;
}>({grant: null});

export function QuestionPresentation({
  value,
  calcBindings,
  calcVerification,
  children,
}: {
  value: QuestionPermit | null;
  calcBindings?: readonly CalcArtifactBinding[] | undefined;
  calcVerification?: CalcBindingsFreezeVerification | undefined;
  children: ReactNode;
}) {
  const visible = useVisibleDocument();
  const [result, setResult] = useState<{scope: string; labels: DeferredLabels}>();
  const paper = value?.paper;
  const attempt = value?.attempt;
  const scope = visible && value ? JSON.stringify([value.paper.id, value.paper.rev, value.permit,
    attempt?.id, attempt?.rev, [...value.items].sort()]) : undefined;
  const params = new URLSearchParams({paperRev: String(paper?.rev)});
  if (attempt) {
    params.set('attemptId', attempt.id);
    params.set('attemptRev', String(attempt.rev));
  }
  const path = paper && '/papers/' + encodeURIComponent(paper.id) + '/reading-context?' + params;
  const rev = paper?.rev, attemptId = attempt?.id, attemptRev = attempt?.rev;
  useEffect(() => {
    setResult(undefined);
    if (!path || !scope) return;
    const controller = new AbortController();
    void api<DeferredLabels>(path, {signal: controller.signal}).then(labels => {
      if (!controller.signal.aborted && labels?.paperRev === rev && Array.isArray(labels.items) &&
          labels.items.every(item => typeof item?.itemId === 'string' && item.itemId.length > 0 &&
            Array.isArray(item.readingContext) && item.readingContext.every(entry =>
              entry && capsuleLabel(entry.kind) && typeof entry.ref === 'string' && entry.ref.trim())) &&
          new Set(labels.items.map(item => item.itemId)).size === labels.items.length &&
          (attemptId === undefined ? labels.attemptRef === undefined :
            labels.attemptRef?.id === attemptId && labels.attemptRef.rev === attemptRev)) {
        setResult({scope, labels});
      }
    }).catch(() => { /* Optional reading context can be unavailable. */ });
    return () => controller.abort();
  }, [path, scope, rev, attemptId, attemptRev]);
  const labels = result && result.scope === scope ? result.labels : undefined;
  return (
    <Presentation
      value={{
        grant: value,
        labels,
        calcBindings: calcBindings ?? value?.calcBindings,
        calcVerification: calcVerification ?? value?.calcVerification,
      }}
    >
      {children}
    </Presentation>
  );
}

export function useQuestionPresentation(itemId: string) {
  const {grant: granted, labels, calcBindings: providerBindings, calcVerification: providerVerification} = useContext(Presentation);
  if (!granted?.items.includes(itemId)) return null;
  const {paper, permit, attempt} = granted;
  // A successful snapshot covers the whole mount, including items omitted because they have no cards.
  const matchedItem = labels?.items.find(item => item.itemId === itemId);
  const confirmed = labels && (matchedItem?.readingContext ?? []);
  const calcBindings = matchedItem?.calcBindings ?? labels?.calcBindings ?? providerBindings;
  const calcVerification = matchedItem?.calcVerification ?? labels?.calcVerification ?? providerVerification;
  return {
    paper,
    permit,
    confirmed,
    ...(attempt ? {attempt} : {}),
    ...(calcBindings && calcBindings.length > 0 ? {calcBindings} : {}),
    ...(calcVerification ? {calcVerification} : {}),
  };
}

type Receipt = {key: string; permit?: string; error?: string; denied?: boolean};
const validRev = (rev?: number): rev is number => rev !== undefined && Number.isSafeInteger(rev) && rev > 0;

/** The permit commits the possibility of exposure. Only the mounted foreground view confirms display. */
export function useWorkbookPresentation(
  paperId: string, revision: number | undefined, items: readonly string[],
  binding?: {kind: 'question' | 'solution'; attempt: {id: string; rev?: number}; recheckKey?: string; generation?: string},
) {
  const visible = useVisibleDocument();
  const [receipts, setReceipts] = useState(new Map<string, Receipt>());
  const [confirmationError, setConfirmationError] = useState<Receipt>();
  type Confirmation = {recorded: boolean; displayId?: string; stuckReorientation?: StuckReorientation};
  const [confirmed, setConfirmed] = useState<Confirmation & {key: string}>();
  const [confirmRetry, setConfirmRetry] = useState(0);
  const attempt = binding?.attempt;
  const invalid = !validRev(revision) || (attempt !== undefined && (!attempt.id || !validRev(attempt.rev)));
  const ref = attempt && validRev(attempt.rev) ? {id: attempt.id, rev: attempt.rev} : undefined;
  const payload = JSON.stringify({paper: {id: paperId, rev: revision}, items: [...new Set(items)].sort(),
    kind: binding?.kind ?? 'question',
    ...(ref && (binding?.kind === 'solution' ? {submission: ref} : {
      attemptRef: ref, timeZone: Intl.DateTimeFormat().resolvedOptions().timeZone,
    }))});
  // Only historical questions share a cache. Leaving the foreground, changing
  // a pinned revision or observing deletion retires the entire grant set.
  const historical = binding?.kind === 'question' && ref;
  const scope = !visible ? undefined : historical
    ? JSON.stringify([paperId, revision, ref, binding.generation])
    : payload;
  const key = JSON.stringify([payload, scope]);
  const path = '/papers/' + encodeURIComponent(paperId) + '/presentation';
  const needed = items.length > 0;
  const request = visible && needed && !invalid;
  const current = receipts.get(key);
  const permit = request && current?.permit;
  useEffect(() => {
    setReceipts(new Map());
  }, [scope]);
  useEffect(() => {
    setConfirmationError(undefined);
    setConfirmed(undefined);
    if (!request || current?.permit || current?.error) return;
    const save = (receipt: Receipt) => {
      setReceipts(previous => new Map(previous).set(key, receipt));
    };
    const controller = new AbortController();
    api<{permit: string}>(path, {method: 'POST', body: {...JSON.parse(payload), phase: 'permit'}, signal: controller.signal})
      .then(result => {
        if (!result || typeof result.permit !== 'string' || !result.permit) throw new Error();
        if (!controller.signal.aborted) save({key, permit: result.permit});
      })
      .catch(error => {
        if (!controller.signal.aborted) save({
          key, error: error instanceof ApiError ? error.message : '无法确认展示许可。',
          denied: current?.denied || (error instanceof ApiError && [400, 401, 403, 404, 409, 410].includes(error.status)),
        });
      });
    return () => controller.abort();
  }, [request, path, key, payload, current]);
  const recheck = binding?.recheckKey ?? '';
  const answering = !binding;
  const pending = useRef(new Set<Promise<void>>());
  const confirmInput = useRef<(() => void) | undefined>(undefined);
  useEffect(() => {
    if (!permit) return;
    const controller = new AbortController();
    const scheduled = Promise.withResolvers<void>();
    pending.current.add(scheduled.promise);
    void scheduled.promise.then(() => pending.current.delete(scheduled.promise));
    let sent = false;
    const confirm = () => {
      if (sent || controller.signal.aborted || document.visibilityState !== 'visible') return;
      sent = true;
      // Once painted, changing questions retires the UI callback only. Never invent a receipt at submit.
      const signal = answering ? AbortSignal.timeout(10_000) : controller.signal;
      const receipt = api<Confirmation>(path, {
        method: 'POST', body: {...JSON.parse(payload), phase: 'displayed', permit}, signal,
      }).then(result => {
        if (result?.recorded !== true) throw new Error();
        if (!controller.signal.aborted) {
          setConfirmationError(undefined);
          setConfirmed({...result, key});
        }
      }).catch(error => {
        if (controller.signal.aborted) return;
        if (error instanceof ApiError && error.status >= 400 && error.status < 500) {
          setReceipts(new Map([[key, {key, error: error.message, denied: true}]]));
        } else setConfirmationError({key, error: '未收到展示回执。'});
      });
      scheduled.resolve(receipt);
    };
    if (answering) confirmInput.current = confirm;
    let frame = requestAnimationFrame(() => { frame = requestAnimationFrame(confirm); });
    return () => {
      cancelAnimationFrame(frame);
      if (!sent) scheduled.resolve();
      controller.abort();
      confirmInput.current = undefined;
    };
  }, [path, payload, key, permit, confirmRetry, recheck, answering]);

  const unconfirmed = confirmationError?.key === key ? confirmationError.error : undefined;
  return {
    witnessInput: (itemId: string) => { if (items.includes(itemId)) confirmInput.current?.(); },
    settleDisplays: () => Promise.all(pending.current),
    questionPermit: permit && binding?.kind !== 'solution' && revision
      ? {paper: {id: paperId, rev: revision}, permit, items, ...(ref && {attempt: ref})} : null,
    allowed: !needed || Boolean(permit),
    frozenTextAllowed: Boolean(historical && request && !current?.denied),
    stuckReorientation: confirmed?.key === key && permit ? confirmed.stuckReorientation : undefined,
    displayId: confirmed?.key === key && permit ? confirmed.displayId : undefined,
    error: needed && invalid ? '缺少固定版本，无法展示。' : current?.error ?? unconfirmed,
    retry: () => {
      if (unconfirmed && permit) setConfirmRetry(n => n + 1);
      else setReceipts(previous => {
        const next = new Map(previous);
        // Retrying a denial must not briefly expose the old text.
        if (previous.get(key)?.denied) next.set(key, {key, denied: true});
        else next.delete(key);
        return next;
      });
    },
  };
}
