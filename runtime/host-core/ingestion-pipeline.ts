import { createCredentialVault, type CredentialVault } from '@mangekyo/executor-connectors';
import {
  commandId, factId, type CommandHooks, type Db, type FactId, type FactSnapshot, type Json, type LearnerId, type ReadTransaction,
} from '../../kernel/src/host-api.ts';
import type { LoadedModule } from '../../kernel/src/loader.ts';
import { runEffect } from '../../kernel/src/work/index.ts';
import {
  adaptAnkiSource, adaptLocalSource, adaptPublicLinkSource, adaptVisualSource,
  extractionEffectRequest, extractionKeyForSnapshot, type ExtractionMode, type ExtractionValue,
} from '../../modules/capture/extraction-pipeline.ts';
import { externalSourceId } from '../../modules/capture/external-values.ts';
import { captureSourceCommand, captureSourceType, sourceEnvelope, type Block, type SourceEnvelope } from '../../modules/capture/source.ts';
import { projectMaterialFromSource, type ProjectedMaterial } from '../../modules/capture/views/material-projection.ts';
import { projectVocabDeckFromSource, type ProjectedVocabDeck } from '../../modules/capture/views/vocab-deck-projection.ts';
import { createStudioCommandHooks } from './command-hooks.ts';
import { stableId, studioHost, studioLearner } from './identity.ts';

export type IngestionAdapterRequest =
  | { readonly mode: 'local'; readonly requestId: string; readonly kind: 'text' | 'document'; readonly title: string; readonly text: string; readonly originals?: SourceEnvelope['originals']; readonly purpose?: readonly string[] }
  | { readonly mode: 'vision_llm' | 'mineru' | 'layered'; readonly requestId: string; readonly kind: 'photo' | 'pdf' | 'paper-return'; readonly title: string; readonly originals: SourceEnvelope['originals']; readonly paperReturn?: SourceEnvelope['paperReturn']; readonly purpose?: readonly string[]; readonly extract?: () => Promise<readonly Block[]> }
  | { readonly mode: 'anki'; readonly requestId: string; readonly title: string; readonly lang: string; readonly entries: readonly { readonly key: string; readonly term: string; readonly meaning: string; readonly reading?: string; readonly example?: string }[]; readonly originals?: SourceEnvelope['originals']; readonly purpose?: readonly string[] }
  | { readonly mode: 'public_link'; readonly requestId: string; readonly title: string; readonly url: string; readonly confirmed?: boolean; readonly purpose?: readonly string[]; readonly extract?: () => Promise<readonly Block[]> }
  | { readonly mode: 'external_block'; readonly requestId: string; readonly envelope: SourceEnvelope; readonly purpose?: readonly string[]; readonly extract?: () => Promise<readonly Block[]> };

export interface IngestionResult {
  readonly sourceId: FactId;
  readonly source: SourceEnvelope;
  readonly mode: ExtractionMode;
  readonly material?: ProjectedMaterial;
  readonly vocabDeck?: ProjectedVocabDeck;
}

export interface IngestionPipelineDeps {
  readonly db: Db;
  readonly captureModule: LoadedModule;
  readonly vault?: CredentialVault;
  readonly hooks?: CommandHooks;
  readonly learner?: LearnerId;
}

