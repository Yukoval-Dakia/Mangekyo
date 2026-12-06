import {
  commandId, factId, learnerId,
  type BusWitness, type FactId, type FactSnapshot, type ReadContext, type Revision, type Tick,
} from '@mangekyo/kernel';
import { storagePurpose } from './library-values.ts';
import { allowsPurpose, positiveRevision, recordParser, sameRevisionRef, textValue, unknownFieldsParser } from './validation.ts';

export const helpExposureType = 'activity.helpExposure';
export const recordHelpExposureCommand = 'activity.recordHelpExposure';

export type HelpRef = { readonly id: FactId; readonly rev: Revision };
type HelpItem = { readonly itemId: string; readonly responseId?: string };
export type HelpTarget = { readonly activityId: FactId; readonly issuance: HelpRef; readonly item: HelpItem };
type HelpStep = {
  readonly kind: 'hint' | 'hint_l0' | 'hint_l1' | 'hint_l2' | 'lateral_intuition' | 'explanation' | 'worked-example' | 'solution';
  readonly order: number;
};
export type HelpPresentation = {
  readonly mount: HelpTarget; readonly alsoAppliesTo: readonly HelpItem[];
  readonly content: HelpRef; readonly step: HelpStep;
  readonly learnerRequested?: true; readonly controlledBasis?: readonly BusWitness[];
};
type HelpAnswer = { readonly submission: HelpRef; readonly target: HelpTarget };
export type HelpExposureEvent =
  | (HelpPresentation & { readonly kind: 'prepared' | 'offered' | 'opened' | 'displayed' })
  | { readonly kind: 'used'; readonly display: HelpRef; readonly operation: HelpRef; readonly target: HelpTarget }
  | { readonly kind: 'assisted-completion'; readonly use: HelpRef; readonly answer: HelpAnswer }
  | { readonly kind: 'follow-up'; readonly display: HelpRef; readonly answer: HelpAnswer };

const STEP_KINDS = new Set<HelpStep['kind']>([
  'hint', 'hint_l0', 'hint_l1', 'hint_l2', 'lateral_intuition', 'explanation', 'worked-example', 'solution',
]);
const record = recordParser(() => new Error('帮助事件须为对象。'));
const allowFields = unknownFieldsParser(() => new Error('帮助事件含有未声明字段。'));
const textId = (value: unknown): string => textValue(value, () => new Error('帮助事件缺少标识。'), { preserveWhitespace: true, storable: false });
const positiveInteger = (value: unknown): number => positiveRevision(value, () => new Error('帮助版本与阶次须为正整数。'));

const checked = (input: unknown, fields: readonly string[]) => {
  const value = record(input);
  allowFields(value, fields);
  return value;
};
const ref = (input: unknown): HelpRef => {
  const value = checked(input, ['id', 'rev']);
  return { id: factId(textId(value.id)), rev: positiveInteger(value.rev) as Revision };
};
export { ref as helpRef };
const item = (input: unknown): HelpItem => {
  const value = checked(input, ['itemId', 'responseId']);
  return { itemId: textId(value.itemId), ...('responseId' in value ? { responseId: textId(value.responseId) } : {}) };
};
const target = (input: unknown): HelpTarget => {
  const value = checked(input, ['activityId', 'issuance', 'item']);
  return { activityId: factId(textId(value.activityId)), issuance: ref(value.issuance), item: item(value.item) };
};
function step(input: unknown): HelpStep {
  const value = checked(input, ['kind', 'order']);
  const kind = value.kind as HelpStep['kind'];
  if (typeof kind !== 'string' || !STEP_KINDS.has(kind)) throw new Error('帮助阶次类型无效。');
  if (kind === 'hint_l0' && value.order !== 0 && value.order !== 1) throw new Error('帮助阶次类型无效。');
  const position = kind === 'hint_l0' ? value.order as number : positiveInteger(value.order);
  if ((kind === 'hint_l1' && position !== 1) || (kind === 'hint_l2' && position !== 2)) throw new Error('分级提示的档次与阶次不一致。');
  if (kind === 'lateral_intuition' && (position < 1 || position > 3)) throw new Error('横向直觉频道阶次须为 1 至 3。');
  return { kind, order: position };
}
const answer = (input: unknown): HelpAnswer => {
  const value = checked(input, ['submission', 'target']);
  return { submission: ref(value.submission), target: target(value.target) };
};

