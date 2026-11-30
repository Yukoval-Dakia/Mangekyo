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
  type CommandId,
  type CommandReceipt,
  type Db,
  type FactId,
  type FactSnapshot,
  type Json,
  type LearnerId,
  type ReadContext,
  type ReadTransaction,
} from '@mangekyo/kernel';
import { WorkbookSourceMismatch } from '@mangekyo/module-activity/facts/workbook-values';
import { knowledgeEdgeEvidenceType, knowledgeEdgeType } from '@mangekyo/module-content/facts/knowledge-edge';
import { textbookPageType } from '@mangekyo/module-content/facts/textbook-page';
import {
  assetType,
  buildUpdatedRouteEntry,
  buildWorkspaceTeachingCommand,
  isPlainObject,
  lookupTeachingFailure,
  parseAdvancedWorkspaceListParams,
  projectWorkspacePreview,
  ulidFactPattern,
  validateRouteGrantInput,
  type TeachingFailureReason,
} from '@mangekyo/module-content/facts/workspace-slice';
import { summarizeRecordFlowForList, type FlowGraphSnapshot } from '@mangekyo/module-learner/facts/record-flow';

export type AccessRowItem = {
  id: string;
  type: string;
  current_rev: number;
  purpose: readonly string[];
  created_tick: string;
  author: string;
};

export type AccessDisplayItem = {
  display: { title: string; links?: readonly string[] } & Record<string, unknown>;
  purposes: readonly string[];
  fact: FactSnapshot;
};

export type WorkspaceAccessHostPorts<CheckT, StoredRouteT, SettingsT extends { activeProviderId: string; providers: readonly { id: string; baseUrl: string; protocol: string; credentialRevision?: string }[] }> = {
  readonly db: Db;
  readonly learner: LearnerId;
  readonly ulidExact: RegExp;
  readonly providerIdentifier: RegExp;
  readonly syntheticStudyRecords: ReadonlySet<string>;
  readonly categories: readonly { id: string; label: string }[];
  readonly allowedTypes: ReadonlySet<string>;
  readonly materialType: string;
  readonly studyRecordType: string;
  readonly workbookPresentationType: string;
  readonly workspaceEntryType: string;
  readonly setWorkspaceTeachingCommand: string;
  readonly makeError: (status: number, message: string) => Error;
  readonly isRequestError: (error: unknown) => boolean;
  readonly isCatalogInputError: (error: unknown) => error is Error;
  readonly isWorkspaceInputError: (error: unknown) => boolean;
  readonly parseCatalogQuery: (params: URLSearchParams) => { limit: number; cursor?: { tick: string; id: string } | null | undefined; kind?: string | null; query?: string | null | undefined; types: readonly string[] };
  readonly parseCatalogPage: (params: URLSearchParams) => { offset: number; limit: number };
  readonly encodeCursor: (last: AccessRowItem) => string;
  readonly purposesOf: (raw: readonly string[]) => readonly string[];
  readonly itemOf: (row: AccessRowItem, read: AccessDisplayItem) => Record<string, unknown>;
  readonly workspaceRecordPage: (row: AccessRowItem, read: AccessDisplayItem, offset: number, limit: number) => Record<string, unknown>;
  readonly displayOf: (type: string, value: unknown) => AccessDisplayItem['display'];
  readonly activityQuestions: (fact: FactSnapshot) => readonly { prompt: string }[] | undefined;
  readonly readFrozenWorkbookRecord: (read: ReadContext, snapshot: FactSnapshot, track: (fact: FactSnapshot) => void) => Promise<void>;
  readonly parseSourceRefV1: (input: unknown) => { fact: { id: FactId; rev: number; type: string }; anchor: { kind: string } } | undefined;
  readonly workspaceTeachingUse: (input: unknown) => { ok: false; reason: TeachingFailureReason } | { ok: true; use: 'teaching' | 'research'; expectedRev: number; enabled: boolean };
  readonly validateTeachingRequest: (input: {
    row: AccessRowItem;
    allowedType: boolean;
    synthetic: boolean;
    purposes: readonly string[];
    use: 'teaching' | 'research';
    expectedRev: number;
    enabled: boolean;
    link?: { id: FactId; purpose: string[]; matches: boolean };
  }) => { ok: false; reason: TeachingFailureReason } | { ok: true; changed: false; id: string; rev: number; teaching: boolean; research?: boolean } | { ok: true; changed: true; purpose: string; flags: { teaching: boolean; research?: boolean }; row: AccessRowItem };
  readonly materialIntakeLink: (tx: ReadTransaction, id: FactId) => Promise<{ id: FactId; purpose: string[]; matches: boolean } | undefined>;
  readonly resolveLearnerSource: (tx: ReadTransaction, target: unknown, check: CheckT, track?: (fact: FactSnapshot) => void) => Promise<unknown>;
  readonly openKnowledgeEdge: (tx: ReadTransaction, ref: unknown) => Promise<{ value: unknown } | undefined>;
  readonly openKnowledgeEdgeEvidence: (tx: ReadTransaction, ref: unknown) => Promise<unknown>;
  readonly workspaceQuery: (tx: ReadTransaction, args: Record<string, unknown>) => Promise<{ results: readonly unknown[] } & Record<string, unknown> | { error: string } | undefined>;
  readonly trigramFunction: (tx: ReadTransaction) => Promise<string | undefined>;
  readonly lexicalWorkspaceSql: (paramIdx: number, trigram?: string) => { fts: string; score: string };
  readonly loadFlowSnapshot: (tx: ReadTransaction) => Promise<FlowGraphSnapshot>;
  readonly readRecordFlow: (tx: ReadTransaction, id: FactId) => Promise<unknown>;
  readonly confirmRead: <T>(fn: (tx: ReadTransaction, check: CheckT) => Promise<T>) => Promise<T>;
  readonly snapshot: <T>(run: (tx: ReadTransaction) => Promise<T>) => Promise<T>;
  readonly lockedTx: <T>(run: () => Promise<T>) => Promise<T>;
  readonly handleCommand: (req: { purpose: string; type: string; id: CommandId; input: Json }) => Promise<CommandReceipt>;
  readonly loadSettings: () => Promise<SettingsT>;
  readonly saveSettings: (patch: Record<string, unknown>) => Promise<unknown>;
  readonly readStoredAccess: () => Promise<{ version: 1; routes: Record<string, StoredRouteT> }>;
  readonly writeStoredAccess: (stored: { version: 1; routes: Record<string, StoredRouteT> }) => Promise<void>;
  readonly providerViews: (settings: SettingsT, stored: { version: 1; routes: Record<string, StoredRouteT> }) => readonly unknown[];
  readonly newRouteUuid: () => string;
};

