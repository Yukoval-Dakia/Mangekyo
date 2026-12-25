import { createToolError } from '@mangekyo/contracts/tool-error';
import { type PendingTurn, type ToolSpec } from '@mangekyo/executor-agent-platform';
import {
  canonicalJsonString, commandId, createAgentCheckpointStore, factId, indexLearningCheck, queueAgentResponse,
  readAgentSuspension, readAvailable, readRecordedCommand,
  type Db, type DbTransaction, type LoadedModule, type ReadTransaction, type Tick,
} from '@mangekyo/kernel/host-api';
import type { InteractionPrompt } from '@mangekyo/presentation-runtime/mkx';
import {
  compileLightweightPrompt, evaluateResponse, intents, LearnerPromptError, parseLearnerPrompt,
  recordInteractiveCheck,
} from '@mangekyo/module-activity/views/interactive-check';
import { studyTurn } from '@mangekyo/module-activity/views/turn-values';
import { pointer, strictRecord } from '@mangekyo/module-content/views/assessment';
import {
  isFactUnavailableOrDenied, isPlainObject, optionalRecord, REQUEST_ID_PATTERN,
} from '@mangekyo/module-activity/views/validation';
import { allowedConcepts, interactionConcepts } from '../knowledge/classroom-concepts.ts';
import { listMemoryHolds } from '../knowledge/memory-holds.ts';
import { onLearningChanges } from '../research/event-hooks.ts';
import { createStudioCommandHooks } from '../core/command-hooks.ts';
import { purpose, RequestError, stableId, studioHost, studioLearner } from '../core/identity.ts';
import { readableAnswers } from './readable-answers.ts';
import { readOwnStudyTurn } from '../core/reading.ts';
import type { InterleavedQuestion } from '@mangekyo/module-plan/views/interleaved-discrimination';

const text = { type: 'string' };
const pathSchema = {
  ...text, default: '',
  description: '控件未写 bindPath 时传 "" 或省略，默认 ""。写了 bindPath="/x" 时必须传完全相同的 JSON Pointer "/x"。',
};
const examples = [
  {
    promptMkx: '<Stack><Card>点沿水平线从刻度 20 移到 180，刻度从左往右递增。请选择移动方向。</Card><Clock name="t" to={4} controls/>' +
      '<Stage viewBox="0 0 200 60"><Point x={20+40*t} y={30}/></Stage>' +
      '<ChoiceGroup bindSlot="dir" maxSelect="1"><Choice value="a">左</Choice><Choice value="b">右</Choice></ChoiceGroup></Stack>',
    intent: 'micro_check',
    slots: [{ slotId: 'dir', fields: [{ kind: 'structured' }] }],
  },
  {
    promptMkx: '<Stack><Card>用滑块或输入数值调整圆的半径，使直径为 10 cm。</Card><State name="r" initial={2}/>' +
      '<Stage viewBox="0 0 120 120"><Circle cx={60} cy={60} r={5*r}/></Stage>' +
      '<Slider bind="r" min={1} max={10} unit="cm" bindSlot="s" label="半径"/></Stack>',
    intent: 'micro_check',
    slots: [{ slotId: 's', fields: [{ kind: 'numeric' }] }],
    check: { evaluator: 'discrete', criteria: [{ slotId: 's', value: { kind: 'numeric', value: 5, unit: 'cm' } }] },
  },
];

function withPaths(items: unknown, issue: 'fieldPath' | 'criterionPath') {
  if (!Array.isArray(items)) return items;
  return items.map((item: unknown) => {
    if (!isPlainObject(item)) return item;
    try {
      return { ...item, path: pointer(item.path === undefined ? '' : item.path) };
    } catch {
      throw new LearnerPromptError(issue);
    }
  });
}