export function createIngestionPipeline(deps: IngestionPipelineDeps) {
  const learner = deps.learner ?? studioLearner;
  const host = studioHost(deps.db, { learner });
  const hooks = deps.hooks ?? createStudioCommandHooks();
  const vault = deps.vault ?? createCredentialVault();
  const exec = host.boundHandler([deps.captureModule], hooks);

  function buildEnvelope(req: IngestionAdapterRequest, now: string): SourceEnvelope {
    switch (req.mode) {
      case 'local':
        return adaptLocalSource({ kind: req.kind, title: req.title, text: req.text, ...(req.originals ? { originals: req.originals } : {}), recordedAt: now });
      case 'vision_llm':
      case 'mineru':
      case 'layered':
        return adaptVisualSource({ kind: req.kind, title: req.title, originals: req.originals, ...(req.paperReturn ? { paperReturn: req.paperReturn } : {}), recordedAt: now });
      case 'anki':
        return adaptAnkiSource({ title: req.title, lang: req.lang, entries: req.entries, ...(req.originals ? { originals: req.originals } : {}), recordedAt: now });
      case 'public_link':
        return adaptPublicLinkSource({ title: req.title, url: req.url, ...(req.confirmed !== undefined ? { confirmed: req.confirmed } : {}), recordedAt: now });
      case 'external_block':
        return sourceEnvelope(req.envelope);
    }
  }

  async function ingest(req: IngestionAdapterRequest): Promise<IngestionResult> {
    const now = new Date().toISOString();
    const envelope = buildEnvelope(req, now);
    const id = req.mode === 'external_block' && envelope.sourceSelectionId && envelope.externalId && envelope.sourceSelectionEpoch
      ? await externalSourceId(learner, envelope.sourceSelectionId, envelope.externalId, envelope.sourceSelectionEpoch)
      : factId(stableId('capture-source', req.mode, req.requestId));
    const purpose = req.purpose ?? (req.mode === 'external_block' ? ['storage'] : ['storage', 'learning']);
    const cmdType = req.mode === 'public_link' && req.confirmed ? 'capture.confirmSource' : captureSourceCommand;

    await exec({
      purpose: 'storage',
      type: cmdType,
      id: commandId(stableId('ingest', req.mode, req.requestId)),
      input: { id, envelope, purpose } as unknown as Json,
    });

    const fact = await host.snapshot(tx => host.read(tx, 'storage').fact(id, { mode: 'following' }));
    const saved = sourceEnvelope(fact.value);
    let extractionOutcome: { kind: 'value'; value: ExtractionValue } | undefined;

    if ('extract' in req && req.extract) {
      const key = extractionKeyForSnapshot(fact, req.mode);
      const effectReq = extractionEffectRequest(key, saved);
      const authorize = async (tx: ReadTransaction) => {
        const latest = await host.read(tx, 'storage').fact(id, { mode: 'following' });
        if (latest.type !== captureSourceType || latest.accessEpoch !== fact.accessEpoch) {
          throw new Error('原件授权已变更，停止抽取。');
        }
      };
      const receipt = await runEffect(
        deps.db,
        {
          learner,
          ownerKind: 'session',
          ownerId: id,
          stepKey: effectReq.stepKey,
          label: effectReq.label,
          input: effectReq.input,
        },
        async () => ({ blocks: await req.extract!() }) as unknown as Json,
        authorize,
      );
      if (receipt.kind === 'done' && receipt.result && typeof receipt.result === 'object') {
        const blocks = Array.isArray((receipt.result as { blocks?: unknown }).blocks)
          ? (receipt.result as { blocks: Block[] }).blocks
          : [];
        extractionOutcome = { kind: 'value', value: { key, blocks } };
      }
    }

    const material = saved.kind === 'anki'
      ? undefined
      : projectMaterialFromSource(id, saved, extractionOutcome, req.mode);
    const vocabDeck = saved.kind === 'anki'
      ? projectVocabDeckFromSource(id, saved, extractionOutcome)
      : undefined;

    return {
      sourceId: id,
      source: saved,
      mode: req.mode,
      ...(material ? { material } : {}),
      ...(vocabDeck ? { vocabDeck } : {}),
    };
  }

  async function resolveConnectorToken(connectorId: string, envFallbacks: readonly string[]): Promise<string | undefined> {
    return (await vault.resolveSecret(`connector:${connectorId}`, 'apiKey', []))
      ?? (await vault.resolveSecret(`connector:${connectorId}`, 'token', envFallbacks));
  }

  return { ingest, resolveConnectorToken, projectMaterialFromSource, projectVocabDeckFromSource };
}

export type IngestionPipeline = ReturnType<typeof createIngestionPipeline>;
export { projectMaterialFromSource, projectVocabDeckFromSource };
export type { FactSnapshot, ProjectedMaterial, ProjectedVocabDeck };
