import { type PendingTurn, type ToolSpec } from '@mangekyo/executor-agent-platform';
import {
  commandId, createAgentCheckpointStore, factId, indexLearningCheck, queueAgentResponse, readAgentSuspension,
  type Db, type DbTransaction, type LoadedModule, type ReadTransaction, type Tick,
} from '@mangekyo/kernel/host-api';
import type { InteractionPrompt } from '@mangekyo/presentation-runtime/mkx';
import {
  evaluateResponse, intents, parseLearnerPrompt, recordInteractiveCheck,
} from '@mangekyo/module-activity/views/interactive-check';
import { studyTurn } from '@mangekyo/module-activity/views/turn-values';
import { optionalRecord } from '@mangekyo/module-activity/views/validation';
import { knowledgeEndpointKind } from '@mangekyo/module-content/views/knowledge-edge';
import { listMemoryHolds } from '../knowledge/memory-holds.ts';
import { packPrompt } from '@mangekyo/teaching/packs';
import { onLearningChanges } from '../research/event-hooks.ts';
import { createStudioCommandHooks } from '../core/command-hooks.ts';
import { purpose, RequestError, stableId, studioHost, studioLearner, teachingRead } from '../core/identity.ts';
import { readOwnStudyTurn } from '../core/reading.ts';

const text = { type: 'string' };
const interactiveAgents = new Set(['companion', 'intro-diagnostic']);
const stale = () => new RequestError(409, '这次追问已结束，请继续对话。');
const storedPrompt = (raw: unknown) => {
  const rec = optionalRecord(raw);
  return rec && 'prompt' in rec ? rec.prompt : raw;
};
const storedTurnState = (raw: unknown) => {
  const rec = optionalRecord(raw);
  return rec && 'turnState' in rec ? rec.turnState : undefined;
};

export function learnerInteraction(db: Db, session: string, turn: string, simple: boolean, answered: boolean) {
  const host = studioHost(db);
  const store = createAgentCheckpointStore(db, studioLearner, session);
  let readState: (() => unknown) | undefined;
  const tool: ToolSpec = {
    name: 'ask_learner', label: '等你回答', access: 'serial', journaled: false, maxCallsPerTurn: 2,
    description: '在当前对话即时追问，最多两次。用 <InputSlot bindSlot="s" inputKind="text" placeholder="你的想法"/> 等 MKX 控件。' +
      '自评、信心用 self_check。fallback 给出完整纯文本题意，不泄题。仅引用已打开的知识点。' +
      'check.criteria 是私有标准作答数组 [{slotId,path,value:{kind,value}}]，顺序与 slots 一致。无标准答案时省略 check。',
    parameters: {
      type: 'object', additionalProperties: false, required: ['promptMkx', 'fallback', 'intent', 'slots'],
      properties: {
        promptMkx: text, fallback: text, intent: { type: 'string', enum: intents }, skippable: { type: 'boolean' },
        conceptIds: { type: 'array', maxItems: 4, items: text },
        slots: { type: 'array', minItems: 1, maxItems: 4, items: {
          type: 'object', required: ['slotId', 'schemaVersion', 'fields'],
          properties: {
            slotId: text, schemaVersion: { type: 'string', description: '1' },
            fields: { type: 'array', items: {
              type: 'object', required: ['path', 'kind'],
              properties: { path: text, kind: { type: 'string', enum: ['text', 'numeric', 'structured'] } },
            } },
          },
        } },
        check: { type: 'object', required: ['evaluator'], properties: {
          evaluator: { type: 'string', enum: ['discrete', 'fast_pass', 'none'] }, criteria: { type: 'array', items: { type: 'object' } },
        } },
      },
    },
    async execute(args, ctx) {
      try {
        const expanded = packPrompt(args);
        const prompt = parseLearnerPrompt(expanded);
        await host.snapshot(tx => verifyConcepts(tx, prompt.conceptIds));
        const id = stableId('interaction', turn, String(ctx.round), ctx.callId);
        const turnState = readState?.();
        return {
          kind: 'suspended',
          interaction: { id, simple },
          checkpoint: turnState !== undefined ? { prompt: expanded, turnState } : expanded,
        };
      } catch {
        return { content: JSON.stringify({ ok: false, code: 'invalid_args', message: '请核对题面、作答位置与知识点。' }), isError: true };
      }
    },
  };
  return {
    tool, answered, store,
    bindState(capture: () => unknown) { readState = capture; },
    async loadState() {
      const pending = await store.readPending(turn) as PendingTurn | undefined;
      return storedTurnState(pending?.request?.checkpoint);
    },
  };
}

