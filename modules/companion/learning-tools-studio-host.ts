import { isFactUnavailable, readLearnerClock, type FactSnapshot, type ReadTransaction } from '@mangekyo/kernel';
import { memoryRetrieveQuery } from './belief.ts';
import { ClaimInputError } from './claim.ts';
import { recallRegions, type MemoryIntent, type RegionPage } from './recall-packet.ts';

type AnyFn = (...args: any[]) => any;
const intents = ['tutoring','planning','execution','history'] as const satisfies readonly MemoryIntent[];

export type LearningToolsHostPorts = {
  readonly purpose: string;
  readonly executeStudyMethodTool: AnyFn;
  readonly studioHost: (db: unknown) => unknown;
  readonly readTeachingTurn: (tx: ReadTransaction, turn: string) => Promise<FactSnapshot>;
  readonly adaptWorkspaceResult: (result: string, name: string) => unknown;
  readonly learningHostDefinitions: AnyFn;
  readonly learningToolFallback: (name: string) => unknown;
  readonly toolFailure: (kind: string, message: string, fallback?: unknown, field?: string) => unknown;
  readonly workspaceToolAliases: Record<string, string>;
  readonly executeNotionRead: AnyFn;
  readonly notionReadDefinition: unknown;
  readonly notionReadWriteKeys: () => unknown;
  readonly readLearningSdk: AnyFn;
  readonly recordPythonRead: (request: unknown, read: (tx: ReadTransaction) => Promise<string>) => Promise<string>;
  readonly toWitness: (fact: FactSnapshot, mode?: 'pinned' | 'following') => unknown;
  readonly validateReadBasis: (facts: readonly unknown[], retention: readonly unknown[]) => Promise<boolean>;
  readonly canonicalJsonString: (value: unknown) => string;
  readonly captureSourceType: string;
  readonly learningPythonReadLabel: string;
  readonly questionExposureReceiptVersion: number;
};

export type LearningToolsHostOptions = {
  db: unknown; turn: string; manageBeliefs: boolean; methodTemplates?: boolean; workspace: any; maySend: AnyFn & {notionRecipientId?: string};
  track(witness: unknown): void;
  trackRetention(basis: unknown): void;
  readContext(intent: MemoryIntent, step: number, expand?: RegionPage, query?: string): Promise<unknown>;
  onDelivered: unknown;
  saveBelief(args: Record<string,unknown>, step: number): Promise<string>;
  notion?: {readTool: AnyFn};
  authorize(tx: ReadTransaction): Promise<void>;
  authorizeRemote(): Promise<boolean>;
};

