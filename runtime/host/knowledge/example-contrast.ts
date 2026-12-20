import type { ReadTransaction } from '@mangekyo/kernel/host-api';
import { detectSafetyFallback } from '@mangekyo/module-learner/views/autonomy-fading';
import {
  competingIntuition, projectExampleContrast, type OpenedMisconception,
} from '@mangekyo/module-learner/views/misconception';
import { stripMkxToFallback } from '@mangekyo/presentation-runtime/mkx';
import { parseWorkedExample, type ExampleContrast, type ExampleContrasts } from '@mangekyo/presentation-runtime/worked-example';
import { teachingRead } from '../core/identity.ts';
import { openFactWith } from './claim-evidence.ts';
import { readAutonomyEvidence } from './autonomy-evidence.ts';
import { readMisconceptions } from './misconceptions.ts';
import { readRecoveryGuard } from './recovery-rhythm.ts';

type ReadingBlock = { id: string; text: string; concepts: readonly string[] };
type Intuition = NonNullable<ReturnType<typeof competingIntuition>>;

export async function readExampleContrasts(
  tx: ReadTransaction, blocks: readonly ReadingBlock[], asOf: string, opened?: readonly OpenedMisconception[],
): Promise<ExampleContrasts | undefined> {
  const examples = blocks.flatMap(({ id, text, concepts }) => {
    if (!concepts.length || !text.toLowerCase().includes('[!example]')) return [];
    const example = parseWorkedExample(stripMkxToFallback(text));
    const step = example?.steps?.[0];
    if (!example || !step) return [];
    return [{ id, concepts, example }];
  });
  if (!examples.length) return;
  const ids = [...new Set(examples.flatMap(b => b.concepts))];
  const causes = opened ?? (await readMisconceptions(tx, f => f.ref.learner === tx.learner, ids)).items;
  const read = teachingRead(tx);
  const cues = new Map<string, Intuition>();
  for (const { value } of causes) {
    if (!ids.includes(value.conceptId)) continue;
    const cue = competingIntuition(value);
    if (!cue || cue.strength <= (cues.get(value.conceptId)?.strength ?? -Infinity)) continue;
    const concept = await openFactWith(read, value.conceptId);
    if (concept && ['content.asset', 'activity.workspaceEntry'].includes(concept.type)) cues.set(value.conceptId, cue);
  }
  if (!cues.size) return;
  const zone = Intl.DateTimeFormat().resolvedOptions().timeZone || 'Asia/Shanghai';
  const guard = await readRecoveryGuard(tx, asOf, zone, false, false);
  if (detectSafetyFallback(guard)) return;
  const { recentCount, consecutiveFailures } = await readAutonomyEvidence(tx, 'teaching');
  if (!recentCount || detectSafetyFallback({ ...guard, consecutiveFailures })) return;
  const result: Record<string, ExampleContrast> = Object.create(null);
  for (const { id, concepts, example } of examples) {
    const cue = concepts.map(c => cues.get(c)).find(c => c !== undefined);
    const contrast = cue && projectExampleContrast(example, cue);
    if (contrast) result[id] = contrast;
  }
  return Object.keys(result).length ? result : undefined;
}
