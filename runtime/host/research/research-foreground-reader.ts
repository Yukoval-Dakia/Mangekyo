import {
  parseManifest,
  revalidateManifest,
  type ReadContext,
  type ReadTransaction,
  type Revision,
  type Tick,
} from '@mangekyo/kernel';
import { listResearchForeground, readResearchWatermark } from './research-reads.ts';
import { studyTurn } from '@mangekyo/module-activity/facts/values';
import type { ForegroundDigest } from '@mangekyo/module-activity/facts/foreground-digest';
import { researchPurpose } from '../../../modules/companion/research.ts';

type ResearchForegroundOptions = {
  slotType: string;
  purpose: string;
  methodName: string;
  companionTeachingMethods: readonly string[];
  researchReader: (tx: ReadTransaction) => Pick<ReadContext, 'fact'>;
  whenAvailable: <T>(read: () => Promise<T>) => Promise<T | null>;
  isDeepStrictEqual: (left: unknown, right: unknown) => boolean;
};

export function createResearchForegroundReader(options: ResearchForegroundOptions) {
  const { slotType, purpose, methodName, companionTeachingMethods, researchReader, whenAvailable, isDeepStrictEqual } = options;
  const foregroundLimit = 4;



  async function newResearchWatermark(tx: ReadTransaction) {
    const { rows: [row] } = await readResearchWatermark(tx, slotType, companionTeachingMethods, researchPurpose);
    return row && BigInt(row.observed) > BigInt(row.reviewed) ? row : null;
  }

  async function readResearchForeground(tx: ReadTransaction, reviewed: Tick) {
    const { rows } = await listResearchForeground<ForegroundDigest>(tx, slotType, methodName, researchPurpose, reviewed, foregroundLimit + 1);
    const read = researchReader(tx);
    const events = [];
    for (const row of rows.slice(0, foregroundLimit)) {
      const { digest } = row;
      if (digest?.id !== row.turn_id || digest.kind !== 'companion_completed' ||
          typeof digest.summary !== 'string' || !digest.summary.trim() || digest.summary.length > 160 ||
          !Array.isArray(digest.sourceRefs)) continue;
      let manifest;
      try { manifest = parseManifest(row.manifest); } catch { continue; }
      const inputs = manifest.inputs.filter(input => input.kind === 'fact');
      const turn = inputs.find(input => input.id === row.turn_id && input.mode === 'following');
      if (manifest.purpose !== purpose || inputs.length !== manifest.inputs.length || !turn ||
          !digest.sourceRefs.some(ref => isDeepStrictEqual(ref, turn)) ||
          !digest.sourceRefs.every(ref => inputs.some(input => isDeepStrictEqual(ref, input))) ||
          (await revalidateManifest(tx, manifest)).kind !== 'valid') continue;
      const authorized = await whenAvailable(async () => {
        for (const input of inputs) {
          const current = await read.fact(input.id, { mode: 'following' });
          if (current.accessEpoch !== input.accessEpoch || !current.purpose.includes(researchPurpose)) return false;
          const fact = input.mode === 'pinned' && current.ref.rev !== input.rev
            ? await read.fact(input.id, { mode: 'pinned', rev: input.rev as Revision }) : current;
          if (fact.ref.rev !== input.rev || !fact.purpose.includes(researchPurpose)) return false;
          if (fact.type === 'activity.studyTurn') {
            const submission = studyTurn(fact.value);
            if (submission.allowBackgroundUnderstanding || (input === turn && submission.workspaceRevision)) return false;
          }
        }
        return true;
      });
      if (authorized) events.push({ event_id: row.id, kind: digest.kind, fact_ref: turn.id, fact_rev: turn.rev,
        payload: { digest: digest.summary, source_refs: digest.sourceRefs.slice(0, foregroundLimit), source_count: digest.sourceRefs.length } });
    }
    return { events: events.reverse(), coverage: rows.length === 0 ? 'empty' : events.length === 0 ? 'unavailable' :
      events.length < rows.length ? 'partial' : 'available' };
  }
  return { newResearchWatermark, readResearchForeground };
}