export function createLearningToolsHost(ports: LearningToolsHostPorts, options: LearningToolsHostOptions) {
  const {db,turn,workspace,maySend,authorize} = options;
  const allowedIntents: readonly MemoryIntent[] = options.manageBeliefs ? [...intents,'management'] : intents;
  const artifact = workspace.presentationTool;
  const pages = new Map<string,RegionPage>();
  const notionReadHost: {read: AnyFn} | undefined = options.notion && {
    read: (input, {step}) => options.notion!.readTool(input, step,
      {purpose: ports.purpose, recipientId: maySend.notionRecipientId ?? '', maySend}, authorize),
  };
  return {
    onDelivered: options.onDelivered,
    definitions: ports.learningHostDefinitions(options.manageBeliefs, allowedIntents, artifact, notionReadHost && ports.notionReadDefinition, options.methodTemplates),
    async execute(name: string, args: any, { step, handles, receiveImage, priorRead }: any) {
      const adapt = (result: string) => ports.adaptWorkspaceResult(result, name);
      if (name === 'search_learning' || name === 'open_learning')
        return adapt(await workspace.executeRead(ports.workspaceToolAliases[name], args, step, priorRead, receiveImage));
      if (name === 'save_method_template' && options.methodTemplates)
        return ports.executeStudyMethodTool(ports.studioHost(db), { turn, step, args, authorize,
          readTurn: (tx: ReadTransaction) => ports.readTeachingTurn(tx, turn) });
      if (name === 'notion_read') {
        if (!notionReadHost) return ports.toolFailure('not_found', '本轮没有此按需工具。', ports.learningToolFallback(name));
        await priorRead;
        const result = await ports.executeNotionRead(args, notionReadHost, { step });
        if (result.ok) {
          const read = result.data as {sourceId: string; rev: number; accessEpoch: string};
          options.track({ id: read.sourceId, rev: read.rev, type: ports.captureSourceType, epoch: read.accessEpoch, mode: 'pinned' });
        }
        return result;
      }
      if (name === 'save_page' && (Object.keys(handles).length || 'insert_artifacts' in args))
        return ports.toolFailure('not_found', '目前教材只接支持的正文和块，保存计算产物尚未接入。', ports.learningToolFallback(name));
      if (name === 'save_page' || name === 'save_edge')
        return adapt(await workspace.execute(workspace.narrowSaves ? name : ports.workspaceToolAliases[name], args, step));
      if (name === 'save_belief') {
        if (options.manageBeliefs && (args.action === 'update' || args.action === 'forget') && args.supersedes === undefined)
          return ports.toolFailure('invalid_args', '请先查找要更正或忘记的原条目。', { tool: 'read_context', args: { intent: 'management' } }, 'supersedes');
        return adapt(await options.saveBelief(args, step));
      }
      if (name === 'save_question') return workspace.saveQuestion?.(args, step)
        ?? ports.toolFailure('not_found', '当前回合没有题库写入绑定。', ports.learningToolFallback(name));
      if (name === 'manage_activity' || name === 'mount_artifact') {
        const { action, ...work } = args;
        if (!artifact || (name === 'manage_activity' && action !== 'mount_artifact'))
          return ports.toolFailure('invalid_args', '目前可在当前回合挂载作品。', ports.learningToolFallback(name));
        return adapt(await workspace.execute('mount_artifact', name === 'manage_activity' ? work : args, step));
      }
      if (name === 'read_context') {
        await priorRead;
        const management = options.manageBeliefs && args.intent === 'management';
        if (Object.keys(args).some(key => !['intent', 'horizon_hours', 'expand'].includes(key) && !(management && key === 'query')) ||
            (args.horizon_hours !== undefined && args.intent !== 'radar') || (args.expand !== undefined && args.intent === 'radar'))
          return ports.toolFailure('invalid_args', '此读取仅支持当前视点。', { tool: 'read_context', args: { intent: 'tutoring' } });
        if (args.intent === 'radar') return adapt(await workspace.execute('read_learner_radar',
          args.horizon_hours === undefined ? {} : { horizon_hours: args.horizon_hours }, step));
        const intent = args.intent === 'conversation' ? 'tutoring' : allowedIntents.find(value => value === args.intent);
        if (!intent) return ports.toolFailure('not_found', '此上下文意图尚无授权的生产读取。', { tool: 'read_context', args: { intent: 'tutoring' } });
        let query: string | undefined;
        if (management) try { query = memoryRetrieveQuery({ query: args.query }); } catch (error) {
          if (!(error instanceof ClaimInputError)) throw error;
          return ports.toolFailure('invalid_args', error.message, { tool: 'read_context', args: { intent } }, 'query');
        }
        const next = { tool: 'read_context', args: { intent, ...(query ? { query } : {}) } };
        const expand = args.expand === undefined ? undefined : pages.get(ports.canonicalJsonString(args.expand));
        if (args.expand !== undefined && !expand) return ports.toolFailure('not_found', '请传本轮已返回的展开位置。', next, 'expand');
        if (expand) try { recallRegions(intent, 8192, expand); }
          catch { return ports.toolFailure('invalid_args', '展开位置与所选意图不符。', next, 'expand'); }
        const context = await options.readContext(intent, step, expand, query) as {omitted: {reason: string; expand: RegionPage}[]} | undefined;
        if (!context || context.omitted.some(item => item.reason === 'basis_stale'))
          return ports.toolFailure('basis_stale', '上下文见证已变化。', next);
        for (const item of context.omitted) if (item.reason === 'budget') pages.set(ports.canonicalJsonString(item.expand), item.expand);
        return { ok: true, data: context };
      }
      return ports.toolFailure('not_found', '本轮没有此按需工具。', ports.learningToolFallback(name));
    },
    writeKeys(name: string, args: Record<string, unknown> = {}): readonly string[] {
      const canonical = (value: unknown): string | undefined => {
        if (typeof value !== 'string') return undefined;
        const trimmed = value.trim();
        if (!trimmed || trimmed === 'current_page' || trimmed === 'current_attempt') return undefined;
        if (trimmed.startsWith('{')) {
          try {
            const parsed = JSON.parse(trimmed) as { fact?: { id?: unknown }; id?: unknown };
            const id = parsed?.fact?.id ?? parsed?.id;
            return typeof id === 'string' && id.trim() ? id.trim() : undefined;
          } catch { return undefined; }
        }
        return trimmed.replace(/@\d+$/, '') || undefined;
      };
      if (name === 'notion_read') return ports.notionReadWriteKeys() as readonly string[];
      if (name === 'save_page') {
        const target = canonical(args.ref ?? args.id);
        return target ? [target] : [];
      }
      if (name === 'save_edge') {
        const from = canonical(args.from), to = canonical(args.to);
        return from && to ? [...new Set([from, to])] : [];
      }
      if (name === 'save_belief') {
        const target = canonical(args.supersedes);
        if (target) return [`belief:${target}`];
        const intent = typeof args.intent_key === 'string' ? args.intent_key.trim() : '';
        return intent ? [`belief:intent:${intent}`] : [];
      }
      if (name === 'save_method_template') {
        const templateId = typeof args.templateId === 'string' ? args.templateId.trim() : '';
        return templateId ? [`method:${templateId}`] : [];
      }
      return [];
    },
    async preparePython(reads: {method: string; args?: any}[], step: number) {
      if (!reads.length) return { ok: true, values: [] };
      // Question reads cannot replay across receipt formats. Other SDK effects keep their identity.
      const request = reads.some(read => read.method === 'questions') ? { reads, questionExposure: ports.questionExposureReceiptVersion } : reads;
      const raw = await ports.recordPythonRead({ step, input: JSON.parse(ports.canonicalJsonString(request)) }, async (tx: ReadTransaction) => {
        const tick = await readLearnerClock(tx), witnesses: unknown[] = [];
        const retention = new Map<string, unknown>(), negatives = new Set<string>();
        const access = { turn, maySend, trackNegative: (id: string) => negatives.add(id), known: workspace.knows,
          trackRetention: (basis: unknown) => retention.set((basis as {slot: {derivationId: string}}).slot.derivationId, basis),
          track: (fact: FactSnapshot, mode?: 'pinned' | 'following') => witnesses.push(ports.toWitness(fact, mode)) };
        const now = new Date().toISOString(), values = [];
        for (const req of reads) {
          const result = await ports.readLearningSdk(tx, req, access, now, tick);
          if ('ok' in result) return JSON.stringify({ error: result, witnesses: [] });
          values.push(result.value);
        }
        return JSON.stringify({ values, questionExposure: ports.questionExposureReceiptVersion, questionNegatives: [...negatives],
          witnesses: [...new Map(witnesses.map(w => [ports.canonicalJsonString(w), w])).values()],
          ...(retention.size ? { retentionBasis: [...retention.values()] } : {}) });
      });
      const packet = JSON.parse(raw);
      if (packet.error) return packet.error;
      try {
        const retention = packet.retentionBasis ?? [];
        if (await ports.validateReadBasis(packet.witnesses, retention)) {
          for (const basis of retention) options.trackRetention(basis);
          for (const witness of packet.witnesses as unknown[]) options.track(witness);
          return { ok: true, values: packet.values };
        }
      } catch (error) { if (!isFactUnavailable(error)) throw error; }
      return ports.toolFailure('access_revoked', '该计算的原始读取已不再获准。', ports.learningToolFallback('run_calculation'));
    },
    async authorizeHandles() {
      // Follow-up provider rounds contain earlier tool messages. Recheck their
      // cumulative basis even when the next call names only one of the handles.
      return await options.authorizeRemote() ? { ok: true }
        : ports.toolFailure('access_revoked', '结果句柄的依据已不再获准。', ports.learningToolFallback('open_tool_result'));
    },
    writes: workspace.writes,
  };
}