function controlledBasis(input: unknown): readonly BusWitness[] {
  if (!Array.isArray(input) || !input.length || input.length > 512) throw new Error('受控帮助见证无效。');
  return input.map(value => {
    const row = record(value);
    const { id, rev } = ref({ id: row.id, rev: row.rev });
    const { mode, accessEpoch } = row;
    if ((mode !== 'following' && mode !== 'pinned') || typeof accessEpoch !== 'string' || !/^\d+$/.test(accessEpoch)) {
      throw new Error('受控帮助见证无效。');
    }
    return { id, rev, mode, learner: learnerId(textId(row.learner)), type: textId(row.type), accessEpoch: accessEpoch as Tick };
  });
}

export async function reopenControlledHelpBasis(
  read: { fact(...args: Parameters<ReadContext['fact']>): Promise<FactSnapshot> },
  learner: BusWitness['learner'], basis: readonly BusWitness[], teachingPurpose?: string,
) {
  for (const { id, rev, mode, type, accessEpoch, learner: owner } of basis) {
    if (owner !== learner) return false;
    const witness = await read.fact(id, mode === 'following' ? { mode } : { mode, rev });
    if (witness.type !== type || witness.ref.learner !== owner || witness.ref.rev !== rev || witness.accessEpoch !== accessEpoch) return false;
    if (teachingPurpose && (!allowsPurpose(witness.purpose, teachingPurpose) ||
        (mode === 'pinned' && !allowsPurpose((await read.fact(id, { mode: 'following' })).purpose, teachingPurpose)))) return false;
  }
  return true;
}

export function helpExposure(input: unknown): HelpExposureEvent {
  const value = record(input);
  const { kind } = value;
  if (kind === 'prepared' || kind === 'offered' || kind === 'opened' || kind === 'displayed') {
    allowFields(value, ['kind', 'mount', 'alsoAppliesTo', 'content', 'step', 'learnerRequested', 'controlledBasis']);
    if (!Array.isArray(value.alsoAppliesTo)) throw new Error('帮助作用范围须为题项列表。');
    if (value.controlledBasis !== undefined && kind !== 'opened' && kind !== 'displayed') throw new Error('受控帮助只记录实际打开和显示。');
    if (value.learnerRequested !== undefined && value.learnerRequested !== true) throw new Error('本人触发标记无效。');
    return {
      kind, mount: target(value.mount), alsoAppliesTo: value.alsoAppliesTo.map(item), content: ref(value.content), step: step(value.step),
      ...(value.learnerRequested === undefined ? {} : { learnerRequested: true as const }),
      ...(value.controlledBasis === undefined ? {} : { controlledBasis: controlledBasis(value.controlledBasis) }),
    };
  }
  if (kind === 'used') {
    allowFields(value, ['kind', 'display', 'operation', 'target']);
    return { kind, display: ref(value.display), operation: ref(value.operation), target: target(value.target) };
  }
  if (kind === 'assisted-completion') {
    allowFields(value, ['kind', 'use', 'answer']);
    return { kind, use: ref(value.use), answer: answer(value.answer) };
  }
  if (kind === 'follow-up') {
    allowFields(value, ['kind', 'display', 'answer']);
    return { kind, display: ref(value.display), answer: answer(value.answer) };
  }
  throw new Error('帮助事件类型无效。');
}

export function helpExposureInput(input: unknown) {
  const value = checked(input, ['id', 'data']);
  return { id: factId(textId(value.id)), data: helpExposure(value.data) };
}

export const helpExposureRequest = (eventId: FactId, data: HelpExposureEvent) => ({
  id: commandId(eventId), type: recordHelpExposureCommand, input: { id: eventId, data }, purpose: storagePurpose,
});

export const sameHelpRef = (first: HelpRef, second: HelpRef): boolean => sameRevisionRef(first, second);
const sameIssuance = (first: HelpTarget, second: HelpTarget): boolean => first.activityId === second.activityId && sameHelpRef(first.issuance, second.issuance);
export const sameHelpTarget = (first: HelpTarget, second: HelpTarget): boolean =>
  sameIssuance(first, second) && first.item.itemId === second.item.itemId && first.item.responseId === second.item.responseId;

export const helpAppliesTo = (help: HelpPresentation, target: HelpTarget): boolean =>
  sameIssuance(help.mount, target) && [help.mount.item, ...help.alsoAppliesTo].some(entry =>
    entry.itemId === target.item.itemId &&
    (entry.responseId === undefined || target.item.responseId === undefined || entry.responseId === target.item.responseId));