function normalizePrompt(args: Record<string, unknown>) {
  const compiled = compileLightweightPrompt(args) ?? args;
  const { slots, check } = compiled;
  return {
    ...compiled,
    slots: Array.isArray(slots) ? slots.map((slot: unknown) => isPlainObject(slot) ? {
      ...slot, schemaVersion: slot.schemaVersion === undefined ? '1' : slot.schemaVersion,
      fields: withPaths(slot.fields, 'fieldPath'),
    } : slot) : slots,
    ...(isPlainObject(check) && check.criteria !== undefined && {
      check: { ...check, criteria: withPaths(check.criteria, 'criterionPath') },
    }),
  };
}

const pathHint = '未写 bindPath 时用 path: "" 或省略。否则 path 必须是以 / 开头且与 bindPath 完全一致的 RFC 6901 JSON Pointer。';
const hints = {
  fieldPath: ['slots[].fields[].path', pathHint],
  criterionPath: ['check.criteria[].path', pathHint],
  slots: ['slots', '请声明 1 至 4 个不同的 slotId，每个 fields 至少含一个不重复的 path 和对应的 text、numeric 或 structured 类型。'],
  binding: ['slots', '控件 bindSlot、bindPath 和输出类型须与 slots 中的 slotId、path、kind 一一匹配。未写 bindPath 时用 path: ""。'],
  markup: ['promptMkx', '请检查 MKX 标签闭合与属性，限 8 KiB。DrawLayer 放在 Stage 内，InputSlot 需 inputKind，作答控件均需 bindSlot。'],
  unsafe: ['promptMkx', '请从题面移除答案、解析、判分信息、外链或不安全内容。核验只写在 check 中。'],
  fallback: ['fallback', '请省略 fallback，把纯文本题干写进可见的 Card。'],
  stem: ['promptMkx', '请在 Stack 内用常显 Card 写 1 至 1000 字可独立作答的题干，含已知条件、参照物、操作和任务。' +
    '把题干移出 Repeat、Tabs、Stepper 和条件显示区域。绘图循环可保留在 Stage 内。' +
    '请将插值、SymVal 和动态或格式化的 Metric 换成含单位的明确已知值。展开的 Fold 和复杂公式请改用静态文字。' +
    '行内和独立公式只写可见算式，去掉 TeX 注释和隐藏内容。'],
  check: ['check', 'check.criteria 须逐项匹配 slots 的 slotId、path 和 value.kind，未写 bindPath 时用 path: ""。无标准答案请省略 check。'],
  conceptIds: ['conceptIds', '知识点可能未打开、未获教学授权、已合并或已暂缓。仅传最多四个已打开且获准的不同知识点 ID，或省略 conceptIds。'],
  args: ['arguments', '请按示例提供 promptMkx、intent 和 slots，skippable 只能是布尔值。'],
} as const;

function invalidArgs(issue: keyof typeof hints, repair?: LearnerPromptError['repair']) {
  const [field, hint] = hints[issue];
  const message = issue === 'markup' && repair?.values.length
    ? `<${repair.tag} ${repair.key}> 属性值无效，可改用 ${repair.key}="${repair.values[0]}"。可选值有 ${repair.values.join(' | ')}。`
    : hint;
  return { content: JSON.stringify(createToolError('invalid_args', message, { field })), isError: true };
}

const interactiveAgents = new Set(['companion', 'intro-diagnostic']);
const stale = () => new RequestError(409, '这次追问已结束，请继续对话。');
const storedPrompt = (raw: unknown) => {
  const rec = optionalRecord(raw);
  const { promptSummary, ...input } = optionalRecord(rec && 'prompt' in rec ? rec.prompt : raw) ?? {};
  try {
    return parseLearnerPrompt(input, promptSummary);
  } catch (error) {
    // A pre-upgrade suspension may contain only a bare control and an untrusted
    // fallback. Keep its response/skip path alive without replaying that draft.
    if (!(error instanceof LearnerPromptError) || error.issue !== 'stem' || !input.fallback) throw error;
    return parseLearnerPrompt(input, '这道旧追问没有可核对的文字题干。若条件不足，请让同伴重新出题。');
  }
};
const storedTurnState = (raw: unknown) => {
  const rec = optionalRecord(raw);
  return rec && 'turnState' in rec ? rec.turnState : undefined;
};