export function createWorkspaceAccessHost<
  CheckT,
  StoredRouteT,
  SettingsT extends { activeProviderId: string; providers: readonly { id: string; baseUrl: string; protocol: string; credentialRevision?: string }[] },
>(ports: WorkspaceAccessHostPorts<CheckT, StoredRouteT, SettingsT>) {
  const teachingFailure = (reason: TeachingFailureReason) => {
    const [status, message] = lookupTeachingFailure(reason);
    return ports.makeError(status, message);
  };
  const requireFactId = (value: string): FactId => {
    if (!ulidFactPattern.test(value)) throw ports.makeError(404, '找不到这条学习记录。');
    return factId(value);
  };
  const catalogInput = <T>(parse: (params: URLSearchParams) => T, params: URLSearchParams): T => {
    try {
      return parse(params);
    } catch (error) {
      if (ports.isCatalogInputError(error)) throw ports.makeError(400, error.message);
      throw error;
    }
  };

  async function readDisplay(tx: ReadTransaction, row: AccessRowItem, check: CheckT): Promise<AccessDisplayItem | null> {
    const purposes = ports.purposesOf(row.purpose);
    const purpose = purposes[0];
    if (!purpose) return null;
    try {
      const read = createCommandReadContext(tx, purpose);
      const snapshot = await read.fact(factId(row.id), { mode: 'following' });
      const inputs: FactSnapshot[] = [];
      await ports.readFrozenWorkbookRecord(read, snapshot, fact => inputs.push(fact));
      for (const input of inputs) await ports.resolveLearnerSource(tx, input.ref.id, check);
      if ((row.type === ports.workspaceEntryType || row.type === textbookPageType) && !(await ports.resolveLearnerSource(tx, snapshot.ref.id, check))) {
        return null;
      }
      return { display: ports.displayOf(row.type, snapshot.value), purposes, fact: snapshot };
    } catch (error) {
      if (isFactUnavailable(error) || error instanceof WorkbookSourceMismatch) return null;
      throw error;
    }
  }

  async function currentRow(tx: ReadTransaction, id: FactId): Promise<AccessRowItem | null> {
    const { rows: [row] } = await tx.query<AccessRowItem>(
      `SELECT f.id, f.type, f.current_rev, f.purpose, f.created_tick, born.author FROM facts f
       JOIN fact_revs r ON r.learner_id=f.learner_id AND r.fact_id=f.id AND r.rev=f.current_rev
       JOIN fact_revs born ON born.learner_id=f.learner_id AND born.fact_id=f.id AND born.rev=1
       WHERE f.learner_id=$1 AND f.id=$2 AND f.retracted_rev IS NULL`,
      [tx.learner, id],
    );
    return row ?? null;
  }

  function translate(error: unknown): Error {
    if (ports.isRequestError(error)) return error as Error;
    if (isFactNotFound(error)) return ports.makeError(404, '找不到这条学习记录。');
    if (isFactReadDenied(error)) return ports.makeError(403, '这条学习记录当前不可读取。');
    return mapKernelError<Error>(error, {
      unknown_command: () => ports.makeError(503, '当前服务还不支持开放学习记录。'),
      duplicate_command: () => ports.makeError(409, '同一个请求已经用于不同内容。'),
      revision_conflict: () => ports.makeError(409, '这条记录已在别处更新。请刷新后再试。'),
      not_found: () => ports.makeError(404, '找不到这条学习记录。'),
      retracted: () => ports.makeError(409, '这条记录已经撤回。'),
      otherwise: () => ports.makeError(400, '学习记录设置未能完成。'),
    });
  }

  const providerList = async () => {
    const [settings, stored] = await Promise.all([ports.loadSettings(), ports.readStoredAccess()]);
    return { activeProviderId: settings.activeProviderId, providers: ports.providerViews(settings, stored) };
  };

  return {
    categories: ports.categories,
    providers: providerList,
    undoObservation: async (id: string, input: Record<string, unknown>) => {
      const token = input.undo_token;
      if (typeof token !== 'string' || !ulidFactPattern.test(token)) throw ports.makeError(400, '撤回凭据无效。');
      const born =
        ports.ulidExact.test(id) &&
        (await readFactCommandBirth(ports.db, ports.learner, factId(id), {
          rev: 1,
          commandId: commandId(token),
          commandTypes: ['activity.saveWorkspaceEntry'],
          author: 'companion',
        }));
      if (!born || (born.data as { kind?: unknown })?.kind !== 'observation') {
        throw ports.makeError(404, '找不到可撤回的观察。');
      }
      try {
        const ref = (
          await ports.handleCommand({
            purpose: 'storage',
            id: commandId(stableId('withdraw-workspace-observation', token)),
            type: 'activity.withdrawWorkspaceObservation',
            input: { id },
          })
        ).wrote[0];
        if (!ref) throw ports.makeError(500, '撤回命令没有返回修订。');
        return { status: 'withdrawn', ref: { id: ref.id, rev: ref.rev } };
      } catch (error) {
        if (ports.isWorkspaceInputError(error) || isFactReadDenied(error)) {
          throw ports.makeError(409, '观察版本已变化。');
        }
        throw error;
      }
    },
    list: async (params: URLSearchParams) => {
      const advancedArgs = parseAdvancedWorkspaceListParams(params);
      if (advancedArgs) {
        const result = await ports.snapshot(tx => ports.workspaceQuery(tx, advancedArgs));
        if (!result) throw ports.makeError(404, '找不到可读取的记录。');
        if ('error' in result && typeof result.error === 'string') throw ports.makeError(400, result.error);
        return { ...result, items: (result as { results: readonly unknown[] }).results };
      }
      const { limit, cursor, kind, query, types } = catalogInput(ports.parseCatalogQuery, params);
      const [result, providers] = await Promise.all([
        ports.confirmRead(async (tx, check) => {
          const where = ['f.learner_id=$1', 'f.retracted_rev IS NULL', 'f.type = ANY($2::text[])', 'NOT (f.type=$3 AND f.id = ANY($4::text[]))'];
          const values: (string | number | readonly string[])[] = [tx.learner, types, ports.studyRecordType, [...ports.syntheticStudyRecords]];
          if (kind) {
            values.push([ports.workspaceEntryType, assetType], kind);
            where.push(`f.type = ANY($5::text[]) AND r.data->>'kind'=$6`);
          }
          const trigram = query ? await ports.trigramFunction(tx) : undefined;
          if (query) {
            values.push(query);
            const { fts, score } = ports.lexicalWorkspaceSql(values.length, trigram);
            where.push(`(${fts} OR ${score}>=0.45)`);
          }
          if (cursor) {
            values.push(cursor.tick, cursor.id);
            where.push(`(f.created_tick, f.id) < ($${values.length - 1}::bigint, $${values.length}::text)`);
          }
          values.push(limit + 1);
          const { rows } = await tx.query<AccessRowItem>(
            `SELECT f.id, f.type, f.current_rev, f.purpose, f.created_tick, born.author FROM facts f
             JOIN fact_revs r ON r.learner_id=f.learner_id AND r.fact_id=f.id AND r.rev=f.current_rev
             JOIN fact_revs born ON born.learner_id=f.learner_id AND born.fact_id=f.id AND born.rev=1
             WHERE ${where.join(' AND ')} ORDER BY f.created_tick DESC, f.id DESC LIMIT $${values.length}`,
            values,
          );
          const visible: { row: AccessRowItem; read: AccessDisplayItem }[] = [];
          for (const row of rows.slice(0, limit)) {
            const read = await readDisplay(tx, row, check);
            if (read) visible.push({ row, read });
          }
          const flowSummaries = visible.length
            ? summarizeRecordFlowForList(visible.map(v => v.row.id), await ports.loadFlowSnapshot(tx))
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
        items: result.rows.map(({ row, read }) => ({ ...ports.itemOf(row, read), ...result.flowSummaries[row.id] })),
        unappliedFilters: [],
        ...(result.trigramUnavailable ? { retrievalWarnings: ['pg_trgm_unavailable'] } : {}),
        nextCursor: result.hasMore && result.last ? ports.encodeCursor(result.last) : null,
        categories: ports.categories,
        ...providers,
      };
    },
    flow: async (id: string) => {
      const flow = await ports.snapshot(tx => ports.readRecordFlow(tx, requireFactId(id)));
      if (!flow) throw ports.makeError(404, '找不到这条学习记录。');
      return flow;
    },
    record: async (id: string, params: URLSearchParams) => {
      const itemId = requireFactId(id);
      const rawRef = params.get('ref');
      if (rawRef !== null) {
        let input: unknown;
        try {
          input = JSON.parse(rawRef);
        } catch {
          throw ports.makeError(400, '工作区版本引用无效。');
        }
        const ref = ports.parseSourceRefV1(input);
        if (ref?.fact.id !== itemId) throw ports.makeError(400, '工作区版本引用无效。');
        const record = await ports
          .confirmRead(async (tx, check) => {
            if (ref.fact.type === knowledgeEdgeType) return (await ports.openKnowledgeEdge(tx, ref))?.value;
            if (ref.fact.type === knowledgeEdgeEvidenceType) return ports.openKnowledgeEdgeEvidence(tx, ref);
            let root: FactSnapshot | undefined;
            const source = await ports.resolveLearnerSource(tx, ref, check, fact => {
              if (fact.ref.id === ref.fact.id && fact.ref.rev === ref.fact.rev) root = fact;
            });
            if (!source) return undefined;
            if (params.get('view') !== 'preview') return source;
            const prompt = root && ref.anchor.kind === 'whole' ? ports.activityQuestions(root)?.map(({ prompt: p }) => p).join('\n\n') : undefined;
            return projectWorkspacePreview(source as never, ref.anchor.kind, prompt);
          })
          .catch(error => {
            if (!isFactReadDenied(error)) throw error;
            return undefined;
          });
        if (!record) throw ports.makeError(404, '找不到可读取的版本。');
        return record;
      }
      const { offset, limit } = catalogInput(ports.parseCatalogPage, params);
      return ports.confirmRead(async (tx, check) => {
        const row = await currentRow(tx, itemId);
        if (!row || !ports.allowedTypes.has(row.type) || (row.type === ports.studyRecordType && ports.syntheticStudyRecords.has(row.id))) {
          throw ports.makeError(404, '找不到这条学习记录。');
        }
        const read = await readDisplay(tx, row, check);
        if (!read) throw ports.makeError(403, '这条学习记录当前不可读取。');
        const page = ports.workspaceRecordPage(row, read, offset, limit);
        const related: { id: string; title: string }[] = [];
        for (const linkedId of read.display.links ?? []) {
          const linked = await currentRow(tx, factId(linkedId));
          if (!linked || !ports.allowedTypes.has(linked.type) || ports.syntheticStudyRecords.has(linkedId)) continue;
          const target = await readDisplay(tx, linked, check);
          if (target) related.push({ id: linkedId, title: target.display.title });
        }
        return { ...page, related };
      });
    },
    setTeaching: async (id: string, input: unknown): Promise<{ id: string; rev: number; teaching: boolean; research?: boolean; changed: boolean }> => {
      const itemId = requireFactId(id);
      const requested = ports.workspaceTeachingUse(input);
      if (!requested.ok) throw teachingFailure(requested.reason);
      const { use, expectedRev, enabled } = requested;
      const { row, link } = await ports.snapshot(async tx => {
        const current = await currentRow(tx, itemId);
        return { row: current, link: use === 'teaching' && current?.type === ports.materialType ? await ports.materialIntakeLink(tx, itemId) : undefined };
      });
      if (!row) throw ports.makeError(404, '找不到这条学习记录。');
      const checked = ports.validateTeachingRequest({
        row,
        allowedType: (ports.allowedTypes.has(row.type) && row.type !== assetType) || row.type === ports.workbookPresentationType,
        synthetic: row.type === ports.studyRecordType && ports.syntheticStudyRecords.has(row.id),
        purposes: ports.purposesOf(row.purpose),
        use,
        expectedRev,
        enabled,
        ...(link ? { link } : {}),
      });
      if (!checked.ok) throw teachingFailure(checked.reason);
      if (!checked.changed) return { ...checked, changed: false };
      const { purpose, flags, row: current } = checked;
      const spec = buildWorkspaceTeachingCommand(current.type, use, itemId, expectedRev, enabled, ports.setWorkspaceTeachingCommand, link?.id);
      try {
        const receipt = await ports.handleCommand({
          purpose,
          type: spec.type,
          id: commandId(stableId('workspace-' + use, itemId, String(expectedRev), String(enabled))),
          input: spec.input as Json,
        });
        const ref = receipt.wrote.find(written => written.id === current.id);
        if (!ref && !(link && receipt.wrote.some(written => written.id === link.id))) {
          throw ports.makeError(500, '这次设置没有返回记录。');
        }
        return { id: current.id, rev: ref?.rev ?? current.current_rev, ...flags, changed: true };
      } catch (error) {
        throw translate(error);
      }
    },
    setProvider: (id: string, input: unknown) => {
      if (!ports.providerIdentifier.test(id)) throw ports.makeError(400, '模型配置无效。');
      return ports.lockedTx(async () => {
        const parsed = validateRouteGrantInput({ ...(isPlainObject(input) ? input : {}), id }, ports.providerIdentifier);
        if (!parsed.ok) throw ports.makeError(400, parsed.message);
        let settings = await ports.loadSettings();
        let provider = settings.providers.find(entry => entry.id === parsed.id);
        if (!provider) throw ports.makeError(404, '找不到这个模型配置。');
        if (parsed.enabled && (parsed.baseUrl !== provider.baseUrl || parsed.protocol !== provider.protocol)) {
          throw ports.makeError(409, '模型端点或协议已变化，请重新确认授权。');
        }
        if (parsed.enabled && !provider.credentialRevision) {
          await ports.saveSettings({});
          settings = await ports.loadSettings();
          provider = settings.providers.find(entry => entry.id === parsed.id)!;
        }
        const stored = await ports.readStoredAccess();
        stored.routes[provider.id] = buildUpdatedRouteEntry(stored.routes[provider.id] as never, provider as never, parsed.enabled, ports.newRouteUuid()) as unknown as StoredRouteT;
        await ports.writeStoredAccess(stored);
        return { providers: ports.providerViews(settings, stored) };
      });
    },
  };
}
