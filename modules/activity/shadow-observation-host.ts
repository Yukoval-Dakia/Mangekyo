import {
  commandId, createCommandReadContext, factId, isFactNotFound, isFactReadDenied, listFactIds, readable, readEffectReceipt,
  stableId, type CommandId, type CommandReceipt, type Json, type ReadTransaction,
} from '@mangekyo/kernel';
import {
  artifactAudioEffectLabel, artifactAudioResult, assetIdPattern, audioAssetIds, mountedArtifactType, saveShadowObservationCommand,
  shadowObservation, shadowObservationFactId, shadowObservationInput, shadowObservationPurpose, shadowObservationType,
  type ShadowObservationView,
} from './shadow-observation.ts';

export type ShadowObservationPorts = {
  readonly purpose: string;
  readonly snapshot: <T>(run: (tx: ReadTransaction) => Promise<T>) => Promise<T>;
  readonly command: (request: { readonly type: string; readonly id: CommandId; readonly input: Json; readonly deletionWatermark?: string }) => Promise<CommandReceipt>;
  readonly fail: (status: number, message: string) => Error;
};

export type ShadowObservationRouteKit = {
  get(path: string, run: (params: readonly string[], url: { readonly searchParams: URLSearchParams }) => unknown): void;
  offline(path: string, run: (input: Record<string, unknown>, watermark: string, params: readonly string[]) => Promise<unknown>, status?: number): void;
  raw(method: string, path: string, action: (
    req: unknown, res: { writeHead(status: number, headers: Record<string, string>): unknown; end(body: Buffer): unknown },
    params: readonly string[], url: { readonly searchParams: URLSearchParams },
  ) => Promise<void>): void;
};

const ulid = /^[0-9A-HJKMNP-TV-Z]{26}$/;

/**
 * 跟读观察的读取方：观察引用挂载作品的某个版本；示范音字节从效果账本读取，
 * 只对该会话里挂载作品确实引用过的音频块开放。
 */
export function openShadowObservationHost(ports: ShadowObservationPorts) {
  const invalid = (status: number, message: string): never => { throw ports.fail(status, message); };

  async function observations(tx: ReadTransaction, mountId: string): Promise<readonly ShadowObservationView[]> {
    const read = createCommandReadContext(tx, ports.purpose);
    const mount = await readable(() => read.fact(factId(mountId), { mode: 'following' }));
    if (!mount || mount.type !== mountedArtifactType) return [];
    const views: ShadowObservationView[] = [];
    for (const id of await listFactIds(tx, { types: [shadowObservationType] })) {
      const fact = await readable(() => read.fact(id, { mode: 'following' }));
      if (!fact || fact.type !== shadowObservationType) continue;
      const value = shadowObservation(fact.value);
      if (value.mountId === mountId) views.push({ ...value, id: fact.ref.id, rev: fact.ref.rev });
    }
    return views;
  }

  async function save(input: Record<string, unknown>) {
    const requestId = input.requestId;
    if (typeof requestId !== 'string' || !/^[A-Za-z0-9_-]{8,100}$/u.test(requestId)) return invalid(400, '请求标识无效。');
    shadowObservationInput(input);
    const watermark = input.deletionWatermark;
    const receipt = await ports.command({
      type: saveShadowObservationCommand, id: commandId(stableId('shadow-observation-command', requestId)), input: input as Json,
      ...(typeof watermark === 'string' ? { deletionWatermark: watermark } : {}),
    }).catch(error => {
      if (isFactReadDenied(error)) return invalid(403, '这段示范音当前不允许学习使用。');
      if (isFactNotFound(error)) return invalid(404, '这个作品版本已不可打开。');
      if (error instanceof Error && /revision conflict/i.test(error.message)) return invalid(409, '这条观察刚在别处更新，请刷新后再试。');
      return invalid(400, error instanceof Error && error.message ? error.message : '跟读观察无效。');
    });
    const written = receipt.wrote[0] ?? { id: shadowObservationFactId(String(input.mountId), String(input.nodeId)) };
    const observation = await ports.snapshot(async tx => {
      const fact = await readable(() => createCommandReadContext(tx, ports.purpose).fact(factId(written.id), { mode: 'following' }));
      return fact && fact.type === shadowObservationType ? { ...shadowObservation(fact.value), id: fact.ref.id, rev: fact.ref.rev } : null;
    });
    return { observation };
  }

  async function asset(sessionId: string, assetId: string) {
    return ports.snapshot(async tx => {
      const read = createCommandReadContext(tx, ports.purpose);
      for (const id of await listFactIds(tx, { types: [mountedArtifactType] })) {
        const mount = await readable(() => read.fact(id, { mode: 'following' }));
        const value = mount?.value as { readonly sessionId?: string; readonly view?: unknown } | undefined;
        if (value?.sessionId !== sessionId || !audioAssetIds(value.view).has(assetId)) continue;
        const row = await readEffectReceipt(tx, { ownerKind: 'session', ownerId: sessionId, stepKey: assetId, label: artifactAudioEffectLabel });
        return row?.state === 'done' ? artifactAudioResult(row.result) : undefined;
      }
      return undefined;
    });
  }

  return {
    observations,
    save,
    routes(kit: ShadowObservationRouteKit) {
      kit.get('/api/activities/shadow-observations', (_params, url) => {
        const mountId = url.searchParams.get('mountId') ?? '';
        return ulid.test(mountId) ? ports.snapshot(tx => observations(tx, mountId)) : invalid(400, '作品挂载标识无效。');
      });
      kit.offline('/api/activities/shadow-observations', (input, watermark) => save({ ...input, deletionWatermark: watermark }), 201);
      kit.raw('GET', '/api/artifacts/assets/:seg', async (_req, res, [id], url) => {
        const sessionId = url.searchParams.get('session') ?? '';
        if (!id || !assetIdPattern.test(id) || !ulid.test(sessionId)) { invalid(400, '示范音引用无效。'); return; }
        const audio = await asset(sessionId, id);
        if (!audio) { invalid(404, '示范音暂不可读取。'); return; }
        const bytes = Buffer.from(audio.data, 'base64');
        res.writeHead(200, { 'Content-Type': audio.mediaType, 'Content-Length': String(bytes.length), 'Cache-Control': 'private, no-store' });
        res.end(bytes);
      });
    },
  };
}

export type ShadowObservationHost = ReturnType<typeof openShadowObservationHost>;