export function blindChoice(items: readonly InterleavedQuestion[], index: number, turn: string) {
  const item = items[index];
  if (!item || items.length !== 2) throw new LearnerPromptError('args');
  const order = [...items];
  if (Number.parseInt(stableId(turn, item.questionId)[0]!, 16) % 2) order.reverse();
  return {
    kind: 'single_choice', intent: 'discriminate', skippable: true, conceptIds: [item.conceptId],
    prompt: item.prompt, options: order.map((q, i) => ({ id: 'm' + i, label: q.strategy })),
    expectedOptionId: 'm' + order.indexOf(item),
  };
}

export function learnerInteraction(
  db: Db, session: string, turn: string, simple: boolean, answered: boolean, classroom = false,
  blind?: readonly InterleavedQuestion[], checkCount = Number(answered),
) {
  const host = studioHost(db);
  const store = createAgentCheckpointStore(db, studioLearner, session);
  let readState: (() => unknown) | undefined;
  const tool: ToolSpec = {
    name: 'ask_learner', recoveryTarget: () => '', label: '互动追问',
    access: 'serial', journaled: false, maxCallsPerTurn: 2,
    description: '在当前对话即时追问，最多两次。支持轻量单选（kind="single_choice"）、带单位数值' +
      '（kind="numeric_with_unit"）或完整 MKX（promptMkx+slots）。自评、信心用 self_check。仅引用已打开的知识点。' +
      '完整 MKX 须把题干写在 Stack 内常显的 Card 纯文本中（1 至 1000 字），精简、朗读和回看共用它，请省略 fallback。' +
      '不看图也能独立作答：写清已知条件、参照物、单位、操作和任务。' +
      '画图给出坐标系、已知点坐标（公开参照点用 <Point label="..."/> 标出）和输入方法；待求坐标勿写入公开点或题干。' +
      '排序卡支持点按 ↑/↓ 按钮、拖动条目与方向键确认，题干只写控件实际支持的操作。' +
      '保留题设明确给定的信息，待推断关系、结论、提示和判据不得写入公开文字、图形、标签或初值。' +
      '可省略 check，直接读 readableAnswers 点评续讲。ChoiceGroup/OrderList/MatchBoard 界面不显示内部 id，' +
      '点评已选、未选或排序时请引用 readableAnswers 的 learnerLabel 或界面位次（如第 1 项），勿用隐藏内部编号。' +
      'none 不判，discrete 核对对错，fast_pass 仅确认命中。' +
      '私有 check.criteria 按 slots 字段顺序提供。fields 和 criteria 的 path 与 bindPath 一致，未写时省略或传 ""。示例\n' +
      examples.map(example => JSON.stringify(example)).join('\n'),
    parameters: {
      type: 'object', additionalProperties: false, required: ['intent'],
      properties: {
        kind: { type: 'string', enum: ['single_choice', 'numeric_with_unit'] },
        prompt: text,
        options: {
          type: 'array', minItems: 2, maxItems: 6,
          items: {
            type: 'object', additionalProperties: false, required: ['id', 'label'],
            properties: { id: text, label: text },
          },
        },
        slotId: text,
        expectedOptionId: text,
        unit: text,
        acceptedUnits: { type: 'array', minItems: 1, maxItems: 6, items: text },
        label: text,
        expectedValue: { anyOf: [{ type: 'number' }, text] },
        expectedUnit: text,
        tolerance: { type: 'number', minimum: 0 },
        evaluator: { type: 'string', enum: ['discrete', 'fast_pass', 'none'] },
        promptMkx: text, fallback: { ...text, description: '旧调用兼容字段，请省略。' },
        intent: { type: 'string', enum: intents }, skippable: { type: 'boolean' },
        conceptIds: { type: 'array', maxItems: 4, items: text },
        slots: { type: 'array', minItems: 1, maxItems: 4, items: {
          type: 'object', required: ['slotId', 'fields'],
          properties: {
            slotId: text, schemaVersion: { ...text, default: '1', description: '省略时为 "1"' },
            fields: { type: 'array', items: {
              type: 'object', required: ['kind'],
              properties: { path: pathSchema, kind: { type: 'string', enum: ['text', 'numeric', 'structured'] } },
            } },
          },
        } },
        check: { type: 'object', required: ['evaluator'], properties: {
          evaluator: { type: 'string', enum: ['discrete', 'fast_pass', 'none'] },
          tolerance: { type: 'number', minimum: 0 },
          acceptedUnits: { type: 'array', minItems: 1, maxItems: 6, items: text },
          criteria: { type: 'array', items: {
            type: 'object', required: ['slotId', 'value'],
            properties: { slotId: text, path: pathSchema, value: { type: 'object' } },
          } },
        } },
      },
    },
    async execute(args, ctx) {
      let checkpoint;
      let prompt;
      try {
        const { fallback, ...draft } = blind ? { ...blindChoice(blind, checkCount, turn), fallback: undefined } : args;
        const input = normalizePrompt(draft);
        prompt = parseLearnerPrompt({ ...input, fallback });
        checkpoint = { ...input, promptSummary: prompt.fallback };
      } catch (error) {
        if (error instanceof LearnerPromptError) return invalidArgs(error.issue, error.repair);
        return invalidArgs('args');
      }
      try {
        const conceptIds = await host.snapshot(async tx => {
          if (!prompt.conceptIds.length) return classroom ? interactionConcepts(tx, session, turn) : [];
          await verifyConcepts(tx, prompt.conceptIds, session);
          return prompt.conceptIds;
        });
        if (conceptIds.length) checkpoint = { ...checkpoint, conceptIds };
        const id = stableId('interaction', turn, String(ctx.round), ctx.callId);
        const turnState = readState?.();
        return {
          kind: 'suspended',
          interaction: { id, simple },
          checkpoint: turnState !== undefined ? { prompt: checkpoint, turnState } : checkpoint,
        };
      } catch (error) {
        if (error instanceof RequestError || isFactUnavailableOrDenied(error)) {
          const failure = createToolError('invalid_args', hints.conceptIds[1], { field: 'conceptIds' });
          return { content: JSON.stringify({ ...failure, retryable: false }), isError: true };
        }
        const failure = createToolError('execution_failed', '暂时无法保存追问，请稍后重试。');
        return { content: JSON.stringify(failure), isError: true };
      }
    },
  };
  return {
    tool, answered, store, ...(blind && { boundPair: { complete: checkCount === 2, contrast: blind[0]!.discriminator } }),
    bindState(capture: () => unknown) { readState = capture; },
    async loadState() {
      const pending = await store.readPending(turn) as PendingTurn | undefined;
      return storedTurnState(pending?.request?.checkpoint);
    },
  };
}

