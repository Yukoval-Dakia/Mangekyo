import * as k from '@mangekyo/kernel/host-api';
import { storagePurpose } from '@mangekyo/module-activity/views/library-values';
import { captureMaterial } from '@mangekyo/module-capture/views/intake-document';
import { captureSourceType } from '@mangekyo/module-capture/views/source';
import { materialType, textMaterial } from '@mangekyo/module-content/views/text-material';
import vocabCue from '@mangekyo/module-learner/facts/vocab-cue';
import * as vc from '@mangekyo/module-learner/views/vocab-cue';
import * as vcv from '@mangekyo/module-learner/views/vocab-cue-values';
import goal from '@mangekyo/module-plan/facts/goal';
import { sourceReading, sourceShelf } from '../knowledge/source-interrogation.ts';
import { vocabularyMaterialIds } from '../knowledge/source-read.ts';
import * as hc from '../core/index.ts';
import { manifestValid, openFact, optionalFact, type FactReader } from './shared.ts';

type Material = { readonly id: string; readonly rev: k.Revision; readonly title: string; readonly text: string };
type OpenedMaterial = { readonly kind: 'open'; readonly material: Material } | { readonly kind: 'denied' } | { readonly kind: 'missing' };
type Refreshed = {
  readonly value: vc.VocabCueReading;
  readonly view: vc.VocabCueReadingView;
  readonly publication?: { manifest: k.Manifest; material: Material; sources: string[] };
};
const allowedMarkFields = new Set(['requestId', 'deletionWatermark', 'word', 'state', 'materialId', 'materialRev', 'offset']);
const sameIds = (left: readonly string[], right: readonly string[]) =>
  left.length === right.length && left.every((id, index) => id === right[index]);

