import { commandId, factId, type CommandHooks, type Db, type FactId, type Json, type LearnerId } from '../../kernel/src/host-api.ts';
import type { LoadedModule } from '../../kernel/src/loader.ts';
import { externalSourceId } from '../../modules/capture/external-values.ts';
import { captureSourceCommand, sourceEnvelope, type SourceEnvelope } from '../../modules/capture/source.ts';
import { projectMaterialFromSource, type ProjectedMaterial } from '../../modules/capture/views/material-projection.ts';
import { createStudioCommandHooks } from './command-hooks.ts';
import { stableId, studioHost, studioLearner } from './identity.ts';

export type ExternalBlockIngestRequest = { readonly mode: 'external_block'; readonly requestId: string; readonly envelope: SourceEnvelope; readonly purpose?: readonly string[] };
export interface IngestionResult { readonly sourceId: FactId; readonly source: SourceEnvelope; readonly mode: 'external_block'; readonly material: ProjectedMaterial }

export function createIngestionPipeline(deps: { db: Db; captureModule: LoadedModule; hooks?: CommandHooks; learner?: LearnerId }) {
  const learner = deps.learner ?? studioLearner;
  const host = studioHost(deps.db, { learner });
  const exec = host.boundHandler([deps.captureModule], deps.hooks ?? createStudioCommandHooks());
  return {
    async ingest(req: ExternalBlockIngestRequest): Promise<IngestionResult> {
      const envelope = sourceEnvelope(req.envelope);
      const id = envelope.sourceSelectionId && envelope.externalId && envelope.sourceSelectionEpoch
        ? await externalSourceId(learner, envelope.sourceSelectionId, envelope.externalId, envelope.sourceSelectionEpoch)
        : factId(stableId('capture-source', req.mode, req.requestId));
      await exec({ purpose: 'storage', type: captureSourceCommand, id: commandId(stableId('ingest', req.mode, req.requestId)), input: { id, envelope, purpose: req.purpose ?? ['storage'] } as unknown as Json });
      const saved = sourceEnvelope((await host.snapshot(tx => host.read(tx, 'storage').fact(id, { mode: 'following' }))).value);
      return { sourceId: id, source: saved, mode: req.mode, material: projectMaterialFromSource(id, saved, undefined, req.mode) };
    },
  };
}
