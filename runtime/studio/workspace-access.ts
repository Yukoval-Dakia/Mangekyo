import { bindWorkspaceAccessCatalog } from '../../kernel/src/commands/studio-workspace-reads.ts';
import { randomUUID } from 'node:crypto';
import { providerIdentifier, providerViews, type StoredRoute } from '../../executors/teaching/workspace-provider-grants.ts';
export { workspaceGrantRevision, type WorkspaceProviderView } from '../../executors/teaching/workspace-provider-grants.ts';
import type { CommandHooks, Db, FactSnapshot, ReadTransaction } from '../../kernel/src/host-api.ts';
import type { LoadedModule } from '../../kernel/src/loader.ts';
import { carryRubricAssessments } from '../../modules/activity/learning-attempt-read.ts';
import { materialType } from '../../modules/activity/library-values.ts';
import { sourceRefV1 } from '../../modules/activity/source-values.ts';
import { studyRecordType } from '../../modules/activity/values.ts';
import { readFrozenWorkbookRecord } from '../../modules/activity/workbook-bank.ts';
import { workbookPresentationType } from '../../modules/activity/workbook-presentation.ts';
import {
  allowedTypes, categories, encodeCursor, itemOf, purposesOf, workspaceCatalogPage,
  workspaceCatalogQuery, WorkspaceCatalogInputError, workspaceRecordPage,
} from '../../modules/activity/workspace-catalog.ts';
import { activityQuestions } from '../../modules/activity/workspace-projection.ts';
import { displayOf } from '../../modules/activity/workspace-source-projection.ts';
export { displayOf } from '../../modules/activity/workspace-source-projection.ts';
import { setWorkspaceTeachingCommand, validateWorkspaceTeachingRequest, workspaceEntryType, WorkspaceInputError, workspaceTeachingUse } from '../../modules/activity/workspace-values.ts';
import { intakeFactType } from '../../modules/capture/intake-values.ts';
import { createWorkspaceAccessHost } from '../../modules/companion/workspace-access-host.ts';
import { conceptVisualEnhancementFor } from '@mangekyo/module-content/facts/concept-visual';
import { assetType, parseAsset } from '../../modules/content/asset.ts';
import { validateArtifact } from '../../surfaces/shared/presentation/index.ts';
import { goalType } from '../../modules/plan/goal-values.ts';
import { organizerTaskType } from '../../modules/plan/organizer-task-values.ts';
import { createStudioCommandHooks } from './command-hooks.ts';
import { isRequestError, requestError } from './endpoint-kit.ts';
import { modelRecipientId, studioHost, studioLearner, syntheticStudyRecords, ulidExact } from './identity.ts';
import { openKnowledgeEdge, openKnowledgeEdgeEvidence } from './knowledge-graph.ts';
import { confirmNotionRead, type CheckNotionRead } from './notion.ts';
import { materialIntakeLink } from './reading.ts';
import { loadRecordFlowSnapshot, readWorkspaceRecordFlow } from './record-flow.ts';
import { loadSettings, readWorkspaceAccess, saveSettings, writeWorkspaceAccess } from './settings.ts';
import { resolveSource } from './source-read.ts';
import { workspaceQuery } from './workspace-read.ts';
import { lexicalWorkspaceSql, trigramFunction } from './workspace-search.ts';

export { syntheticStudyRecords } from './identity.ts';

export async function loadWorkspaceAccessRoutes(): Promise<Readonly<Record<string, StoredRoute>>> {
  return (await readWorkspaceAccess()).routes;
}

export async function notionTeachingRecipients() {
  const [settings, stored] = await Promise.all([loadSettings(), readWorkspaceAccess()]);
  return providerViews(settings, stored).filter(view => view.authorized).map(p => ({
    id: modelRecipientId({ providerId: p.id, baseUrl: p.baseUrl, protocol: p.protocol, model: p.model }, stored.routes[p.id]!.revision),
    purpose: 'teaching', label: `${p.label} · ${p.model} · ${p.baseUrl}`,
  }));
}

async function resolveLearnerSources(tx: ReadTransaction, target: unknown, check: CheckNotionRead, track?: (fact: FactSnapshot) => void) {
  const sources: FactSnapshot[] = [];
  const res = await resolveSource(tx, target, { recipient: 'learner', track(fact) { sources.push(fact); track?.(fact); } });
  if (!res) return undefined;
  for (const fact of sources) await check(fact);
  return res;
}

