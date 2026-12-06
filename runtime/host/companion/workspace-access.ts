import { randomUUID } from 'node:crypto';
import { providerIdentifier, providerViews, type StoredRoute } from '../../../executors/teaching/workspace-provider-grants.ts';
import {
  commandId,
  createCommandReadContext,
  factId,
  isFactNotFound,
  isFactReadDenied,
  isFactUnavailable,
  mapKernelError,
  readFactCommandBirth,
  stableId,
  type CommandHooks,
  type Db,
  type ExternalSourceCheck,
  type FactId,
  type FactSnapshot,
  type Json,
  type ReadTransaction,
} from '../../../kernel/src/host-api.ts';
import type { LoadedModule } from '../../../kernel/src/loader.ts';
import { carryRubricAssessments } from '../../../modules/activity/learning-attempt-read.ts';
import { materialType } from '../../../modules/activity/library-values.ts';
import { sourceRefV1 } from '../../../modules/activity/source-values.ts';
import { studyRecordType } from '../../../modules/activity/values.ts';
import { readFrozenWorkbookRecord } from '../../../modules/activity/workbook-bank.ts';
import { workbookPresentationType } from '../../../modules/activity/workbook-presentation.ts';
import { WorkbookSourceMismatch } from '../../../modules/activity/views/workbook-values.ts';
import {
  allowedTypes,
  categories,
  encodeCursor,
  itemOf,
  purposesOf,
  workspaceCatalogPage,
  workspaceCatalogQuery,
  WorkspaceCatalogInputError,
  workspaceRecordPage,
} from '../../../modules/activity/workspace-catalog.ts';
import { activityQuestions } from '../../../modules/activity/workspace-projection.ts';
import { displayOf } from '../../../modules/activity/workspace-source-projection.ts';
import {
  setWorkspaceTeachingCommand,
  validateWorkspaceTeachingRequest,
  workspaceEntryType,
  WorkspaceInputError,
  workspaceTeachingUse,
} from '../../../modules/activity/workspace-values.ts';
import { intakeFactType } from '../../../modules/capture/views/intake-document.ts';
import { assetType, parseAsset } from '../../../modules/content/views/asset-contract.ts';
import { knowledgeEdgeEvidenceType, knowledgeEdgeType } from '../../../modules/content/views/knowledge-edge.ts';
import { textbookPageType } from '../../../modules/content/views/textbook-page.ts';
import {
  buildUpdatedRouteEntry,
  buildWorkspaceTeachingCommand,
  isPlainObject,
  lookupTeachingFailure,
  parseAdvancedWorkspaceListParams,
  projectWorkspacePreview,
  ulidFactPattern,
  validateRouteGrantInput,
  type TeachingFailureReason,
} from '../../../modules/content/workspace-slice.ts';
import { summarizeRecordFlowForList } from '../../../modules/learner/views/record-flow.ts';
import { conceptVisualEnhancementFor } from '../../../modules/plan/concept-visual.ts';
import { goalType } from '../../../modules/plan/goal-values.ts';
import { organizerTaskType } from '../../../modules/plan/organizer-task-values.ts';
import { compileArtifact } from '../../../surfaces/shared/presentation/index.ts';
import { createStudioCommandHooks } from '../core/command-hooks.ts';
import { isRequestError, requestError } from '../core/endpoint-kit.ts';
import { confirmExternalSourceRead } from '../core/external-source-host.ts';
import { modelRecipientId, studioHost, studioLearner, syntheticStudyRecords, ulidExact } from '../core/identity.ts';
import { materialIntakeLink } from '../core/reading.ts';
import { loadRecordFlowSnapshot, readWorkspaceRecordFlow } from '../core/record-flow.ts';
import { loadSettings, readWorkspaceAccess, saveSettings, writeWorkspaceAccess } from '../core/settings.ts';
import { bindWorkspaceAccessCatalog, readWorkspaceAccessRow, type WorkspaceAccessRow } from '../core/studio-reads.ts';
import { openKnowledgeEdge, openKnowledgeEdgeEvidence } from '../knowledge/source-read.ts';
import { resolveSource } from '../knowledge/source-read.ts';
import { workspaceQuery } from '../research/workspace-read.ts';
import { lexicalWorkspaceSql, trigramFunction } from '../research/workspace-read.ts';

