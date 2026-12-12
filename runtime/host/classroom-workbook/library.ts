import { gatherSnapshot } from '@mangekyo/kernel/host-api';
import * as k from '@mangekyo/kernel/host-api';
import { storagePurpose } from '@mangekyo/module-activity/views/library-values';
import type { LoadedModule } from '@mangekyo/kernel/host-api';
import { captureMaterial } from '@mangekyo/module-capture/views/intake-document';
import { materialType, textMaterial } from '@mangekyo/module-content/views/text-material';
import * as vc from '@mangekyo/module-learner/views/vocab-cue';
import * as vcv from '@mangekyo/module-learner/views/vocab-cue-values';
import { goalType, setStudyGoal, studyGoal } from '@mangekyo/module-plan/views/goal-values';
import * as hc from '../core/index.ts';
import { grantsPurpose, manifestValid, openFact, scanTypedFacts } from './shared.ts';

type Material = { readonly id: string; readonly rev: k.Revision; readonly title: string; readonly text: string };
type OpenedMaterial = { readonly kind: 'open'; readonly material: Material } | { readonly kind: 'denied' } | { readonly kind: 'missing' };
type Refreshed = {
  readonly value: vc.VocabCueReading;
  readonly view: vc.VocabCueReadingView;
  readonly manifest?: k.Manifest;
  readonly material?: Material;
};
const allowedMarkFields = new Set(['requestId', 'deletionWatermark', 'word', 'state', 'materialId', 'materialRev', 'offset']);
const sameIds = (left: readonly string[], right: readonly string[]) =>
  left.length === right.length && left.every((id, index) => id === right[index]);
const cueSignature = ({ ref, value }: vcv.VocabCueEvidence) =>
  `${ref.id}@${ref.rev}:${vcv.vocabCue(value).materialId}@${vcv.vocabCue(value).materialRev}`;