export function openWorkspaceAccess(
  db: Db, activity: LoadedModule, content: LoadedModule,
  capture: LoadedModule, plan: LoadedModule, onResearchChanged?: CommandHooks['onFactsChanged'],
) {
  const host = studioHost(db);
  const handle = host.boundHandler([activity, content, capture, plan], createStudioCommandHooks({
    async afterFactsChanged(tx, tick, changes) {
      await carryRubricAssessments(tx, tick, changes);
      await onResearchChanged?.(tx, tick, changes);
    },
  }), undefined, { crossModuleWrites: { [setWorkspaceTeachingCommand]: { set_purpose: [materialType, intakeFactType, goalType, organizerTaskType] } } });

  return createWorkspaceAccessHost<CheckNotionRead, StoredRoute, Awaited<ReturnType<typeof loadSettings>>>({
    ulidExact, providerIdentifier, syntheticStudyRecords,
    categories: categories.map(({ id, label }) => ({ id, label })),
    allowedTypes, materialType, studyRecordType, workbookPresentationType, workspaceEntryType, setWorkspaceTeachingCommand,
    makeError: requestError, isRequestError,
    isCatalogInputError: (e): e is Error => e instanceof WorkspaceCatalogInputError,
    isWorkspaceInputError: e => e instanceof WorkspaceInputError,
    parseCatalogQuery: workspaceCatalogQuery, parseCatalogPage: workspaceCatalogPage, encodeCursor: encodeCursor as never,
    purposesOf, itemOf: itemOf as never, workspaceRecordPage: workspaceRecordPage as never,
    enhanceRecordPage: (page, fact) => {
      const objectRef = { id: fact.ref.id, rev: fact.ref.rev };
      const embedded = fact.type === assetType ? parseAsset(fact.value).blocks.find(block => block.body.kind === 'interaction')?.body : undefined;
      const artifact = embedded?.kind === 'interaction' ? validateArtifact(embedded.view) : undefined;
      if (artifact?.ok && !artifact.view.interaction && artifact.view.sections.every(section => section.nodes.every(node =>
        node.kind === 'text' || node.kind === 'range' || node.kind === 'curve' ||
        (node.kind === 'scene' && node.objects.every(object => object.kind !== 'stepTarget'))
      ))) return { ...page, conceptVisual: { source: 'embedded-artifact', objectRef, artifact: artifact.view } };
      const conceptVisual = conceptVisualEnhancementFor({ ...objectRef, title: String(page.title), text: String(page.text) });
      return conceptVisual ? { ...page, conceptVisual } : page;
    },
    displayOf: displayOf as never, activityQuestions,
    readFrozenWorkbookRecord: async (read, snapshot, track) => { await readFrozenWorkbookRecord(read, snapshot, track); },
    parseSourceRefV1: sourceRefV1 as never,
    workspaceTeachingUse: workspaceTeachingUse as never,
    validateTeachingRequest: validateWorkspaceTeachingRequest as never,
    materialIntakeLink,
    resolveLearnerSource: resolveLearnerSources,
    openKnowledgeEdge: (tx, ref) => openKnowledgeEdge(tx, ref as never, { recipient: 'learner' }),
    openKnowledgeEdgeEvidence: (tx, ref) => openKnowledgeEdgeEvidence(tx, ref as never, { recipient: 'learner' }),
    workspaceQuery: (tx, args) => workspaceQuery(tx, args, { recipient: 'learner' }) as never,
    trigramFunction, listCatalogRows: bindWorkspaceAccessCatalog(lexicalWorkspaceSql),
    loadFlowSnapshot: tx => loadRecordFlowSnapshot(tx, syntheticStudyRecords),
    readRecordFlow: (tx, id) => readWorkspaceRecordFlow(tx, id, syntheticStudyRecords),
    confirmRead: fn => confirmNotionRead(db, studioLearner, fn),
    snapshot: host.snapshot,
    lockedTx: run => host.lockedTx(() => run()),
    handleCommand: handle,
    loadSettings, saveSettings, readStoredAccess: readWorkspaceAccess, writeStoredAccess: writeWorkspaceAccess,
    providerViews, newRouteUuid: randomUUID,
  });
}
