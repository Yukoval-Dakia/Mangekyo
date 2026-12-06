import { queryLearnerModel } from '../../../executors/memory-engine/dialectic.ts';
import {
  executeExternalSourceRead,
  externalSourceReadDefinition,
  externalSourceReadToolName,
  externalSourceReadWriteKeys,
} from '../../../executors/teaching/external-source-read-tool.ts';
import {
  adaptWorkspaceResult,
  learningHostDefinitions,
  learningToolFallback,
  toolFailure,
  workspaceToolAliases,
  type LearningTools,
  type PersistedCalcArtifact,
} from '../../../executors/teaching/learning-tools.ts';
import { learningPythonReadLabel, questionExposureReceiptVersion } from '../../../executors/teaching/question-read-receipts.ts';
import { canonicalJsonString } from '../../../kernel/src/commands/canonical.ts';
import { parseManifest } from '../../../kernel/src/derivations/manifest.ts';
import { revalidateManifest } from '../../../kernel/src/derivations/revalidate.ts';
import {
  isFactUnavailable,
  readLearnerClock,
  type Db,
  type FactSnapshot,
  type Json,
  type ReadTransaction,
} from '../../../kernel/src/host-api.ts';
import { recordLocalRead } from '../../../kernel/src/work/effects.ts';
import { workspaceInput } from '../../../modules/activity/workspace-values.ts';
import { captureSourceType } from '../../../modules/capture/source.ts';
import { memoryRetrieveQuery } from '../../../modules/companion/belief.ts';
import { ClaimInputError } from '../../../modules/companion/claim.ts';
import { listMemoryHolds } from '../research/research-reads.ts';
import { recallRegions, type ContextBundle, type MemoryIntent, type RegionPage } from '../../../modules/companion/recall-packet.ts';
import { retrieveStudioContext } from './studio-retrieval.ts';
import {
  enrichMountArgsWithCalcBindings,
  persistTurnCalcArtifacts,
  resolveSavePageWithCalcArtifacts,
} from '../classroom-workbook/presentation-store.ts';
import type { WorkspaceWitness } from '../core/context.ts';
import { confirmExternalSourceRead, createExternalSourceReader, type ExternalSourceHost } from '../core/external-source-host.ts';
import { purpose, studioHost, studioLearner, toWitness } from '../core/identity.ts';
import { readTeachingTurn } from '../core/reading.ts';
import { executeStudyMethodTool } from '../core/study-method.ts';
import { questionReceiptsCurrent, type WorkspaceSourceRecipient } from '../knowledge/source-read.ts';
import { verifyRetentionBases, type RetentionBasis } from '../research/learner-radar.ts';
import { readLearningSdk } from './learning-sdk.ts';
import type { openWorkspaceTools } from './workspace-agent.ts';

const intents = ['tutoring', 'planning', 'execution', 'history'] as const satisfies readonly MemoryIntent[];
const allowedReadKeys = new Set(['intent', 'horizon_hours', 'expand', 'query']);

function canonicalWriteRef(value: unknown): string | undefined {
  const trimmed = typeof value === 'string' ? value.trim() : '';
  if (!trimmed || trimmed === 'current_page' || trimmed === 'current_attempt') return undefined;
  if (!trimmed.startsWith('{')) return trimmed.replace(/@\d+$/, '') || undefined;
  try {
    const parsed = JSON.parse(trimmed) as { fact?: { id?: unknown }; id?: unknown };
    const id = parsed?.fact?.id ?? parsed?.id;
    return typeof id === 'string' && id.trim() ? id.trim() : undefined;
  } catch {
    return undefined;
  }
}

