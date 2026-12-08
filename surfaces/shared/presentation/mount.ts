import type { Artifact, ArtifactAction, InteractiveArtifact } from './index.ts';
import { isRecord } from '../../../packages/contracts/presentation.ts';

export type ArtifactMount = { mountId: string; stateRev: number };
export interface ArtifactIntentV1 {
  version: 1;
  requestId: string;
  mountId: string;
  baseStateRev: number;
  action: ArtifactAction;
}

// A projection is supplied by the host for this exact mount, state and logic.
// The view cannot supply its own state or executable content.
export interface HostStateV1 extends ArtifactMount {
  version: 1;
  artifactId: string;
  revision: string;
  logic: { id: string; revision: string };
  inputs: Record<string, string>;
}

export function operationLocks(view: InteractiveArtifact, mount: ArtifactMount, state?: HostStateV1) {
  const locks = new Map<string, string>();
  const spec = view.interaction;
  if (!spec) return locks;
  const valid =
    state?.version === 1 &&
    state.mountId === mount.mountId &&
    state.stateRev === mount.stateRev &&
    state.artifactId === view.id &&
    state.revision === view.revision &&
    state.logic?.id === spec.logic.id &&
    state.logic.revision === spec.logic.revision &&
    isRecord(state.inputs) &&
    Object.keys(state.inputs).length === spec.inputs.length &&
    spec.inputs.every(
      (i) => Object.hasOwn(state.inputs, i.id) && i.values.includes(state.inputs[i.id]!),
    );
  for (const op of spec.operations) {
    if (!valid || state.inputs[op.input] !== op.equals) locks.set(op.target, op.unavailable);
  }
  return locks;
}

/**
 * Project the exercise screen after the host has authorized its mount.
 * 只有宿主确认能解析出字节的资产才保留为媒体块；其余降级为文字。
 */
export function exerciseView<V extends InteractiveArtifact>(full: V, predictionPrompt: string | null, assets: readonly string[] = []): InteractiveArtifact {
  if (predictionPrompt !== null) {
    return {
      version: 1,
      id: full.id,
      revision: full.revision,
      title: '先写下你的预测',
      fallback: predictionPrompt,
      sections: [
        {
          id: 'prediction',
          title: '观察之前',
          layout: 'stack',
          nodes: [
            { kind: 'note', id: 'estimate', label: predictionPrompt },
            {
              kind: 'action',
              id: 'record-prediction',
              label: '保存预测',
              intent: 'saveDraft',
              inputs: ['estimate'],
            },
          ],
        },
      ],
    };
  }
  if (full.version === 2) {
    return {
      ...full,
      sections: full.sections.map((section) => ({
        ...section,
        nodes: section.nodes.map((n) =>
          n.kind === 'asset' && !assets.includes(n.assetId)
            ? n.media === 'image'
              ? { kind: 'text' as const, id: n.id, text: n.label + '（媒体尚未授权）' }
              : { kind: 'shadow' as const, id: n.id, label: n.label }
            : n,
        ),
      })),
    };
  }
  return {
    ...full,
    sections: full.sections.map((section) => ({
      ...section,
      nodes: section.nodes.map((n) =>
        n.kind === 'asset' && !assets.includes(n.assetId)
          ? n.media === 'image'
            ? { kind: 'text' as const, id: n.id, text: n.label + '（媒体尚未授权）' }
            : { kind: 'shadow' as const, id: n.id, label: n.label }
          : n,
      ),
    })),
  };
}

export function savedArtifactCheckpoints(history: readonly {action: ArtifactAction; prediction: boolean}[]) {
  // For each input return its most recent checkpoint. Full action records stay in activity.
  const covered = new Set<string>();
  const saved = [];
  for (const event of history.toReversed()) {
    if (event.prediction) continue;
    const answers = Object.fromEntries(
      Object.entries(event.action.answers).filter(([id]) => !covered.has(id)),
    );
    if (Object.keys(answers).length === 0) continue;
    for (const id of Object.keys(answers)) covered.add(id);
    const { omitted, steps } = event.action.trace;
    saved.unshift({
      answers,
      trace: { omitted, steps: steps.filter((step) => Object.hasOwn(answers, step.nodeId)) },
    });
  }
  return saved;
}

/** The projection of an initially empty, single-submit passage question. */
export function sentenceBreakQuestion(view: Artifact) {
  const nodes = view.sections.flatMap(section => section.nodes);
  const submits = nodes.filter(node => node.kind === 'action' && node.intent === 'submit');
  const submit = submits[0];
  const input = submit?.kind === 'action' ? nodes.find(node => node.id === submit.inputs[0]) : undefined;
  if (submits.length !== 1 || submit?.kind !== 'action' || submit.inputs.length !== 1 ||
      input?.kind !== 'selection' || input.layout !== 'passage' || input.selected.length)
    throw new Error('正式断句须有一个提交动作和一个初始为空的断点作答位。');
  return { itemId: submit.id, slotId: input.id, breakpointIds: input.items.map(({ id }) => id) };
}