export function openVocabCueHost(
  db: k.Db,
  learner: LoadedModule,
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
  const readFor = (tx: k.ReadTransaction) => k.createCommandReadContext(tx, hc.purpose);
  async function openMaterial(tx: k.ReadTransaction, materialId: k.FactId): Promise<OpenedMaterial> {
    const fact = await readFor(tx)
      .fact(materialId, { mode: 'following' })
      .catch(error => {
        if (k.isFactNotFound(error)) return undefined;
        if (k.isFactReadDenied(error)) return null;
        throw error;
      });
    if (fact === undefined || (fact !== null && fact.type !== vcv.textMaterialType)) return { kind: 'missing' };
    if (fact === null) return { kind: 'denied' };
    return { kind: 'open', material: { id: fact.ref.id, rev: fact.ref.rev, ...vcv.materialText(fact.value) } };
  }
  async function readableCues(tx: k.ReadTransaction): Promise<vcv.VocabCueEvidence[]> {
    const read = readFor(tx);
    const cues: vcv.VocabCueEvidence[] = [];
    for await (const cue of scanTypedFacts(tx, read, vcv.vocabCueType)) {
      const value = vcv.vocabCue(cue.value);
      const source = await openFact(read, k.factId(value.materialId), { mode: 'pinned', rev: value.materialRev });
      if (source?.type === vcv.textMaterialType) cues.push({ ref: cue.ref, value });
    }
    return cues;
  }
  async function present(tx: k.ReadTransaction, value: vc.VocabCueReading): Promise<vc.VocabCueReadingView> {
    if (value.kind !== 'evidence') return value;
    const read = readFor(tx);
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
  async function refresh(tx: k.ReadTransaction, material: Material): Promise<Refreshed> {
    const cueIds = (await readableCues(tx)).map(cueSignature).sort();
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
        return { value: row.value, view: await present(tx, row.value) };
      }
    }
    const { manifest, plan } = await gatherSnapshot(
      { ...db, snapshot: (_, read) => read(tx) },
      { learner: hc.studioLearner, purpose: hc.purpose },
      ctx => vocabCueDeriver.gather(ctx, { materialId: material.id, materialRev: material.rev, cueIds }),
    );
    if (plan.kind !== 'input') return invalid(503, '词汇证据暂时无法读取，请稍后重试。');
    const outcome = await vocabCueDeriver.derive(plan.data as vcv.VocabCueGatherData);
    if (outcome.kind !== 'value') return invalid(503, '选读统计暂时无法计算。');
    return { value: outcome.value, view: await present(tx, outcome.value), manifest, material };
  }
  async function settle(open: () => Promise<Refreshed | { readonly denied: true }>): Promise<vc.VocabCueReadingView> {
    for (let attempt = 0; attempt < 2; attempt++) {
      const result = await open();
      if ('denied' in result) return { kind: 'insufficient', reason: '这份材料仅保存，获准学习后才会统计词汇。', consideredCueIds: [] };
      if (!result.manifest || !result.material) return result.view;
      const { material, value, manifest } = result;
      const published = await host
        .lockedTx(async tx => {
          await options?.beforePublish?.();
          return tx.withLearnerWrite(async tick => {
            if (!(await manifestValid(tx, manifest, hc.purpose))) return false;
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
                value,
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
      return settle(() =>
        host.snapshot(async tx => {
          const opened = await openMaterial(tx, k.factId(materialId));
          if (opened.kind === 'missing') return invalid(404, '找不到这份材料。');
          return opened.kind === 'denied' ? { denied: true as const } : refresh(tx, opened.material);
        }),
      );
    },
    mark: async (
      input: Record<string, unknown>,
    ): Promise<{ cue: { word: string; state: string; rev: number } | null; reading: vc.VocabCueReadingView | null }> => {
      if (Object.keys(input).some(field => !allowedMarkFields.has(field))) return invalid(400, '词汇标记包含未知字段。');
      if (typeof input.requestId !== 'string' || !/^[A-Za-z0-9_-]{8,100}$/u.test(input.requestId)) return invalid(400, '请求标识无效。');
      const commandInput: Record<string, unknown> = { word: input.word, state: input.state };
      for (const field of ['materialId', 'materialRev', 'offset'] as const)
        if (input[field] !== undefined) commandInput[field] = input[field];
      const receipt = await host
        .boundHandler(
          [learner],
          hooks,
        )({
          purpose: hc.purpose,
          type: vcv.declareVocabCueCommand,
          id: k.commandId(hc.stableId('vocab-cue-command', input.requestId)),
          input: commandInput as k.Json,
          ...(typeof input.deletionWatermark === 'string' ? { deletionWatermark: input.deletionWatermark } : {}),
        })
        .catch(error => {
          if (k.isFactReadDenied(error)) return invalid(403, '这份材料仅保存，获准学习后才能记录词汇。');
          if (k.isFactNotFound(error)) return invalid(404, '这份材料或词汇记录不存在。');
          if (error instanceof Error && /revision conflict|already exists/i.test(error.message))
            return invalid(409, '这条词汇记录刚在别处更新，请刷新后再试。');
          return invalid(400, error instanceof Error && error.message ? error.message : '词汇标记无效。');
        });
      const written = receipt.wrote[0];
      const { cue, material } = await host.snapshot(async tx => {
        const current = written ? await openFact(readFor(tx), written.id) : undefined;
        const value = current?.type === vcv.vocabCueType ? vcv.vocabCue(current.value) : undefined;
        const opened = value ? await openMaterial(tx, k.factId(value.materialId)) : { kind: 'missing' as const };
        return {
          cue: value && current ? { word: value.word, state: value.state, rev: current.ref.rev } : null,
          material: opened.kind === 'open' ? opened.material : undefined,
        };
      });
      return { cue, reading: material ? await settle(() => host.snapshot(tx => refresh(tx, material))) : null };
    },
    list: (materialIds: readonly string[]) =>
      host.snapshot(async tx => {
        const cues = await readableCues(tx);
        const cuesByMaterial: Record<string, vc.VocabCueReading> = {};
        for (const raw of materialIds.slice(0, 100)) {
          if (!hc.ulidExact.test(raw)) continue;
          const opened = await openMaterial(tx, k.factId(raw));
          if (opened.kind === 'open')
            cuesByMaterial[raw] = vc.projectVocabCueReading({ material: opened.material, cues, consideredCueIds: [] });
        }
        return { cues: cuesByMaterial };
      }),
  };
}

export function openLibrary(
  db: k.Db,
  captureModule: LoadedModule,
  content: LoadedModule,
  plan: LoadedModule,
  learner: LoadedModule,
  hooks: k.CommandHooks = hc.createStudioCommandHooks(),
) {
  const host = hc.openStudioEndpointHost(db);
  const exec = host.boundHandler([captureModule, content, plan], hooks, undefined, {
    crossModuleWrites: { [captureMaterial]: { create: [materialType] } },
  });
  const write = (type: string, requestId: string, input: k.Json, deletionWatermark?: string) =>
    exec(hc.endpointCommand(storagePurpose, type, hc.stableId('library', requestId), input, deletionWatermark)).catch(error => {
      throw k.mapKernelError(error, { duplicate_command: () => hc.requestError(409, '同一个请求标识已经用于不同内容。') });
    });
  return {
    vocabCue: openVocabCueHost(db, learner, hooks),
    reading: async (id: string) => {
      const material = await host.snapshot(tx => hc.readMaterialText(tx, id));
      if (!material) throw hc.requestError(404, '找不到这份材料。');
      return material;
    },
    snapshot: () =>
      host.snapshot(async tx => {
        const read = host.read(tx, storagePurpose);
        const readValue = (id: string) =>
          read.fact(k.factId(id), { mode: 'following' }).then(
            f => ({ value: f.value, learningUse: grantsPurpose(f.purpose, 'teaching') }),
            e => (k.isFactReadDenied(e) ? null : Promise.reject(e)),
          );
        const [materialIds, [latestGoal]] = await Promise.all([
          k.listFactIds(tx, { types: [materialType], includeRetracted: true, order: 'created_desc' }),
          k.listFactIds(tx, { types: [goalType], includeRetracted: true, order: 'created_desc', limit: 1 }),
        ]);
        const materials = [];
        for (const id of materialIds) {
          const fact = await readValue(id);
          if (fact !== null) materials.push({ id, learningUse: fact.learningUse, ...textMaterial(fact.value) });
        }
        const goal = latestGoal ? await readValue(latestGoal) : null;
        return { materials, goal: goal === null ? null : studyGoal(goal.value).text };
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
      return write(setStudyGoal, requestId, {
        id: k.factId(hc.stableId('study-goal', requestId)),
        data: hc.parseRequest(() => studyGoal(input), '请输入最多 4000 字的目标，或留空清除。'),
      });
    },
  };
}