export function openLearningTools(options: {
  db: Db;
  turn: string;
  manageBeliefs: boolean;
  methodTemplates?: boolean;
  workspace: ReturnType<typeof openWorkspaceTools>;
  maySend: WorkspaceSourceRecipient;
  authorize(tx: ReadTransaction): Promise<void>;
  authorizeRemote(): Promise<boolean>;
  track(witness: WorkspaceWitness): void;
  trackRetention(basis: RetentionBasis): void;
  readContext(intent: MemoryIntent, step: number, expand?: RegionPage, query?: string): Promise<ContextBundle | undefined>;
  onDelivered: NonNullable<LearningTools['onDelivered']>;
  saveBelief(args: Record<string, unknown>, step: number): Promise<string>;
  externalSources?: Pick<ExternalSourceHost, 'readTool'>;
}): LearningTools {
  const { db, turn, workspace, maySend, authorize } = options;
  const allowedIntents: readonly MemoryIntent[] = options.manageBeliefs ? [...intents, 'management'] : intents;
  const artifact = workspace.presentationTool;
  const pages = new Map<string, RegionPage>();
  const calcArtifacts = new Map<string, PersistedCalcArtifact>();
  const externalReadHost = options.externalSources?.readTool && {
    read: (input: Parameters<NonNullable<ExternalSourceHost['readTool']>>[0], { step }: { step: number }) =>
      options.externalSources!.readTool!(input, step, { purpose, recipientId: maySend.recipientId ?? '', maySend }, authorize),
  };

  const validateReadBasis = (facts: readonly WorkspaceWitness[], retention: readonly RetentionBasis[]) =>
    confirmExternalSourceRead(db, studioLearner, async (tx, check) => {
      await authorize(tx);
      const manifest = parseManifest({
        version: 1,
        learner: tx.learner,
        purpose,
        gatherTick: await readLearnerClock(tx),
        inputs: facts.map(workspaceInput),
      });
      if ((await revalidateManifest(tx, manifest)).kind !== 'valid' || !(await questionReceiptsCurrent(tx, turn, 'dispatch'))) return false;
      const read = createExternalSourceReader(tx, { purpose, recipient: maySend, check });
      for (const witness of facts) await read.reopen({ ...workspaceInput(witness), type: witness.type });
      return verifyRetentionBases(tx, retention, maySend);
    });

  return {
    freezeDiscoveredTools: true,
    onDelivered: options.onDelivered,
    async persistCalcArtifacts(artifacts, step) {
      const saved = await persistTurnCalcArtifacts(db, turn, step, artifacts);
      for (const item of saved) calcArtifacts.set(item.handle, item);
      return saved;
    },
    definitions: learningHostDefinitions(
      options.manageBeliefs,
      allowedIntents,
      artifact,
      externalReadHost && externalSourceReadDefinition,
      options.methodTemplates,
    ),
    async execute(name, args, { step, receiveImage, priorRead }) {
      const adapt = (result: string) => adaptWorkspaceResult(result, name);
      if (name === 'search_learning' || name === 'open_learning')
        return adapt(await workspace.executeRead(workspaceToolAliases[name]!, args, step, priorRead, receiveImage));
      if (name === 'save_method_template' && options.methodTemplates) {
        return executeStudyMethodTool(studioHost(db), { turn, step, args, authorize, readTurn: tx => readTeachingTurn(tx, turn) });
      }
      if (name === externalSourceReadToolName) {
        if (!externalReadHost) return toolFailure('not_found', '本轮没有此按需工具。', learningToolFallback(name));
        await priorRead;
        const result = await executeExternalSourceRead(args, externalReadHost, { step });
        if (result.ok) {
          const read = result.data as { sourceId: string; rev: number; accessEpoch: string };
          options.track({ id: read.sourceId, rev: read.rev, type: captureSourceType, epoch: read.accessEpoch, mode: 'pinned' });
        }
        return result;
      }
      if (name === 'save_page' || name === 'save_edge') {
        const prepared = name === 'save_page' ? resolveSavePageWithCalcArtifacts(args, calcArtifacts) : args;
        return adapt(await workspace.execute(workspace.narrowSaves ? name : workspaceToolAliases[name]!, prepared, step));
      }
      if (name === 'save_belief') {
        if (options.manageBeliefs && (args.action === 'update' || args.action === 'forget') && args.supersedes === undefined) {
          return toolFailure(
            'invalid_args',
            '请先查找要更正或忘记的原条目。',
            { tool: 'read_context', args: { intent: 'management' } },
            'supersedes',
          );
        }
        return adapt(await options.saveBelief(args, step));
      }
      if (name === 'save_question')
        return workspace.saveQuestion?.(args, step) ?? toolFailure('not_found', '当前回合没有题库写入绑定。', learningToolFallback(name));
      if (name === 'manage_activity' || name === 'mount_artifact') {
        const { action, ...work } = args;
        if (!artifact || (name === 'manage_activity' && action !== 'mount_artifact'))
          return toolFailure('invalid_args', '目前可在当前回合挂载作品。', learningToolFallback(name));
        return adapt(
          await workspace.execute(
            'mount_artifact',
            enrichMountArgsWithCalcBindings(name === 'manage_activity' ? work : args, calcArtifacts),
            step,
          ),
        );
      }
      if (name === 'query_learner_model') {
        const question = typeof args.question === 'string' ? args.question.trim() : '';
        if (!question || question.length > 400)
          return toolFailure('invalid_args', '请提供 1–400 字的认知查询问题。', learningToolFallback(name), 'question');
        const depth = args.depth === 'deep' || args.depth === 'dialectic' ? 'deep' : 'quick';
        await priorRead;
        const result = await studioHost(db).snapshot(async tx => {
          await authorize(tx);
          let out: Awaited<ReturnType<typeof queryLearnerModel>> | undefined;
          await retrieveStudioContext(
            tx,
            { scene: 'companion_turn', query: question, anchors: [], maxBytes: 4096 },
            maySend,
            async (inner, req, driverPorts) => {
              out = await queryLearnerModel(inner, { question: req.query, depth, anchors: req.anchors }, driverPorts);
              return { items: [], graph: { nodeCount: 0, edgeCount: 0, capped: false } };
            },
            undefined,
            new Date(),
            await listMemoryHolds(tx),
          );
          return out!;
        });
        result.witnesses.forEach(w => options.track({ id: w.id, rev: w.rev, epoch: w.epoch, type: w.type, mode: w.mode ?? 'following' }));
        return { ok: true, data: result };
      }
      if (name === 'read_context') {
        await priorRead;
        const unknownKeys = Object.keys(args).filter(key => !allowedReadKeys.has(key));
        if (unknownKeys.length) {
          return toolFailure(
            'invalid_args',
            `不支持的参数：${unknownKeys.join('、')}。仅支持 intent（及 radar 的 horizon_hours、management 的 query、分页 expand）。`,
            { tool: 'read_context', args: { intent: 'tutoring' } },
          );
        }
        if (args.intent === 'radar') {
          if (args.expand !== undefined)
            return toolFailure(
              'invalid_args',
              'radar 视点不支持 expand，请直接传 { intent: "radar" }。',
              { tool: 'read_context', args: { intent: 'radar' } },
              'expand',
            );
          return adapt(
            await workspace.execute(
              'read_learner_radar',
              args.horizon_hours === undefined ? {} : { horizon_hours: args.horizon_hours },
              step,
            ),
          );
        }
        const intent = args.intent === 'conversation' ? 'tutoring' : allowedIntents.find(v => v === args.intent);
        if (!intent)
          return toolFailure('not_found', '此上下文意图尚无授权的生产读取。', { tool: 'read_context', args: { intent: 'tutoring' } });
        let query: string | undefined;
        if (options.manageBeliefs && args.intent === 'management') {
          try {
            query = memoryRetrieveQuery({ query: args.query });
          } catch (error) {
            if (error instanceof ClaimInputError)
              return toolFailure('invalid_args', error.message, { tool: 'read_context', args: { intent } }, 'query');
            throw error;
          }
        }
        const next = { tool: 'read_context', args: { intent, ...(query ? { query } : {}) } };
        const expand = args.expand === undefined ? undefined : pages.get(canonicalJsonString(args.expand));
        if (args.expand !== undefined && !expand) return toolFailure('not_found', '请传本轮已返回的展开位置。', next, 'expand');
        if (expand) {
          try {
            recallRegions(intent, 8192, expand);
          } catch {
            return toolFailure('invalid_args', '展开位置与所选意图不符。', next, 'expand');
          }
        }
        const context = await options.readContext(intent, step, expand, query);
        if (!context || context.omitted.some(item => item.reason === 'basis_stale'))
          return toolFailure('basis_stale', '上下文见证已变化。', next);
        context.omitted.forEach(item => {
          if (item.reason === 'budget') pages.set(canonicalJsonString(item.expand), item.expand);
        });
        return { ok: true, data: context };
      }
      return toolFailure('not_found', '本轮没有此按需工具。', learningToolFallback(name));
    },
    writeKeys(name, args = {}) {
      if (name === externalSourceReadToolName) return externalSourceReadWriteKeys();
      if (name === 'save_page') return [canonicalWriteRef(args.ref ?? args.id)].filter((x): x is string => Boolean(x));
      if (name === 'save_edge') {
        const from = canonicalWriteRef(args.from);
        const to = canonicalWriteRef(args.to);
        return from && to ? [...new Set([from, to])] : [];
      }
      if (name === 'save_belief') {
        const target = canonicalWriteRef(args.supersedes);
        const intent = typeof args.intent_key === 'string' ? args.intent_key.trim() : '';
        return target ? [`belief:${target}`] : intent ? [`belief:intent:${intent}`] : [];
      }
      const templateId = name === 'save_method_template' && typeof args.templateId === 'string' ? args.templateId.trim() : '';
      return templateId ? [`method:${templateId}`] : [];
    },
    async preparePython(reads, step) {
      if (!reads.length) return { ok: true, values: [] };
      const request = reads.some(r => r.method === 'questions') ? { reads, questionExposure: questionExposureReceiptVersion } : reads;
      const raw = await recordLocalRead(
        db,
        {
          learner: studioLearner,
          ownerKind: 'session',
          ownerId: turn,
          stepKey: String(step),
          label: learningPythonReadLabel,
          input: JSON.parse(canonicalJsonString(request)) as Json,
        },
        async tx => {
          const tick = await readLearnerClock(tx);
          const witnesses = new Map<string, WorkspaceWitness>();
          const retention = new Map<string, RetentionBasis>();
          const negatives = new Set<string>();
          const access = {
            turn,
            maySend,
            known: workspace.knows,
            trackNegative: (id: string) => negatives.add(id),
            trackRetention: (basis: RetentionBasis) => retention.set(basis.slot.derivationId, basis),
            track: (fact: FactSnapshot, mode?: 'pinned' | 'following') => {
              const w = toWitness(fact, mode);
              witnesses.set(canonicalJsonString(w), w);
            },
          };
          const now = new Date().toISOString();
          const values = [];
          for (const req of reads) {
            const result = await readLearningSdk(tx, req, access, now, tick);
            if ('ok' in result) return JSON.stringify({ error: result, witnesses: [] });
            values.push(result.value);
          }
          return JSON.stringify({
            values,
            questionExposure: questionExposureReceiptVersion,
            questionNegatives: [...negatives],
            witnesses: [...witnesses.values()],
            ...(retention.size ? { retentionBasis: [...retention.values()] } : {}),
          });
        },
        authorize,
      );
      const packet = JSON.parse(raw);
      if (packet.error) return packet.error;
      try {
        const retention: RetentionBasis[] = packet.retentionBasis ?? [];
        if (await validateReadBasis(packet.witnesses, retention)) {
          retention.forEach(options.trackRetention);
          (packet.witnesses as WorkspaceWitness[]).forEach(options.track);
          return { ok: true, values: packet.values };
        }
      } catch (error) {
        if (!isFactUnavailable(error)) throw error;
      }
      return toolFailure('access_revoked', '该计算的原始读取已不再获准。', learningToolFallback('run_calculation'));
    },
    authorizeHandles: async () =>
      (await options.authorizeRemote())
        ? { ok: true }
        : toolFailure('access_revoked', '结果句柄的依据已不再获准。', learningToolFallback('open_tool_result')),
    writes: workspace.writes,
  };
}
