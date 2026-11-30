import {
  commandId, createCommandReadContext, factId, isFactNotFound, isFactReadDenied, listFactIds, readable,
  stableId, type CommandId, type CommandReceipt, type Json, type ReadTransaction,
} from '@mangekyo/kernel';
import {
  audioAssetIds, findAudioAsset, mountedArtifactType,
  saveShadowObservationCommand, shadowObservation, shadowObservationFactId, shadowObservationInput, shadowObservationType,
  type ArtifactAudio, type ShadowObservationView,
} from './shadow-observation.ts';

export type ShadowObservationPorts = {
  readonly purpose: string;
  readonly snapshot: <T>(run: (tx: ReadTransaction) => Promise<T>) => Promise<T>;
  readonly command: (request: { readonly type: string; readonly id: CommandId; readonly input: Json; readonly deletionWatermark?: string }) => Promise<CommandReceipt>;
  readonly fail: (status: number, message: string) => Error;
  /**
   * 完整挂载依据复核：教学回合、状态、挂载清单与当前发送授权（与标准作品读取同一套）。
   * 依据不可用时返回 null；上游材料撤权后这里必须与作品读取一起失败关闭。
   */
  readonly basis: (tx: ReadTransaction, mountId: string) => Promise<{ readonly view: unknown; readonly assets: readonly string[] } | null>;
  /** 效果账本字节由运行宿主提供；这里只做形状校验，完成态与字节有效性由宿主闸门保证。 */
  readonly effect: (tx: ReadTransaction, sessionId: string, assetId: string) => Promise<ArtifactAudio | undefined>;
};

/**
 * 跟读观察与示范音的读取方：事实只引用作品挂载的版本与音频块，示范原句在读取时从挂载实时提取。
 * 读取与保存都先复核挂载的完整依据；HTTP 编排与效果账本由运行宿主承接，不在这里（PRD §5）。
 */
export function openShadowObservationHost(ports: ShadowObservationPorts) {
  const invalid = (status: number, message: string): never => { throw ports.fail(status, message); };

  async function observations(tx: ReadTransaction, mountId: string): Promise<readonly ShadowObservationView[]> {
    const basis = await ports.basis(tx, mountId);
    if (!basis) return [];
    const read = createCommandReadContext(tx, ports.purpose);
    const views: ShadowObservationView[] = [];
    for (const id of await listFactIds(tx, { types: [shadowObservationType] })) {
      const fact = await readable(() => read.fact(id, { mode: 'following' }));
      if (!fact || fact.type !== shadowObservationType) continue;
      const value = shadowObservation(fact.value);
      if (value.mountId !== mountId) continue;
      const node = findAudioAsset(basis.view, value.nodeId);
      views.push({ ...value, id: fact.ref.id, rev: fact.ref.rev, ...(node ? { assetId: node.assetId, sentence: node.label } : {}) });
    }
    return views;
  }

  async function save(input: Record<string, unknown>) {
    const requestId = input.requestId;
    if (typeof requestId !== 'string' || !/^[A-Za-z0-9_-]{8,100}$/u.test(requestId)) return invalid(400, '请求标识无效。');
    let parsed;
    try {
      parsed = shadowObservationInput(input);
    } catch (error) {
      return invalid(400, error instanceof Error && error.message ? error.message : '跟读观察无效。');
    }
    const watermark = input.deletionWatermark;
    const basis = await ports.snapshot(async tx => ports.basis(tx, parsed.mountId));
    if (!basis) return invalid(403, '这段示范音当前不允许学习使用。');
    const receipt = await ports.command({
      type: saveShadowObservationCommand, id: commandId(stableId('shadow-observation-command', requestId)), input: parsed as Json,
      ...(typeof watermark === 'string' ? { deletionWatermark: watermark } : {}),
    }).catch(error => {
      if (isFactReadDenied(error)) return invalid(403, '这段示范音当前不允许学习使用。');
      if (isFactNotFound(error)) return invalid(404, '这个作品版本已不可打开。');
      if (error instanceof Error && /revision conflict/i.test(error.message)) return invalid(409, '这条观察刚在别处更新，请刷新后再试。');
      if (error instanceof Error && 'status' in error && typeof error.status === 'number') throw error;
      return invalid(400, error instanceof Error && error.message ? error.message : '跟读观察无效。');
    });
    const written = receipt.wrote[0] ?? { id: shadowObservationFactId(parsed.mountId, parsed.nodeId) };
    const observation = await ports.snapshot(async tx => {
      const fact = await readable(() => createCommandReadContext(tx, ports.purpose).fact(factId(written.id), { mode: 'following' }));
      if (!fact || fact.type !== shadowObservationType) return null;
      const value = shadowObservation(fact.value);
      const node = findAudioAsset(basis.view, value.nodeId);
      return { ...value, id: fact.ref.id, rev: fact.ref.rev, ...(node ? { assetId: node.assetId, sentence: node.label } : {}) };
    });
    return { observation };
  }

  /** 示范音字节只对该会话里挂载作品确实引用过、且依据仍然成立的音频块开放。 */
  async function assetBytes(tx: ReadTransaction, sessionId: string, assetId: string) {
    const read = createCommandReadContext(tx, ports.purpose);
    for (const id of await listFactIds(tx, { types: [mountedArtifactType] })) {
      const mount = await readable(() => read.fact(id, { mode: 'following' }));
      if (!mount || mount.type !== mountedArtifactType) continue;
      const value = mount.value as { readonly sessionId?: string; readonly view?: unknown };
      if (value.sessionId !== sessionId || !audioAssetIds(value.view).has(assetId)) continue;
      const basis = await ports.basis(tx, String(id));
      if (!basis || !basis.assets.includes(assetId)) return undefined;
      return ports.effect(tx, sessionId, assetId);
    }
    return undefined;
  }

  return { observations, save, asset: (sessionId: string, assetId: string) => ports.snapshot(tx => assetBytes(tx, sessionId, assetId)) };
}

export type ShadowObservationHost = ReturnType<typeof openShadowObservationHost>;
