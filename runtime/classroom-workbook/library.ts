import { gatherSnapshot } from '../../kernel/src/derivations/gather.ts';
import {
  commandId, createCommandReadContext, derivationId, factId, isFactNotFound, isFactReadDenied,
  listFactIds, mapKernelError, parseManifest, readable, readEffectiveDerivation, readSlotStatus,
  revalidateManifest, storeSettledValue,
  type CommandHooks, type CommandId, type CommandReceipt, type Db, type DbTransaction,
  type FactId, type GatherContext, type GatherInput, type Json, type Manifest,
  type ReadTransaction, type Revision, type Waiting,
} from '../../kernel/src/host-api.ts';
import type { LoadedModule } from '../../kernel/src/loader.ts';
import { storagePurpose } from '../../modules/activity/library-values.ts';
import { captureMaterial } from '../../modules/capture/intake-values.ts';
import { materialType, textMaterial } from '../../modules/content/text-material.ts';
import vocabCueDeriver from '../../modules/learner/derivers/vocab-cue.ts';
import {
  declareVocabCueCommand, isVocabCueReading, materialText, projectVocabCueReading, sentenceAt,
  textMaterialType, vocabCue, vocabCueDeriver as deriverName, vocabCueSlotKey, vocabCueSlotType,
  vocabCueType, type VocabCue, type VocabCueEvidence, type VocabCueGatherData,
  type VocabCueReading, type VocabCueReadingView,
} from '../../modules/learner/vocab-cue.ts';
import { goalType, setStudyGoal, studyGoal } from '../../modules/plan/goal-values.ts';
import { createStudioCommandHooks } from '../host-core/command-hooks.ts';
import { endpointCommand, endpointRequestId, openStudioEndpointHost, requestError } from '../host-core/endpoint-kit.ts';
import { parseRequest, purpose, stableId, studioLearner } from '../host-core/identity.ts';
import { readMaterialText } from '../host-core/reading.ts';

export type VocabCuePorts = {
  readonly purpose: string;
  readonly snapshot: <T>(run: (tx: ReadTransaction) => Promise<T>) => Promise<T>;
  readonly lockedTx: <T>(run: (tx: DbTransaction) => Promise<T>) => Promise<T>;
  readonly gatherIn: (
    tx: ReadTransaction,
    run: (ctx: GatherContext) => GatherInput<Json> | Waiting | Promise<GatherInput<Json> | Waiting>,
  ) => Promise<{ readonly manifest: Manifest; readonly plan: GatherInput<Json> | Waiting }>;
  readonly command: (request: { readonly type: string; readonly id: CommandId; readonly input: Json; readonly deletionWatermark?: string }) => Promise<CommandReceipt>;
  readonly fail: (status: number, message: string) => Error;
};

type Material = { readonly id: string; readonly rev: Revision; readonly title: string; readonly text: string };
type OpenedMaterial = { readonly kind: 'open'; readonly material: Material } | { readonly kind: 'denied' } | { readonly kind: 'missing' };
type Refreshed = { readonly value: VocabCueReading; readonly view: VocabCueReadingView; readonly manifest?: Manifest; readonly material?: Material };

const materialIdPattern = /^[0-9A-HJKMNP-TV-Z]{26}$/;
const sameIds = (left: readonly string[], right: readonly string[]) => left.length === right.length && left.every((id, index) => id === right[index]);
const cueSignature = ({ ref, value }: VocabCueEvidence) => `${ref.id}@${ref.rev}:${vocabCue(value).materialId}@${vocabCue(value).materialRev}`;