export { workspaceGrantRevision, type WorkspaceProviderView } from '../../../executors/teaching/workspace-provider-grants.ts';
export { displayOf } from '../../../modules/activity/workspace-source-projection.ts';
export { syntheticStudyRecords } from '../core/identity.ts';

const listCatalogRows = bindWorkspaceAccessCatalog(lexicalWorkspaceSql);

export const loadWorkspaceAccessRoutes = async (): Promise<Readonly<Record<string, StoredRoute>>> => (await readWorkspaceAccess()).routes;

async function loadProviderViews() {
  const [settings, stored] = await Promise.all([loadSettings(), readWorkspaceAccess()]);
  return { settings, stored, providers: providerViews(settings, stored) };
}

export async function externalTeachingRecipients() {
  const { stored, providers } = await loadProviderViews();
  return providers
    .filter(v => v.authorized)
    .map(p => ({
      id: modelRecipientId({ providerId: p.id, baseUrl: p.baseUrl, protocol: p.protocol, model: p.model }, stored.routes[p.id]!.revision),
      purpose: 'teaching',
      label: `${p.label} · ${p.model} · ${p.baseUrl}`,
    }));
}

async function resolveLearnerSources(
  tx: ReadTransaction,
  target: unknown,
  check: ExternalSourceCheck,
  track?: (fact: FactSnapshot) => void,
) {
  const sources: FactSnapshot[] = [];
  const res = await resolveSource(tx, target, {
    recipient: 'learner',
    track(fact) {
      sources.push(fact);
      track?.(fact);
    },
  });
  if (!res) return undefined;
  for (const fact of sources) await check(fact);
  return res;
}

function enhanceRecordPage(page: ReturnType<typeof workspaceRecordPage>, fact: FactSnapshot) {
  const objectRef = { id: fact.ref.id, rev: fact.ref.rev };
  const embedded = fact.type === assetType ? parseAsset(fact.value).blocks.find(b => b.body.kind === 'interaction')?.body : undefined;
  const artifact = embedded?.kind === 'interaction' ? compileArtifact(embedded.view) : undefined;
  const staticV1 =
    artifact?.ok &&
    !artifact.view.interaction &&
    artifact.view.sections.every(s =>
      s.nodes.every(
        n =>
          n.kind === 'text' ||
          n.kind === 'range' ||
          n.kind === 'curve' ||
          (n.kind === 'scene' && n.objects.every(o => o.kind !== 'stepTarget')),
      ),
    );
  if (artifact?.ok && (artifact.view.version === 2 || staticV1))
    return { ...page, conceptVisual: { source: 'embedded-artifact', objectRef, artifact: artifact.view } };
  const conceptVisual = conceptVisualEnhancementFor({ ...objectRef, title: String(page.title), text: String(page.text) });
  return conceptVisual ? { ...page, conceptVisual } : page;
}

