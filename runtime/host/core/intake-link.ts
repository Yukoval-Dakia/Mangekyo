import {
  factId, isKernelErrorKind, isRecord, type CommandHooks, type Db, type FactSnapshot, type LoadedModule,
} from '@mangekyo/kernel/host-api';
import { intakePurpose } from '@mangekyo/module-capture/views/intake-document';
import { prepareIntakeLink } from '@mangekyo/module-capture/views/intake-operations';
import { captureSourceCommand, captureSourceType, sourceEnvelope } from '@mangekyo/module-capture/views/source';
import { RequestError, studioHost, submittedWatermark } from './identity.ts';
import { readIntakeValue } from './intake-http.ts';
import { digest, intakeCaptureId, type openIntakeLifecycle } from './intake-lifecycle.ts';
import type { IntakeUpload } from './intake.ts';
import { grantsPurpose } from './read-support.ts';

export function projectLinkSource(fact: FactSnapshot) {
  if (fact.type !== captureSourceType || !isRecord(fact.value) || fact.value.kind !== 'url') return null;
  const source = sourceEnvelope(fact.value);
  const teaching = grantsPurpose(fact.purpose, 'teaching');
  return {
    id: fact.ref.id, revision: fact.ref.rev, title: source.unit.title, kind: 'url' as const, text: source.url!,
    purposePreset: teaching ? 'learning' as const : fact.purpose.includes('turn-only') ? 'turn_only' as const : 'save_only' as const,
    ...(source.recordedAt ? { savedAt: source.recordedAt } : {}),
  };
}

export function openIntakeLink(db: Db, capture: LoadedModule, hooks: CommandHooks, lifecycle: ReturnType<typeof openIntakeLifecycle>) {
  const host = studioHost(db);
  const write = host.boundHandler([capture], hooks);
  async function metadata(id: string, watermark?: string) {
    return host.snapshot(async tx => {
      const key = factId(id);
      if (watermark !== undefined) await lifecycle.checkCapture(tx, key, watermark);
      const fact = await host.readOrNull(tx, intakePurpose, key, { mode: 'following' });
      if (!fact) return null;
      const link = projectLinkSource(fact);
      if (!link) return null;
      const bytes = Buffer.from(link.text);
      return {
        ...link,
        captureReceipt: link.purposePreset === 'save_only'
          ? { state: 'saved_only' as const, canUpgradeToLearning: !link.title.startsWith('【考后封存】') } : undefined,
        teaching: link.purposePreset === 'learning', fullText: null, characterCount: 0, truncated: false,
        original: { name: '公开链接.uri', mediaType: 'text/uri-list', size: bytes.length, sha256: digest(bytes) },
        pageCount: null, intakeStatus: 'ready', corrected: false, canRetryVision: false,
        extraction: {
          status: 'ok', method: 'learner', text: '', error: null, warnings: [], pages: null, truncated: false, characterCount: 0,
        },
      };
    });
  }
  async function save(input: IntakeUpload) {
    const deletionWatermark = submittedWatermark(input);
    const { command, requestId, url, title, purposePreset } = readIntakeValue(() =>
      prepareIntakeLink(input, new Date().toISOString()));
    const { id } = command;
    const conflict = () => new RequestError(409, '链接、标题或用途与上次不同，请重新交入。');
    const replay = async () => {
      const saved = await metadata(id, deletionWatermark);
      if (saved && (saved.text !== url || saved.title !== title || saved.purposePreset !== purposePreset)) throw conflict();
      return saved;
    };
    const prior = await replay();
    if (prior) return prior;
    input.signal?.throwIfAborted();
    try {
      await write({
        id: intakeCaptureId(requestId), type: captureSourceCommand, purpose: intakePurpose, deletionWatermark,
        input: command,
      });
    } catch (error) {
      if (!isKernelErrorKind(error, 'duplicate_command')) throw error;
    }
    const saved = await replay();
    if (!saved) throw conflict();
    return saved;
  }
  return { metadata, save };
}
