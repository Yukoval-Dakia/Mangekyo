import type * as k from '@mangekyo/kernel/host-api';
import type { StudioDiagnosisAccess } from '@mangekyo/module-activity/views/diagnosis-contracts';
import type { SourceRefV1 } from '@mangekyo/module-activity/views/source-values';
import * as wb from '@mangekyo/module-activity/views/workbook-values';
import { openWorkbookQuestionSources, resolveSource } from './source-read.ts';

export async function openWorkbookDiagnosisSource(tx: k.ReadTransaction, reference: string | SourceRefV1, access: StudioDiagnosisAccess) {
  if (typeof reference !== 'string' && (reference.fact.type !== wb.workbookAttemptType || reference.anchor.kind !== 'whole')) return;
  const id = typeof reference === 'string' ? reference : reference.fact.id;
  let submission: k.FactSnapshot | undefined;
  const source = await resolveSource(tx, reference, {
    recipient: 'workspace',
    rootType: wb.workbookAttemptType,
    maySend: access.maySend,
    track(fact: k.FactSnapshot, mode?: 'pinned' | 'following') {
      if (fact.ref.id === id && fact.type === wb.workbookAttemptType) submission = fact;
      access.track(fact, mode);
    },
  });
  if (!source || !submission) return;
  // The learner's own submission and the complete diagnostic basis are different
  // capabilities. Keep only the witnesses of the authorized root on downgrade.
  const dependencies: Parameters<StudioDiagnosisAccess['track']>[] = [];
  const basis = await openWorkbookQuestionSources(tx, submission, {
    ...access, track: (...args) => { dependencies.push(args); },
  });
  if (basis) for (const args of dependencies) access.track(...args);
  return { source, submission, basis };
}