export function openWorkspaceAccess(
  db: Db,
  activity: LoadedModule,
  content: LoadedModule,
  capture: LoadedModule,
  plan: LoadedModule,
  onResearchChanged?: CommandHooks['onFactsChanged'],
) {
  const host = studioHost(db);
  const handle = host.boundHandler(
    [activity, content, capture, plan],
    createStudioCommandHooks({
      async afterFactsChanged(tx, tick, changes) {
        await carryRubricAssessments(tx, tick, changes);
        await onResearchChanged?.(tx, tick, changes);
      },
    }),
    undefined,
    { crossModuleWrites: { [setWorkspaceTeachingCommand]: { set_purpose: [materialType, intakeFactType, goalType, organizerTaskType] } } },
  );

  const categoryViews = categories.map(({ id, label }) => ({ id, label }));
  const requireFactId = (raw: string): FactId => {
    if (!ulidExact.test(raw)) throw requestError(400, '学习记录标识无效。');
    return factId(raw);
  };
  const teachingFailure = (reason: TeachingFailureReason) => requestError(...lookupTeachingFailure(reason));
  const catalogInput = <T>(parse: (params: URLSearchParams) => T, params: URLSearchParams): T => {
    try {
      return parse(params);
    } catch (error) {
      if (error instanceof WorkspaceCatalogInputError) throw requestError(400, error.message);
      throw error;
    }
  };
  const currentRow = async (tx: ReadTransaction, id: FactId): Promise<WorkspaceAccessRow | null> =>
    (await readWorkspaceAccessRow(tx, id)).rows[0] ?? null;

  async function readDisplay(tx: ReadTransaction, row: WorkspaceAccessRow, check: ExternalSourceCheck) {
    const purposes = purposesOf(row.purpose);
    if (!purposes[0]) return null;
    try {
      const read = createCommandReadContext(tx, purposes[0]);
      const snapshot = await read.fact(factId(row.id), { mode: 'following' });
      const inputs: FactSnapshot[] = [];
      await readFrozenWorkbookRecord(read, snapshot, fact => inputs.push(fact));
      for (const input of inputs) await resolveLearnerSources(tx, input.ref.id, check);
      if ((row.type === workspaceEntryType || row.type === textbookPageType) && !(await resolveLearnerSources(tx, snapshot.ref.id, check)))
        return null;
      return { display: displayOf(row.type, snapshot.value), purposes, fact: snapshot };
    } catch (error) {
      if (isFactUnavailable(error) || error instanceof WorkbookSourceMismatch) return null;
      throw error;
    }
  }

  const isVisibleRow = (row: WorkspaceAccessRow | null): row is WorkspaceAccessRow =>
    Boolean(row && allowedTypes.has(row.type) && !(row.type === studyRecordType && syntheticStudyRecords.has(row.id)));
  const translate = (error: unknown): Error =>
    isRequestError(error)
      ? error
      : isFactNotFound(error)
        ? requestError(404, '找不到这条学习记录。')
        : isFactReadDenied(error)
          ? requestError(403, '这条学习记录当前不可读取。')
          : mapKernelError<Error>(error, {
              unknown_command: () => requestError(503, '当前服务还不支持开放学习记录。'),
              duplicate_command: () => requestError(409, '同一个请求已经用于不同内容。'),
              revision_conflict: () => requestError(409, '这条记录已在别处更新。请刷新后再试。'),
              not_found: () => requestError(404, '找不到这条学习记录。'),
              retracted: () => requestError(409, '这条记录已经撤回。'),
              otherwise: () => requestError(400, '学习记录设置未能完成。'),
            });

  const providerList = async () => {
    const { settings, providers } = await loadProviderViews();
    return { activeProviderId: settings.activeProviderId, providers };
  };

  return {
    categories: categoryViews,
    providers: providerList,
    async undoObservation(id: string, input: Record<string, unknown>) {
      const token = input.undo_token;
      if (typeof token !== 'string' || !ulidFactPattern.test(token)) throw requestError(400, '撤回凭据无效。');
      const born =
        ulidExact.test(id) &&
        (await host.snapshot(tx =>
          readFactCommandBirth(tx, factId(id), {
            rev: 1,
            commandId: commandId(token),
            commandTypes: ['activity.saveWorkspaceEntry'],
            author: 'companion',
          }),
        ));
      if (!born || (born.data as { kind?: unknown })?.kind !== 'observation') throw requestError(404, '找不到可撤回的观察。');
      try {
        const ref = (
          await handle({
            purpose: 'storage',
            id: commandId(stableId('withdraw-workspace-observation', token)),
            type: 'activity.withdrawWorkspaceObservation',
            input: { id },
          })
        ).wrote[0];
        if (!ref) throw requestError(500, '撤回命令没有返回修订。');
        return { status: 'withdrawn', ref: { id: ref.id, rev: ref.rev } };
      } catch (error) {
        if (error instanceof WorkspaceInputError || isFactReadDenied(error)) throw requestError(409, '观察版本已变化。');
        throw error;
      }
    },
    async list(params: URLSearchParams) {
      const advancedArgs = parseAdvancedWorkspaceListParams(params);
      if (advancedArgs) {
        const result = await host.snapshot(tx => workspaceQuery(tx, advancedArgs, { recipient: 'learner' }));
        if (!result) throw requestError(404, '找不到可读取的记录。');
        if ('error' in result && typeof result.error === 'string') throw requestError(400, result.error);
        return { ...result, items: (result as { results: readonly unknown[] }).results };
      }
      const { limit, cursor, kind, query, types } = catalogInput(workspaceCatalogQuery, params);
      const [result, providers] = await Promise.all([
        confirmExternalSourceRead(db, studioLearner, async (tx, check) => {
          const trigram = query ? await trigramFunction(tx) : undefined;
          const rows = await listCatalogRows(
            tx,
            {
              types,
              kind,
              query,
              cursor,
              limit,
              assetType,
              studyRecordType,
              workspaceEntryType,
              syntheticRecords: [...syntheticStudyRecords],
            },
            trigram,
          );
          const visible: { row: WorkspaceAccessRow; read: NonNullable<Awaited<ReturnType<typeof readDisplay>>> }[] = [];
          for (const row of rows.slice(0, limit)) {
            const read = await readDisplay(tx, row, check);
            if (read) visible.push({ row, read });
          }
          const flowSummaries = visible.length
            ? summarizeRecordFlowForList(
                visible.map(v => v.row.id),
                await loadRecordFlowSnapshot(tx, syntheticStudyRecords),
              )
            : {};
          return {
            rows: visible,
            flowSummaries,
            last: rows.slice(0, limit).at(-1),
            hasMore: rows.length > limit,
            trigramUnavailable: Boolean(query && !trigram),
          };
        }),
        providerList(),
      ]);
      return {
        items: result.rows.map(({ row, read }) => ({ ...itemOf(row, read), ...result.flowSummaries[row.id] })),
        unappliedFilters: [],
        ...(result.trigramUnavailable ? { retrievalWarnings: ['pg_trgm_unavailable'] } : {}),
        nextCursor: result.hasMore && result.last ? encodeCursor(result.last) : null,
        categories: categoryViews,
        ...providers,
      };
    },
    async flow(id: string) {
      const flow = await host.snapshot(tx => readWorkspaceRecordFlow(tx, requireFactId(id), syntheticStudyRecords));
      if (!flow) throw requestError(404, '找不到这条学习记录。');
      return flow;
    },
    async record(id: string, params: URLSearchParams) {
      const itemId = requireFactId(id);
      const rawRef = params.get('ref');
      if (rawRef !== null) {
        let ref: ReturnType<typeof sourceRefV1>;
        try {
          ref = sourceRefV1(JSON.parse(rawRef));
        } catch {
          throw requestError(400, '工作区版本引用无效。');
        }
        if (ref?.fact.id !== itemId) throw requestError(400, '工作区版本引用无效。');
        const record = await confirmExternalSourceRead(db, studioLearner, async (tx, check) => {
          if (ref.fact.type === knowledgeEdgeType) return (await openKnowledgeEdge(tx, ref, { recipient: 'learner' }))?.value;
          if (ref.fact.type === knowledgeEdgeEvidenceType) return openKnowledgeEdgeEvidence(tx, ref, { recipient: 'learner' });
          let root: FactSnapshot | undefined;
          const source = await resolveLearnerSources(tx, ref, check, fact => {
            if (fact.ref.id === ref.fact.id && fact.ref.rev === ref.fact.rev) root = fact;
          });
          if (!source || params.get('view') !== 'preview') return source;
          const prompt =
            root && ref.anchor.kind === 'whole'
              ? activityQuestions(root)
                  ?.map(({ prompt: p }) => p)
                  .join('\n\n')
              : undefined;
          return projectWorkspacePreview(source, ref.anchor.kind, prompt);
        }).catch(error => (isFactReadDenied(error) ? undefined : Promise.reject(error)));
        if (!record) throw requestError(404, '找不到可读取的版本。');
        return record;
      }
      const { offset, limit } = catalogInput(workspaceCatalogPage, params);
      return confirmExternalSourceRead(db, studioLearner, async (tx, check) => {
        const row = await currentRow(tx, itemId);
        if (!isVisibleRow(row)) throw requestError(404, '找不到这条学习记录。');
        const read = await readDisplay(tx, row, check);
        if (!read) throw requestError(403, '这条学习记录当前不可读取。');
        const page = workspaceRecordPage(row, read, offset, limit);
        const visual =
          offset === 0 && page.kind === 'concept' && (await resolveLearnerSources(tx, read.fact.ref.id, check))
            ? enhanceRecordPage(page, read.fact)
            : page;
        const related: { id: string; title: string }[] = [];
        for (const linkedId of read.display.links ?? []) {
          const linked = await currentRow(tx, factId(linkedId));
          const target = isVisibleRow(linked) ? await readDisplay(tx, linked, check) : null;
          if (target) related.push({ id: linkedId, title: target.display.title });
        }
        return { ...visual, related };
      });
    },
    async setTeaching(
      id: string,
      input: unknown,
    ): Promise<{ id: string; rev: number; teaching: boolean; research?: boolean; changed: boolean }> {
      const itemId = requireFactId(id);
      const requested = workspaceTeachingUse(input);
      if (!requested.ok) throw teachingFailure(requested.reason);
      const { use, expectedRev, enabled } = requested;
      const { row, link } = await host.snapshot(async tx => {
        const current = await currentRow(tx, itemId);
        return {
          row: current,
          link: use === 'teaching' && current?.type === materialType ? await materialIntakeLink(tx, itemId) : undefined,
        };
      });
      if (!row) throw requestError(404, '找不到这条学习记录。');
      const checked = validateWorkspaceTeachingRequest({
        row,
        allowedType: (allowedTypes.has(row.type) && row.type !== assetType) || row.type === workbookPresentationType,
        synthetic: row.type === studyRecordType && syntheticStudyRecords.has(row.id),
        purposes: purposesOf(row.purpose),
        use,
        expectedRev,
        enabled,
        ...(link ? { link } : {}),
      });
      if (!checked.ok) throw teachingFailure(checked.reason);
      if (!checked.changed) return { ...checked, changed: false };
      const { purpose, flags, row: current } = checked;
      const spec = buildWorkspaceTeachingCommand(current.type, use, itemId, expectedRev, enabled, setWorkspaceTeachingCommand, link?.id);
      try {
        const receipt = await handle({
          purpose,
          type: spec.type,
          id: commandId(stableId('workspace-' + use, itemId, String(expectedRev), String(enabled))),
          input: spec.input as Json,
        });
        const ref = receipt.wrote.find(w => w.id === current.id);
        if (!ref && !(link && receipt.wrote.some(w => w.id === link.id))) throw requestError(500, '这次设置没有返回记录。');
        return { id: current.id, rev: ref?.rev ?? current.current_rev, ...flags, changed: true };
      } catch (error) {
        throw translate(error);
      }
    },
    setProvider(id: string, input: unknown) {
      if (!providerIdentifier.test(id)) throw requestError(400, '模型配置无效。');
      return host.lockedTx(async () => {
        const parsed = validateRouteGrantInput({ ...(isPlainObject(input) ? input : {}), id }, providerIdentifier);
        if (!parsed.ok) throw requestError(400, parsed.message);
        let settings = await loadSettings();
        let provider = settings.providers.find(e => e.id === parsed.id);
        if (!provider) throw requestError(404, '找不到这个模型配置。');
        if (parsed.enabled && (parsed.baseUrl !== provider.baseUrl || parsed.protocol !== provider.protocol))
          throw requestError(409, '模型端点或协议已变化，请重新确认授权。');
        if (parsed.enabled && !provider.credentialRevision) {
          await saveSettings({});
          settings = await loadSettings();
          provider = settings.providers.find(e => e.id === parsed.id)!;
        }
        const stored = await readWorkspaceAccess();
        stored.routes[provider.id] = buildUpdatedRouteEntry(
          stored.routes[provider.id],
          provider,
          parsed.enabled,
          randomUUID(),
        ) as StoredRoute;
        await writeWorkspaceAccess(stored);
        return { providers: providerViews(settings, stored) };
      });
    },
  };
}