export function openVocabCueHost(ports: VocabCuePorts) {
  const invalid = (status: number, message: string): never => { throw ports.fail(status, message); };
  const parseId = (raw: string) => materialIdPattern.test(raw) ? factId(raw) : invalid(400, '材料标识无效。');

  async function openMaterial(tx: ReadTransaction, materialId: FactId): Promise<OpenedMaterial> {
    const fact = await createCommandReadContext(tx, ports.purpose).fact(materialId, { mode: 'following' }).catch(error => {
      if (isFactNotFound(error)) return undefined;
      if (isFactReadDenied(error)) return null;
      throw error;
    });
    if (fact === undefined || (fact !== null && fact.type !== textMaterialType)) return { kind: 'missing' };
    if (fact === null) return { kind: 'denied' };
    return { kind: 'open', material: { id: fact.ref.id, rev: fact.ref.rev, ...materialText(fact.value) } };
  }

  async function readableCues(tx: ReadTransaction): Promise<VocabCueEvidence[]> {
    const read = createCommandReadContext(tx, ports.purpose), cues: VocabCueEvidence[] = [];
    for (const id of await listFactIds(tx, { types: [vocabCueType] })) {
      const cue = await readable(() => read.fact(id, { mode: 'following' }));
      if (!cue || cue.type !== vocabCueType) continue;
      const value = vocabCue(cue.value);
      const source = await readable(() => read.fact(factId(value.materialId), { mode: 'pinned', rev: value.materialRev }));
      if (source?.type === textMaterialType) cues.push({ ref: cue.ref, value });
    }
    return cues;
  }

  async function settled(tx: ReadTransaction, material: Material, cueIds: readonly string[]): Promise<VocabCueReading | undefined> {
    const key = vocabCueSlotKey(material.id, material.rev), last = (await readSlotStatus(tx, vocabCueSlotType, key))?.lastId;
    if (!last) return undefined;
    const row = await readEffectiveDerivation(tx, { slotType: vocabCueSlotType, slotKey: key, id: last });
    if (!row || !isVocabCueReading(row.value)) return undefined;
    const manifest = parseManifest(row.manifest);
    if (manifest.purpose !== ports.purpose || (await revalidateManifest(tx, manifest, ports.purpose)).kind !== 'valid') return undefined;
    return sameIds(row.value.consideredCueIds, cueIds) ? row.value : undefined;
  }

  async function compute(tx: ReadTransaction, material: Material, cueIds: readonly string[]) {
    const { manifest, plan } = await ports.gatherIn(tx, ctx => vocabCueDeriver.gather(ctx, { materialId: material.id, materialRev: material.rev, cueIds }));
    if (plan.kind !== 'input') return invalid(503, '词汇证据暂时无法读取，请稍后重试。');
    const outcome = await vocabCueDeriver.derive(plan.data as VocabCueGatherData);
    if (outcome.kind !== 'value') return invalid(503, '选读统计暂时无法计算。');
    return { value: outcome.value, manifest };
  }

  async function present(tx: ReadTransaction, value: VocabCueReading): Promise<VocabCueReadingView> {
    if (value.kind !== 'evidence') return value;
    const read = createCommandReadContext(tx, ports.purpose);
    const words = [];
    for (const word of value.words) {
      const source = await readable(() => read.fact(factId(word.materialId), { mode: 'pinned', rev: word.materialRev }));
      const { title, text } = source?.type === textMaterialType ? materialText(source.value) : { title: '', text: '' };
      words.push({ ...word, sentence: sentenceAt(text, word.word, word.offset), title });
    }
    return { ...value, words };
  }

  async function publish(material: Material, value: VocabCueReading, manifest: Manifest) {
    const key = vocabCueSlotKey(material.id, material.rev);
    return ports.lockedTx(tx => tx.withLearnerWrite(async tick => {
      if ((await revalidateManifest(tx, manifest, ports.purpose)).kind !== 'valid') return false;
      const last = (await readSlotStatus(tx, vocabCueSlotType, key))?.lastId;
      const selection = {
        slotType: vocabCueSlotType, key, id: derivationId(stableId('vocab-cue', material.id, String(material.rev), tick)),
        deriver: deriverName, scope: { materialId: material.id, materialRev: material.rev }, value, manifest,
        kind: 'publish' as const, previous: last ? derivationId(last) : null,
      };
      await storeSettledValue(tx, tick, selection, { async onSlotChanged() {} });
      return true;
    }));
  }

  async function refresh(tx: ReadTransaction, material: Material): Promise<Refreshed> {
    const cueIds = (await readableCues(tx)).map(cueSignature).sort();
    const current = await settled(tx, material, cueIds);
    if (current) return { value: current, view: await present(tx, current) };
    const { value, manifest } = await compute(tx, material, cueIds);
    return { value, view: await present(tx, value), manifest, material };
  }

  async function settle(open: () => Promise<Refreshed | { readonly denied: true }>): Promise<VocabCueReadingView> {
    for (let attempt = 0; attempt < 2; attempt++) {
      const result = await open();
      if ('denied' in result) return { kind: 'insufficient', reason: '这份材料仅保存，获准学习后才会统计词汇。', consideredCueIds: [] };
      if (!result.manifest || !result.material) return result.view;
      if (await publish(result.material, result.value, result.manifest).catch(() => false)) return result.view;
    }
    return { kind: 'insufficient', reason: '材料用途刚刚变化，请刷新后再试。', consideredCueIds: [] };
  }

  async function read(materialId: string): Promise<VocabCueReadingView> {
    const id = parseId(materialId);
    return settle(() => ports.snapshot(async tx => {
      const opened = await openMaterial(tx, id);
      if (opened.kind === 'missing') return invalid(404, '找不到这份材料。');
      if (opened.kind === 'denied') return { denied: true as const };
      return refresh(tx, opened.material);
    }));
  }

  async function mark(input: Record<string, unknown>): Promise<{ cue: { word: string; state: string; rev: number } | null; reading: VocabCueReadingView | null }> {
    const allowedFields = new Set(['requestId', 'deletionWatermark', 'word', 'state', 'materialId', 'materialRev', 'offset']);
    if (Object.keys(input).some(field => !allowedFields.has(field))) return invalid(400, '词汇标记包含未知字段。');
    const requestId = input.requestId;
    if (typeof requestId !== 'string' || !/^[A-Za-z0-9_-]{8,100}$/u.test(requestId)) return invalid(400, '请求标识无效。');
    const watermark = input.deletionWatermark;
    const commandInput: Record<string, unknown> = { word: input.word, state: input.state };
    if (input.materialId !== undefined) commandInput.materialId = input.materialId;
    if (input.materialRev !== undefined) commandInput.materialRev = input.materialRev;
    if (input.offset !== undefined) commandInput.offset = input.offset;
    const receipt = await ports.command({
      type: declareVocabCueCommand, id: commandId(stableId('vocab-cue-command', requestId)), input: commandInput as Json,
      ...(typeof watermark === 'string' ? { deletionWatermark: watermark } : {}),
    }).catch(error => {
      if (isFactReadDenied(error)) return invalid(403, '这份材料仅保存，获准学习后才能记录词汇。');
      if (isFactNotFound(error)) return invalid(404, '这份材料或词汇记录不存在。');
      if (error instanceof Error && /revision conflict|already exists/i.test(error.message)) return invalid(409, '这条词汇记录刚在别处更新，请刷新后再试。');
      return invalid(400, error instanceof Error && error.message ? error.message : '词汇标记无效。');
    });
    const written = receipt.wrote[0];
    const { cue, material } = await ports.snapshot(async tx => {
      const current = written ? await readable(() => createCommandReadContext(tx, ports.purpose).fact<VocabCue>(written.id, { mode: 'following' })) : undefined;
      const value = current && current.type === vocabCueType ? vocabCue(current.value) : undefined;
      const opened = value ? await openMaterial(tx, factId(value.materialId)) : { kind: 'missing' as const };
      return {
        cue: value && current ? { word: value.word, state: value.state, rev: current.ref.rev } : null,
        material: opened.kind === 'open' ? opened.material : undefined,
      };
    });
    const view = material ? await settle(() => ports.snapshot(tx => refresh(tx, material))) : null;
    return { cue, reading: view };
  }

  async function list(materialIds: readonly string[]) {
    return ports.snapshot(async tx => {
      const cues = await readableCues(tx), cuesByMaterial: Record<string, VocabCueReading> = {};
      for (const raw of materialIds.slice(0, 100)) {
        if (!materialIdPattern.test(raw)) continue;
        const opened = await openMaterial(tx, factId(raw));
        if (opened.kind !== 'open') continue;
        cuesByMaterial[raw] = projectVocabCueReading({ material: opened.material, cues, consideredCueIds: [] });
      }
      return { cues: cuesByMaterial };
    });
  }

  return { read, mark, list };
}