export function openVocabCueHost(
  db: k.Db,
  learner: k.LoadedModule,
  hooks: k.CommandHooks = hc.createStudioCommandHooks(),
  options?: { readonly beforePublish?: () => Promise<void> },
) {
  const vocabCueDeriver = hc.loadedDeriver<vcv.VocabCueSlotKey, vcv.VocabCueGatherData, vc.VocabCueReading>(
    learner, `${vcv.vocabCueDeriver}@1`, vcv.vocabCueSlotType,
  );
  const host = hc.openStudioEndpointHost(db);
  const invalid = (status: number, message: string): never => {
    throw hc.requestError(status, message);
  };
  const readFor = async (tx: k.ReadTransaction) => {
    const allowed = await vocabularyMaterialIds(tx);
    return k.snapshotFactReaders(tx)(hc.purpose, fact => fact.type !== materialType || allowed.has(fact.ref.id));
  };
  async function openMaterial(read: FactReader, materialId: k.FactId): Promise<OpenedMaterial> {
    const fact = await optionalFact(read, materialId).catch(error => {
      if (!k.isFactReadDenied(error)) throw error;
    });
    if (fact === undefined) return { kind: 'denied' };
    if (fact?.type !== vcv.textMaterialType) return { kind: 'missing' };
    return { kind: 'open', material: { id: fact.ref.id, rev: fact.ref.rev, ...vcv.materialText(fact.value) } };
  }
  async function readableCues(tx: k.ReadTransaction, read: FactReader) {
    const cues = [];
    for (const { id, currentRev, data } of await k.readObjectCatalog(tx, {
      types: [vocabCue.type], purpose: hc.purpose, order: 'id',
    })) {
      const value = vocabCue.schema.parse(data);
      const source = await openFact(read, k.factId(value.materialId), { mode: 'pinned', rev: value.materialRev });
      if (source?.type === vcv.textMaterialType) cues.push({ ref: { id, rev: currentRev }, value });
    }
    return cues;
  }
  async function present(read: FactReader, value: vc.VocabCueReading): Promise<vc.VocabCueReadingView> {
    if (value.kind !== 'evidence') return value;
    return {
      ...value,
      words: await Promise.all(
        value.words.map(async word => {
          const source = await openFact(read, k.factId(word.materialId), { mode: 'pinned', rev: word.materialRev });
          const { title, text } = source?.type === vcv.textMaterialType ? vcv.materialText(source.value) : { title: '', text: '' };
          return { ...word, sentence: vc.sentenceAt(text, word.word, word.offset), title };
        }),
      ),
    };
  }
  async function refresh(tx: k.ReadTransaction, materialId: k.FactId): Promise<Refreshed | { readonly denied: true }> {
    const read = await readFor(tx);
    const opened = await openMaterial(read, materialId);
    if (opened.kind === 'missing') return invalid(404, '找不到这份材料。');
    if (opened.kind === 'denied') return { denied: true };
    const { material } = opened;
    const cues = await readableCues(tx, read);
    const cueIds = cues
      .map(({ ref, value }) => `${ref.id}@${ref.rev}:${value.materialId}@${value.materialRev}`).sort();
    const key = vcv.vocabCueSlotKey(material.id, material.rev);
    const last = (await k.readSlotStatus(tx, vcv.vocabCueSlotType, key))?.lastId;
    const row = last ? await k.readEffectiveDerivation(tx, { slotType: vcv.vocabCueSlotType, slotKey: key, id: last }) : undefined;
    if (row && vc.isVocabCueReading(row.value)) {
      const manifest = k.parseManifest(row.manifest);
      if (
        manifest.purpose === hc.purpose &&
        (await manifestValid(tx, manifest, hc.purpose)) &&
        sameIds(row.value.consideredCueIds, cueIds)
      ) {
        return { value: row.value, view: await present(read, row.value) };
      }
    }
    const { manifest, plan } = await k.gatherSnapshot(
      { ...db, snapshot: (_, read) => read(tx) },
      { learner: hc.studioLearner, purpose: hc.purpose },
      ctx => vocabCueDeriver.gather(ctx, { materialId: material.id, materialRev: material.rev, cueIds }),
    );
    if (plan.kind !== 'input') return invalid(503, '词汇证据暂时无法读取，请稍后重试。');
    const outcome = await vocabCueDeriver.derive(plan.data as vcv.VocabCueGatherData);
    if (outcome.kind !== 'value') return invalid(503, '选读统计暂时无法计算。');
    const publication = { manifest, material, sources: cues.map(cue => cue.value.materialId) };
    return { value: outcome.value, view: await present(read, outcome.value), publication };
  }
  async function settle(open: () => Promise<Refreshed | { readonly denied: true }>): Promise<vc.VocabCueReadingView> {
    for (let attempt = 0; attempt < 2; attempt++) {
      const result = await open();
      if ('denied' in result) return { kind: 'insufficient', reason: '这份材料仅保存，获准学习后才会统计词汇。', consideredCueIds: [] };
      if (!result.publication) return result.view;
      const { material, manifest, sources } = result.publication;
      const published = await host
        .lockedTx(async tx => {
          await options?.beforePublish?.();
          return tx.withLearnerWrite(async tick => {
            if (!(await manifestValid(tx, manifest, hc.purpose))) return false;
            const allowed = await vocabularyMaterialIds(tx);
            if (!allowed.has(material.id) || sources.some(id => !allowed.has(id))) return false;
            const key = vcv.vocabCueSlotKey(material.id, material.rev);
            const last = (await k.readSlotStatus(tx, vcv.vocabCueSlotType, key))?.lastId;
            await k.storeSettledValue(
              tx,
              tick,
              {
                slotType: vcv.vocabCueSlotType,
                key,
                id: k.derivationId(hc.stableId('vocab-cue', material.id, String(material.rev), tick)),
                deriver: vcv.vocabCueDeriver,
                scope: { materialId: material.id, materialRev: material.rev },
                value: result.value,
                manifest,
                kind: 'publish' as const,
                previous: last ? k.derivationId(last) : null,
              },
              { async onSlotChanged() {} },
            );
            return true;
          });
        })
        .catch(() => false);
      if (published) return result.view;
    }
    return { kind: 'insufficient', reason: '材料用途刚刚变化，请刷新后再试。', consideredCueIds: [] };
  }
  return {
    read: (materialId: string): Promise<vc.VocabCueReadingView> => {
      if (!hc.ulidExact.test(materialId)) return invalid(400, '材料标识无效。');
      return settle(() => host.snapshot(tx => refresh(tx, k.factId(materialId))));
    },
    mark: async (
      input: Record<string, unknown>,
    ): Promise<{ cue: { word: string; state: string; rev: number } | null; reading: vc.VocabCueReadingView | null }> => {
      if (Object.keys(input).some(field => !allowedMarkFields.has(field))) return invalid(400, '词汇标记包含未知字段。');
      const requestId = hc.clientRequest(input.requestId);
      const commandInput: Record<string, unknown> = { word: input.word, state: input.state };
      for (const field of ['materialId', 'materialRev', 'offset'] as const)
        if (input[field] !== undefined) commandInput[field] = input[field];
      const receipt = await host.boundHandler([learner], hooks)(hc.endpointCommand(
        hc.purpose, vcv.declareVocabCueCommand, hc.stableId('vocab-cue-command', requestId), commandInput as k.Json,
        typeof input.deletionWatermark === 'string' ? input.deletionWatermark : undefined,
      ))
        .catch(error => {
          if (k.isFactReadDenied(error)) return invalid(403, '这份材料仅保存，获准学习后才能记录词汇。');
          if (k.isFactNotFound(error)) return invalid(404, '这份材料或词汇记录不存在。');
          if (error instanceof Error && /revision conflict|already exists/i.test(error.message))
            return invalid(409, '这条词汇记录刚在别处更新，请刷新后再试。');
          return invalid(400, error instanceof Error && error.message ? error.message : '词汇标记无效。');
        });
      const written = receipt.wrote[0];
      const { cue, material } = await host.snapshot(async tx => {
        const read = await readFor(tx);
        const current = written ? await openFact(read, written.id) : undefined;
        const value = current?.type === vocabCue.type ? vocabCue.schema.parse(current.value) : undefined;
        const opened = value ? await openMaterial(read, k.factId(value.materialId)) : { kind: 'missing' as const };
        return {
          cue: value && current ? { word: value.word, state: value.state, rev: current.ref.rev } : null,
          material: opened.kind === 'open' ? opened.material : undefined,
        };
      });
      return { cue, reading: material ? await settle(() => host.snapshot(tx => refresh(tx, k.factId(material.id)))) : null };
    },
    list: (materialIds: readonly string[]) =>
      host.snapshot(async tx => {
        const read = await readFor(tx);
        const cues = await readableCues(tx, read);
        const cuesByMaterial: Record<string, vc.VocabCueReading> = {};
        const ids = materialIds.slice(0, 100).filter(id => hc.ulidExact.test(id)).map(k.factId);
        await read.preloadFollowing(ids);
        for (const raw of new Set(ids)) {
          const opened = await openMaterial(read, raw);
          if (opened.kind === 'open')
            cuesByMaterial[raw] = vc.projectVocabCueReading({ material: opened.material, cues, consideredCueIds: [] });
        }
        return { cues: cuesByMaterial };
      }),
  };
}

