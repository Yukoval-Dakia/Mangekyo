import {
  commandId, createCommandReadContext, derivationId, factId, isFactNotFound, isFactReadDenied, listFactIds, parseManifest,
  readable, readEffectiveDerivation, revalidateManifest, stableId, storeSettledValue,
  type CommandId, type CommandReceipt, type DbTransaction, type FactId, type GatherContext, type GatherInput, type Json,
  type Manifest, type ReadTransaction, type Revision, type Waiting,
} from '@mangekyo/kernel';
import vocabCueDeriver from './derivers/vocab-cue.ts';
import {
  declareVocabCueCommand, isVocabCueReading, materialText, projectVocabCueReading, textMaterialType, vocabCue,
  vocabCueDeriver as deriverName, vocabCuePurpose, vocabCueSlotKey, vocabCueSlotType, vocabCueType,
  type VocabCue, type VocabCueEvidence, type VocabCueGatherData, type VocabCueReading,
} from './vocab-cue.ts';

export type VocabCuePorts = {
  readonly purpose: string;
  readonly snapshot: <T>(run: (tx: ReadTransaction) => Promise<T>) => Promise<T>;
  readonly lockedTx: <T>(run: (tx: DbTransaction) => Promise<T>) => Promise<T>;
  readonly gatherIn: (
    tx: ReadTransaction,
    run: (ctx: GatherContext) => GatherInput<Json> | Waiting | Promise<GatherInput<Json> | Waiting>,
  ) => Promise<{ readonly manifest: Manifest; readonly plan: GatherInput<Json> | Waiting }>;
  readonly command: (request: { readonly type: string; readonly id: CommandId; readonly input: Json; readonly deletionWatermark?: string }) => Promise<CommandReceipt>;
  readonly reading: (id: string) => Promise<unknown>;
  readonly fail: (status: number, message: string) => Error;
};

export type VocabCueRouteKit = {
  get(path: string, run: (params: readonly string[], url: { readonly searchParams: URLSearchParams }) => unknown): void;
  offline(path: string, run: (input: Record<string, unknown>, watermark: string, params: readonly string[]) => Promise<unknown>, status?: number): void;
};

type Material = { readonly id: string; readonly rev: Revision; readonly title: string; readonly text: string };
type OpenedMaterial = { readonly kind: 'open'; readonly material: Material } | { readonly kind: 'denied' } | { readonly kind: 'missing' };
type Refreshed = { readonly value: VocabCueReading; readonly manifest?: Manifest; readonly material?: Material };

const materialIdPattern = /^[0-9A-HJKMNP-TV-Z]{26}$/;
const sameIds = (left: readonly string[], right: readonly string[]) => left.length === right.length && left.every((id, index) => id === right[index]);

