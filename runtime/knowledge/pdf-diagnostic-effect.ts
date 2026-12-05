import { readPdfProcessVision } from '../../executors/document-extraction/paper-process-vision.ts';
import type { Db, Json, ReadTransaction } from '../../kernel/src/host-api.ts';
import { runEffect, type EffectRequest } from '../../kernel/src/work/index.ts';
import { RequestError } from '../host-core/endpoint-kit.ts';
import { dispatchLockedEffect } from '../host-core/http-kit.ts';
import { stableId, studioHost } from '../host-core/identity.ts';
import type { resolveVisionIntakeTarget } from '../host-core/intake-vision.ts';

type Session = {
  readonly authorize: (tx: ReadTransaction) => Promise<void>;
  readonly target: NonNullable<Awaited<ReturnType<typeof resolveVisionIntakeTarget>>>;
  readonly signal: AbortSignal;
};

export function pdfDiagnosticEffect(db: Db, session: Session) {
  const { authorize, target, signal } = session;
  const host = studioHost(db);
  return async (request: Pick<EffectRequest, 'ownerId' | 'stepKey' | 'input'>, image: Parameters<typeof readPdfProcessVision>[0],
    stage: Omit<Parameters<typeof readPdfProcessVision<Json>>[1], 'fetch' | 'signal' | 'visionConfig'>) => {
    for (let attempt = 0; ; attempt++) {
      signal.throwIfAborted();
      let sentHere = false;
      const effect = await runEffect(db, {
        ...request, learner: host.learner, ownerKind: 'session', label: 'pdf-process-vision-v2',
        stepKey: attempt === 0 ? request.stepKey : stableId('pdf-process-empty-retry', request.stepKey, String(attempt)),
      }, async (_providerEffectId, checkDispatch) => {
        sentHere = true;
        const output = await readPdfProcessVision(image, {
          ...stage, signal, visionConfig: target.config,
          fetch: (url, init) => dispatchLockedEffect(db, host.learner, checkDispatch, authorize,
            () => fetch(url, init), started => started),
        });
        if (output.kind === 'empty') return { kind: 'empty' };
        const { output: rows, usage } = output.result;
        return { kind: 'read', rows, trace: { route: target.route, model: target.config.model, durationMs: usage.durationMs,
          inputTokens: usage.inputTokens ?? null, outputTokens: usage.outputTokens ?? null } };
      }, authorize);
      if (effect.kind !== 'done' || !effect.result || typeof effect.result !== 'object' || !('kind' in effect.result))
        throw new RequestError(409, '这次视觉请求的结果尚未确认。', 'pdf_diagnostic_outcome_unknown');
      if (effect.result.kind === 'read' && 'rows' in effect.result) return effect.result.rows;
      if (effect.result.kind !== 'empty')
        throw new RequestError(409, '这次视觉请求的结果尚未确认。', 'pdf_diagnostic_outcome_unknown');
      // Only a later, user-initiated POST may advance past a completed empty reply.
      if (sentHere) throw new RequestError(409, '视觉模型返回了空响应。请再次点击「分析本页笔迹」重试。', 'pdf_diagnostic_empty');
    }
  };
}