async function verifyConcepts(tx: ReadTransaction, ids: readonly string[], session: string) {
  if ((await allowedConcepts(tx, ids, session)).length !== ids.length) throw stale();
}

export async function currentPrompt(tx: ReadTransaction, turnId: string): Promise<InteractionPrompt | undefined> {
  const row = await readAgentSuspension(tx, { turnId });
  if (!row || !interactiveAgents.has(row.agentId)) return;
  const { request } = row.payload as PendingTurn;
  if (typeof request?.interaction?.id !== 'string') return;
  const { promptMkx, fallback, slots, skippable } = storedPrompt(request.checkpoint);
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

type InteractionAuthorize = (
  session: string,
  turn: string,
  options?: { readonly replay?: boolean },
) => Promise<boolean>;

function parseReplayBody(body: unknown) {
  let row: Record<string, unknown>;
  try {
    row = strictRecord(body, '作答', ['answers', 'skipped', 'stopped']);
  } catch {
    throw new RequestError(400, '请按追问要求作答。');
  }
  const hasAnswers = Object.hasOwn(row, 'answers');
  const hasSkipped = Object.hasOwn(row, 'skipped');
  const hasStopped = Object.hasOwn(row, 'stopped');
  if (hasStopped) {
    if (row.stopped !== true || hasAnswers || hasSkipped) throw new RequestError(400, '请按追问要求作答。');
    return { kind: 'stopped' as const };
  }
  if (hasSkipped) {
    if (row.skipped !== true || hasAnswers) throw new RequestError(400, '请按追问要求作答。');
    return { kind: 'skipped' as const };
  }
  if (!hasAnswers || !Array.isArray(row.answers)) throw new RequestError(400, '请按追问要求作答。');
  for (const entry of row.answers) {
    try {
      strictRecord(entry, '作答', ['slotId', 'path', 'value']);
    } catch {
      throw new RequestError(400, '请按追问要求作答。');
    }
  }
  return { kind: 'answers' as const, answers: row.answers };
}

async function replayInteractionResponse(
  db: Db,
  checkId: string,
  cmdId: ReturnType<typeof commandId>,
  requestId: string | undefined,
  body: unknown,
  authorize: InteractionAuthorize,
) {
  if (!requestId) throw stale();
  const parsedBody = parseReplayBody(body);
  const host = studioHost(db);
  const prior = await host.snapshot(tx => readRecordedCommand(tx, cmdId));
  const stored = prior?.type === recordInteractiveCheck && prior.state === 'done'
    ? optionalRecord(optionalRecord(prior.input)?.input) : undefined;
  if (
    !stored ||
    stored.checkId !== checkId ||
    stored.requestId !== requestId ||
    typeof stored.sessionId !== 'string' ||
    typeof stored.turnId !== 'string'
  ) {
    throw stale();
  }
  const storedSessionId = stored.sessionId;
  const storedTurnId = stored.turnId;
  const owned = await host.snapshot(async tx => {
    const held = await listMemoryHolds(tx);
    if (held.has(storedSessionId) || held.has(storedTurnId)) return false;
    const turnFact = await readAvailable(() => readOwnStudyTurn(tx, storedTurnId));
    if (!turnFact) return false;
    return studyTurn(turnFact.value).sessionId === storedSessionId;
  });
  if (!owned) throw stale();
  const authorized = await authorize(storedSessionId, storedTurnId, { replay: true }).catch(() => false);
  if (!authorized) throw stale();
  const storedResp = optionalRecord(stored.response);
  const sameSkip = parsedBody.kind === 'skipped' && storedResp?.skipped === true && storedResp?.stopped !== true;
  const sameStop = parsedBody.kind === 'stopped' && storedResp?.stopped === true;
  const sameAnswers = parsedBody.kind === 'answers' && Array.isArray(storedResp?.answers) &&
    canonicalJsonString(storedResp.answers) === canonicalJsonString(parsedBody.answers);
  if (sameSkip || sameStop || sameAnswers) {
    return { accepted: true, turnId: storedTurnId, duplicate: true };
  }
  throw stale();
}

export async function respondToInteraction(
  db: Db, activity: LoadedModule, checkId: string, input: unknown,
  requeue: (tx: DbTransaction, tick: Tick, id: ReturnType<typeof factId>) => Promise<void>,
  authorize: InteractionAuthorize,
) {
  const host = studioHost(db);
  const raw = optionalRecord(input);
  let requestId: string | undefined;
  let body: unknown = input;
  if (raw && Object.hasOwn(raw, 'requestId')) {
    if (typeof raw.requestId !== 'string' || !REQUEST_ID_PATTERN.test(raw.requestId)) {
      throw new RequestError(400, '请求标识无效。');
    }
    requestId = raw.requestId;
    const { requestId: _, ...rest } = raw;
    body = rest;
  }
  const cmdId = commandId(stableId('record-interaction', checkId));
  const row = await host.snapshot(tx => readAgentSuspension(tx, { interactionId: checkId }));
  if (!row) {
    return replayInteractionResponse(db, checkId, cmdId, requestId, body, authorize);
  }
  if (!interactiveAgents.has(row.agentId) || !await authorize(row.sessionId, row.turnId)) throw stale();
  const pending = row.payload as PendingTurn;
  const prompt = storedPrompt(pending.request.checkpoint);
  const { conceptIds, intent, fallback } = prompt;
  let result;
  try {
    result = evaluateResponse(prompt, body);
  } catch {
    throw new RequestError(400, '请按追问要求作答。');
  }
  const { response, outcome } = result;
  const stopped = 'stopped' in response && response.stopped === true;
  const skipped = 'skipped' in response && response.skipped === true;
  const readable = 'answers' in response && response.answers
    ? readableAnswers(prompt.promptMkx, response.answers) : undefined;
  const content = JSON.stringify({
    ok: true, ...response, outcome, ...(intent === 'probe' && { checkId }),
    ...(stopped
      ? { stoppedBy: 'learner', stopQuestions: true, questionClosed: true }
      : skipped && { skippedBy: 'learner', questionClosed: true }),
    ...(readable && { readableAnswers: readable.agent }),
    ...(readable?.hasHiddenOptionIds && {
      displayNote: '选项与排序的内部 id 未在学生界面显示；点评已选、未选或顺序时请用 readableAnswers 中的 ' +
        'learnerLabel 或界面位次（如第 1 项），仅保留选项原文自带的编号。',
    }),
  });
  const source = await host.snapshot(async tx => studyTurn((await readOwnStudyTurn(tx, row.turnId)).value));
  const cold = row.agentId === 'companion' && intent === 'diagnose' && !source.parentId && !source.currentObject &&
    !source.attachment && !source.classroom &&
    conceptIds.length === 1 && prompt.check.evaluator === 'discrete' && !!prompt.check.criteria &&
    outcome !== 'skipped' && witnessedColdProbe(pending);

  const outcomeState = await host.lockedTx(async tx => {
    const currentRow = await readAgentSuspension(tx, { interactionId: checkId });
    if (!currentRow || !interactiveAgents.has(currentRow.agentId)) {
      return { kind: 'gone' as const };
    }
    if (await readRecordedCommand(tx, cmdId)) {
      return { kind: 'gone' as const };
    }
    const hooks = createStudioCommandHooks({
      async afterFactsChanged(innerTx, tick, changes) {
        await onLearningChanges(innerTx, tick, changes);
        if (!await queueAgentResponse(innerTx, currentRow, { content })) throw stale();
        await verifyConcepts(innerTx, conceptIds, currentRow.sessionId);
        await indexLearningCheck(innerTx, checkId);
        await requeue(innerTx, tick, factId(currentRow.turnId));
      },
    });
    await host.boundHandler([activity], hooks, tx)({
      id: cmdId, purpose, type: recordInteractiveCheck,
      input: {
        checkId, conceptIds, intent, promptSummary: fallback, response, outcome,
        occurredAt: new Date().toISOString(),
        ...(requestId !== undefined && { requestId }),
        ...(readable?.answerLabels && { answerLabels: readable.answerLabels }),
        evidenceTier: intent === 'self_check' ? 'self_report' : cold ? 'independent_witnessed' : 'assisted',
        turnId: currentRow.turnId, sessionId: currentRow.sessionId,
      },
    });
    return { kind: 'done' as const, turnId: currentRow.turnId };
  });
  if (outcomeState.kind === 'gone') {
    return replayInteractionResponse(db, checkId, cmdId, requestId, body, authorize);
  }
  return { accepted: true, turnId: outcomeState.turnId };
}