export type VocabCueHost = ReturnType<typeof openVocabCueHost>;

const validate = <Value>(parse: (input: unknown) => Value, input: unknown, message: string) => parseRequest(() => parse(input), message);

export function openLibrary(
  db: Db,
  captureModule: LoadedModule,
  content: LoadedModule,
  plan: LoadedModule,
  learner: LoadedModule,
  hooks: CommandHooks = createStudioCommandHooks(),
) {
  const host = openStudioEndpointHost(db);
  const exec = host.boundHandler([captureModule, content, plan], hooks, undefined, { crossModuleWrites: { [captureMaterial]: { create: [materialType] } } });
  const write = (type: string, requestId: string, input: Json, deletionWatermark?: string) =>
    exec(endpointCommand(storagePurpose, type, stableId('library', requestId), input, deletionWatermark))
      .catch(error => { throw mapKernelError(error, { duplicate_command: () => requestError(409, '同一个请求标识已经用于不同内容。') }); });
  const reading = async (id: string) => {
    const material = await host.snapshot(tx => readMaterialText(tx, id));
    if (!material) throw requestError(404, '找不到这份材料。');
    return material;
  };
  const vocabCue = openVocabCueHost({
    purpose,
    snapshot: host.snapshot,
    lockedTx: host.lockedTx,
    fail: requestError,
    gatherIn: (tx, run) => gatherSnapshot({ ...db, snapshot: (_, read) => read(tx) }, { learner: studioLearner, purpose }, run),
    command: input => host.boundHandler([learner], hooks)({ purpose, ...input }),
  });
  return {
    vocabCue,
    reading,
    snapshot: () => host.snapshot(async tx => {
      const read = host.read(tx, storagePurpose);
      const readValue = (id: string) => read.fact(factId(id), { mode: 'following' }).then(
        f => ({ value: f.value, learningUse: f.purpose.includes('teaching') || f.purpose.includes('all') }),
        e => isFactReadDenied(e) ? null : Promise.reject(e),
      );
      const [materialIds, [latestGoal]] = await Promise.all([
        listFactIds(tx, { types: [materialType], includeRetracted: true, order: 'created_desc' }),
        listFactIds(tx, { types: [goalType], includeRetracted: true, order: 'created_desc', limit: 1 }),
      ]);
      const materials = [];
      for (const id of materialIds) {
        const fact = await readValue(id);
        if (fact !== null) materials.push({ id, learningUse: fact.learningUse, ...textMaterial(fact.value) });
      }
      const goal = latestGoal ? await readValue(latestGoal) : null;
      return { materials, goal: goal === null ? null : studyGoal(goal.value).text };
    }),
    async capture(input: { requestId: unknown; title: unknown; text: unknown }, deletionWatermark = '0') {
      const requestId = endpointRequestId(input), id = factId(stableId('text-material', requestId));
      await write(captureMaterial, requestId, { id, data: { ...validate(textMaterial, input, '请输入材料标题（最多 240 字）和正文（最多 4000 字）。'), savedAt: new Date().toISOString() } }, deletionWatermark);
      return { id };
    },
    async setGoal(input: { requestId: unknown; text: unknown }) {
      const requestId = endpointRequestId(input);
      return write(setStudyGoal, requestId, { id: factId(stableId('study-goal', requestId)), data: validate(studyGoal, input, '请输入最多 4000 字的目标，或留空清除。') });
    },
  };
}