export function openLibrary(
  db: k.Db,
  captureModule: k.LoadedModule,
  content: k.LoadedModule,
  plan: k.LoadedModule,
  learner: k.LoadedModule,
  hooks: k.CommandHooks = hc.createStudioCommandHooks(),
) {
  const host = hc.openStudioEndpointHost(db);
  const exec = host.boundHandler([captureModule, content, plan], hooks, undefined, {
    crossModuleWrites: { [captureMaterial]: { create: [materialType] } },
  });
  const write = (type: string, requestId: string, input: k.Json, deletionWatermark?: string) =>
    exec(hc.endpointCommand(storagePurpose, type, hc.stableId('library', requestId), input, deletionWatermark)).catch(error => {
      throw k.mapKernelError(error, { duplicate_command: () => hc.requestError(409, '内容和上次不同，请刷新后重新提交。') });
    });
  return {
    vocabCue: openVocabCueHost(db, learner, hooks),
    reading: (id: string, forCompanion = false) => host.snapshot(tx => sourceReading(tx, id, forCompanion)),
    snapshot: () =>
      host.snapshot(async tx => {
        const read = k.snapshotFactReaders(tx)(storagePurpose, () => true);
        const readValue = (id: string) =>
          read.fact(k.factId(id), { mode: 'following' }).then(
            f => f,
            e => (k.isFactReadDenied(e) ? null : Promise.reject(e)),
          );
        const [materialIds, [latestGoal]] = await Promise.all([
          k.listFactIds(tx, { types: [materialType, captureSourceType], includeRetracted: true, order: 'created_desc' }),
          k.listFactIds(tx, { types: [goal.type], includeRetracted: true, order: 'created_desc', limit: 1 }),
        ]);
        await read.preloadFollowing(materialIds);
        const shelf = await sourceShelf(tx, materialIds);
        const materials = [];
        for (const id of materialIds) {
          const fact = await readValue(id);
          if (!fact) continue;
          const entry = await shelf(fact);
          if (fact.type === materialType) materials.push({ id, ...entry, ...textMaterial(fact.value) });
          else {
            const link = hc.projectLinkSource(fact);
            if (link) {
              materials.push({ ...link, ...entry });
              continue;
            }
            const voice = hc.voiceSource(fact);
            if (!voice) continue;
            const { blocks, teaching, ...material } = hc.projectVoiceSource(fact, voice);
            materials.push({ ...material, ...entry, blockId: blocks[0]?.id });
          }
        }
        const current = latestGoal ? await readValue(latestGoal) : null;
        return { materials, goal: current === null ? null : goal.schema.parse(current.value).text };
      }),
    capture: async (input: { requestId: unknown; title: unknown; text: unknown }, deletionWatermark = '0') => {
      const requestId = hc.endpointRequestId(input);
      const id = k.factId(hc.stableId('text-material', requestId));
      await write(
        captureMaterial,
        requestId,
        {
          id,
          data: {
            ...hc.parseRequest(() => textMaterial(input), '请输入材料标题（最多 240 字）和正文（最多 4000 字）。'),
            savedAt: new Date().toISOString(),
          },
        },
        deletionWatermark,
      );
      return { id };
    },
    setGoal: (input: { requestId: unknown; text: unknown }) => {
      const requestId = hc.endpointRequestId(input);
      return write('activity.setStudyGoal', requestId, {
        id: k.factId(hc.stableId('study-goal', requestId)),
        data: hc.parseRequest(() => goal.schema.parse(input), '请输入最多 4000 字的目标，或留空清除。'),
      });
    },
  };
}