/**
 * 选读读取方：先读当前有效的槽位值，清单仍有效且词汇记录集合未变时直接返回；
 * 否则按材料版本重新收集并发布新的推导。标记与撤回后同步刷新当前材料。
 */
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

  async function readableCues(tx: ReadTransaction) {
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
    const row = await readEffectiveDerivation(tx, {
      slotType: vocabCueSlotType, slotKey: vocabCueSlotKey(material.id, material.rev), requireCurrent: true,
    });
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

  async function publish(material: Material, value: VocabCueReading, manifest: Manifest) {
    const key = vocabCueSlotKey(material.id, material.rev);
    return ports.lockedTx(tx => tx.withLearnerWrite(async tick => {
      if ((await revalidateManifest(tx, manifest, ports.purpose)).kind !== 'valid') return false;
      const { rows: [state] } = await tx.query<{ current_id: string | null }>(
        'SELECT current_id FROM slot_state WHERE learner_id=$1 AND slot_type=$2 AND slot_key=$3', [tx.learner, vocabCueSlotType, key]);
      await storeSettledValue(tx, tick, {
        slotType: vocabCueSlotType, key, id: derivationId(stableId('vocab-cue', material.id, String(material.rev), tick)),
        deriver: deriverName, scope: { materialId: material.id, materialRev: material.rev }, value, manifest,
        kind: 'publish', previous: state?.current_id ? derivationId(state.current_id) : null,
      }, { async onSlotChanged() {} });
      return true;
    }));
  }

  async function refresh(tx: ReadTransaction, material: Material): Promise<Refreshed> {
    const cueIds = (await listFactIds(tx, { types: [vocabCueType] })).sort();
    const current = await settled(tx, material, cueIds);
    if (current) return { value: current };
    const { value, manifest } = await compute(tx, material, cueIds);
    return { value, manifest, material };
  }

  async function read(materialId: string): Promise<VocabCueReading> {
    const id = parseId(materialId);
    const result = await ports.snapshot(async tx => {
      const opened = await openMaterial(tx, id);
      if (opened.kind === 'missing') return invalid(404, '找不到这份材料。');
      if (opened.kind === 'denied') return { value: { kind: 'insufficient', reason: '这份材料仅保存，获准学习后才会统计词汇。', consideredCueIds: [] } satisfies VocabCueReading };
      return refresh(tx, opened.material);
    });
    if (result.manifest && result.material) await publish(result.material, result.value, result.manifest).catch(() => undefined);
    return result.value;
  }

  async function mark(input: Record<string, unknown>): Promise<{ cue: { word: string; state: string; rev: number } | null; reading: VocabCueReading | null }> {
    const requestId = input.requestId;
    if (typeof requestId !== 'string' || !/^[A-Za-z0-9_-]{8,100}$/u.test(requestId)) return invalid(400, '请求标识无效。');
    const watermark = input.deletionWatermark;
    const receipt = await ports.command({
      type: declareVocabCueCommand, id: commandId(stableId('vocab-cue-command', requestId)), input: input as Json,
      ...(typeof watermark === 'string' ? { deletionWatermark: watermark } : {}),
    }).catch(error => {
      if (isFactReadDenied(error)) return invalid(403, '这份材料仅保存，获准学习后才能记录词汇。');
      if (isFactNotFound(error)) return invalid(404, '这份材料或词汇记录不存在。');
      if (error instanceof Error && /revision conflict|already exists/i.test(error.message)) return invalid(409, '这条词汇记录刚在别处更新，请刷新后再试。');
      return invalid(400, error instanceof Error && error.message ? error.message : '词汇标记无效。');
    });
    const written = receipt.wrote[0];
    const { reading, cue } = await ports.snapshot(async tx => {
      const current = written ? await readable(() => createCommandReadContext(tx, ports.purpose).fact<VocabCue>(written.id, { mode: 'following' })) : undefined;
      const value = current && current.type === vocabCueType ? vocabCue(current.value) : undefined;
      const material = value ? await openMaterial(tx, factId(value.materialId)) : { kind: 'missing' as const };
      return {
        cue: value && current ? { word: value.word, state: value.state, rev: current.ref.rev } : null,
        reading: material.kind === 'open' ? await refresh(tx, material.material) : undefined,
      };
    });
    if (reading?.manifest && reading.material) await publish(reading.material, reading.value, reading.manifest).catch(() => undefined);
    return { cue, reading: reading?.value ?? null };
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

  return {
    read, mark, list,
    routes(kit: VocabCueRouteKit) {
      const parseIds = (raw: string | null) => (raw ?? '').split(',').filter(Boolean);
      kit.get('/api/materials/vocab-cues', (_params, url) => list(parseIds(url.searchParams.get('ids'))));
      kit.get('/api/materials/:ulid/reading', ([id]) => ports.reading(id!));
      kit.get('/api/materials/:ulid/vocab-cue', ([id]) => read(id!));
      kit.offline('/api/materials/:ulid/vocab-cue', (input, watermark, [id]) => mark({ ...input, materialId: id, deletionWatermark: watermark }), 201);
    },
  };
}

export type VocabCueHost = ReturnType<typeof openVocabCueHost>;