async function verifyConcepts(tx: ReadTransaction, ids: readonly string[]) {
  if (!ids.length) return;
  const held = await listMemoryHolds(tx);
  const read = teachingRead(tx);
  for (const id of ids) {
    const fact = await read.fact(factId(id), { mode: 'following' });
    const data = optionalRecord(fact.value);
    if (held.has(id) || knowledgeEndpointKind(fact) !== 'concept' || !data || data.merged_into || data.mergedInto) throw stale();
  }
}

export async function currentPrompt(tx: ReadTransaction, turnId: string): Promise<InteractionPrompt | undefined> {
  const row = await readAgentSuspension(tx, { turnId });
  if (!row || !interactiveAgents.has(row.agentId)) return;
  const { request } = row.payload as PendingTurn;
  if (typeof request?.interaction?.id !== 'string') return;
  const { promptMkx, fallback, slots, skippable } = parseLearnerPrompt(storedPrompt(request.checkpoint));
  return {
    checkId: request.interaction.id, promptMkx, fallback, slots, skippable,
    ...(request.interaction.simple === true && { visualMode: 'simple' as const }),
  };
}

export function witnessedColdProbe(pending: PendingTurn) {
  const { state, position } = pending;
  return state.round === 0 && position === 0 && !state.lastText && state.toolCallCount === 1 &&
    !state.compaction && state.messages.filter(m => m.role === 'assistant').length === 1 &&
    !state.messages.some(m => m.role === 'tool' || (m.role === 'assistant' && m.content));
}

export async function respondToInteraction(
  db: Db, activity: LoadedModule, checkId: string, input: unknown,
  requeue: (tx: DbTransaction, tick: Tick, id: ReturnType<typeof factId>) => Promise<void>,
  authorize: (session: string, turn: string) => Promise<boolean>,
) {
  const host = studioHost(db);
  const row = await host.snapshot(tx => readAgentSuspension(tx, { interactionId: checkId }));
  if (!row || !interactiveAgents.has(row.agentId) || !await authorize(row.sessionId, row.turnId)) throw stale();
  const pending = row.payload as PendingTurn;
  const prompt = parseLearnerPrompt(storedPrompt(pending.request.checkpoint));
  const { conceptIds, intent, fallback } = prompt;
  let result;
  try {
    result = evaluateResponse(prompt, input);
  } catch {
    throw new RequestError(400, '请按追问要求作答。');
  }
  const { response, outcome } = result;
  const hooks = createStudioCommandHooks({
    async afterFactsChanged(tx, tick, changes) {
      await onLearningChanges(tx, tick, changes);
      const content = JSON.stringify({ ok: true, ...response, outcome, ...(intent === 'probe' && { checkId }) });
      if (!await queueAgentResponse(tx, row, { content })) throw stale();
      await verifyConcepts(tx, conceptIds);
      await indexLearningCheck(tx, checkId);
      await requeue(tx, tick, factId(row.turnId));
    },
  });
  const source = await host.snapshot(async tx => studyTurn((await readOwnStudyTurn(tx, row.turnId)).value));
  const cold = row.agentId === 'companion' && intent === 'diagnose' && !source.parentId && !source.currentObject && !source.attachment && !source.classroom &&
    conceptIds.length === 1 && prompt.check.evaluator === 'discrete' && !!prompt.check.criteria && outcome !== 'skipped' &&
    witnessedColdProbe(pending);
  await host.boundHandler([activity], hooks)({
    id: commandId(stableId('record-interaction', checkId)), purpose, type: recordInteractiveCheck,
    input: {
      checkId, conceptIds, intent, promptSummary: fallback, response, outcome, occurredAt: new Date().toISOString(),
      evidenceTier: intent === 'self_check' ? 'self_report' : cold ? 'independent_witnessed' : 'assisted',
      turnId: row.turnId, sessionId: row.sessionId,
    },
  });
  return { accepted: true, turnId: row.turnId };
}
