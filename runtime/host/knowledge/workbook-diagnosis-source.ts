import type * as k from '@mangekyo/kernel/host-api';
import type { StudioDiagnosisAccess } from '@mangekyo/module-activity/views/diagnosis-contracts';
import type { SourceRefV1 } from '@mangekyo/module-activity/views/source-values';
import * as wb from '@mangekyo/module-activity/views/workbook-values';
import { type openWorkbookQuestionSources, resolveSource } from './source-read.ts';

export async function openWorkbookDiagnosisSource(
  tx: k.ReadTransaction, reference: string | SourceRefV1,
  access: StudioDiagnosisAccess & { held?: ReadonlySet<string> },
) {
  if (typeof reference !== 'string' && (reference.fact.type !== wb.workbookAttemptType || reference.anchor.kind !== 'whole')) return;
  const id = typeof reference === 'string' ? reference : reference.fact.id;
  let submission: k.FactSnapshot | undefined;
  let basis: Awaited<ReturnType<typeof openWorkbookQuestionSources>>;
  const source = await resolveSource(tx, reference, {
    recipient: 'workspace',
    rootType: wb.workbookAttemptType,
    ...access,
    trackWorkbookBasis(value) { basis = value; },
    track(fact: k.FactSnapshot, mode?: 'pinned' | 'following', submissionOnly?: true) {
      if (fact.ref.id === id && fact.type === wb.workbookAttemptType) submission = fact;
      access.track(fact, mode, submissionOnly);
    },
  });
  if (!source || !submission) return;
  return { source, submission, basis };
}
