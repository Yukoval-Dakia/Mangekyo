import { randomUUID } from 'node:crypto';
import {
  assertSpeechAvailable, decodeVoiceRecording, transcribeVoiceRecording,
} from '@mangekyo/executor-llm-transport/speech';
import {
  commandId, createSettledDerivation, factId, isKernelErrorKind, readEffectiveSlotVersion,
  type CommandHooks, type Db, type FactId, type FactSnapshot, type Json, type LoadedModule, type ReadTransaction,
} from '@mangekyo/kernel/host-api';
import {
  layeredExtractionDeriver, layeredExtractionSlot, mayExtract, voiceTranscriptionRequest, voiceTranscriptionResult,
  type LayeredExtractionValue,
} from '@mangekyo/module-capture/views/extraction';
import { intakePurpose } from '@mangekyo/module-capture/views/intake-document';
import { confirmSourceCommand } from '@mangekyo/module-capture/views/source';
import { readCarePauseStatus } from './care-pause.ts';
import { projectReceipt, voiceReceiptDocument } from './capture-receipt.ts';
import {
  clientRequest, loadedCommandSchema, loadedDeriver, parseRequest, RequestError, stableId, studioHost, submittedWatermark,
} from './identity.ts';
import { digest, openIntakeLifecycle, openIntakeObjects } from './intake-lifecycle.ts';
import { projectVoiceSource, voiceSource } from './intake-voice-source.ts';

const recordingTtl = 5 * 60_000;
const maxRecordings = 16;
const audioRefFormat = /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/;
type Recording = {
  readonly bytes: Buffer;
  readonly watermark: string;
  readonly recordedAt: string;
  readonly timer: ReturnType<typeof setTimeout>;
  ready: boolean;
  confirming: boolean;
};

const speechError = (status: number, message: string, code: string) => new RequestError(status, message, code);
const expired = () => new RequestError(410, '这段录音已过期或已收下，请重新录制。', 'voice_recording_expired');

function audioMetadata(value: unknown) {
  const row = value as { name?: unknown; mediaType?: unknown; size?: unknown; sha256?: unknown } | null;
  if (row?.mediaType !== 'audio/wav' || typeof row.name !== 'string' || typeof row.size !== 'number' ||
      typeof row.sha256 !== 'string' || !Number.isSafeInteger(row.size) || row.size <= 0 || !/^[0-9a-f]{64}$/.test(row.sha256)) {
    throw new RequestError(404, '录音原件暂不可读取。');
  }
  return { name: row.name, mediaType: row.mediaType, size: row.size, sha256: row.sha256 };
}

export function openIntakeVoice(db: Db, capture: LoadedModule, hooks: CommandHooks) {
  const host = studioHost(db);
  const objects = openIntakeObjects(db, { decode: audioMetadata });
  const lifecycle = openIntakeLifecycle(db, objects.erase);
  const readPause = () => host.snapshot(async tx => (await readCarePauseStatus(tx)).active);
  const recordings = new Map<string, Recording>();
  const release = (ref: string) => {
    clearTimeout(recordings.get(ref)?.timer);
    recordings.delete(ref);
  };
  const checkCapture = (id: FactId, watermark: string) => host.snapshot(tx => lifecycle.checkCapture(tx, id, watermark));
  const readVoice = async (tx: ReadTransaction, id: FactId) => {
    const fact = await host.readOrNull(tx, intakePurpose, id, { mode: 'following' });
    const source = fact && voiceSource(fact);
    return fact && source ? { fact, source } : null;
  };

  async function metadata(id: FactId) {
    return host.snapshot(async tx => {
      const row = await readVoice(tx, id);
      if (!row) return null;
      const { fact, source } = row;
      const voice = projectVoiceSource(fact, source);
      const slot = { learner: tx.learner, type: layeredExtractionSlot, key: id };
      const layer = voice.teaching &&
        await readEffectiveSlotVersion<LayeredExtractionValue>(tx, slot, layeredExtractionDeriver, 'teaching');
      const pending = voice.teaching && (!layer || layer.snapshot.outcome.kind !== 'value');
      const document = voiceReceiptDocument(fact, source, pending);
      const { extraction, original } = document;
      const { receipt } = await projectReceipt(tx, document, voice.teaching, id);
      return {
        ...voice, extraction, original, captureReceipt: receipt,
        fullText: voice.text, characterCount: voice.text.length, truncated: false, pageCount: null,
        hasAudio: source.originals.length > 0, corrected: false, canRetryVision: false,
        intakeStatus: pending ? 'queued' as const : 'ready' as const,
      };
    });
  }

  async function settleExtraction(fact: FactSnapshot) {
    if (!mayExtract(fact)) return;
    const deriver = loadedDeriver<{
      target: { id: FactId; rev: number }; accessEpoch: string; modelMethod: string;
    }, Json, LayeredExtractionValue>(capture, `${layeredExtractionDeriver}@capture-visual-v1`, layeredExtractionSlot);
    const settle = createSettledDerivation(db, { learner: host.scope.learner, purpose: 'teaching' }, deriver);
    await settle(fact.ref.id, {
      target: { id: fact.ref.id, rev: fact.ref.rev }, accessEpoch: fact.accessEpoch, modelMethod: 'confirmed-voice-v1',
    }, value => value.basis.target.rev === fact.ref.rev);
  }

  return {
    metadata,
    async original(id: FactId) {
      const row = await host.snapshot(tx => readVoice(tx, id));
      if (!row) return null;
      const original = row.source.originals[0];
      if (!original || original.blobRef !== id) throw new RequestError(404, '这份口述只保存了文字。');
      return { original, bytes: await objects.read(id, original) };
    },
    async transcribe(input: Record<string, unknown>, signal: AbortSignal) {
      await assertSpeechAvailable(readPause, speechError);
      const bytes = decodeVoiceRecording(input, speechError);
      const watermark = submittedWatermark(input);
      const audioRef = randomUUID();
      const id = factId(stableId('voice-source', audioRef));
      await checkCapture(id, watermark);
      signal.throwIfAborted();
      if (recordings.size >= maxRecordings) throw new RequestError(429, '待确认的录音过多，请稍后再试。');
      const timer = setTimeout(() => release(audioRef), recordingTtl);
      timer.unref();
      const recording = { bytes, timer, watermark, recordedAt: new Date().toISOString(), ready: false, confirming: false };
      recordings.set(audioRef, recording);
      try {
        const request = voiceTranscriptionRequest(audioRef);
        const transcript = await transcribeVoiceRecording(bytes, signal, readPause, speechError);
        signal.throwIfAborted();
        await checkCapture(id, watermark);
        const outcome = voiceTranscriptionResult(request, [{ request, state: 'done', result: { version: request.stepKey, transcript } }]);
        if (outcome.kind !== 'value') throw new RequestError(502, '没有识别到文字，请重新录制。', 'speech_failed');
        recording.ready = true;
        return { audioRef, transcript: outcome.value };
      } finally {
        if (!recording.ready) release(audioRef);
      }
    },
    async confirm(input: Record<string, unknown>, signal: AbortSignal) {
      const watermark = submittedWatermark(input);
      const { audioRef, transcriptConfirmed } = input;
      if (audioRef !== undefined && (typeof audioRef !== 'string' || !audioRefFormat.test(audioRef))) throw expired();
      const id = factId(stableId('voice-source', audioRef ?? clientRequest(input.requestId)));
      const text = typeof input.transcript === 'string' ? input.transcript.trim().toWellFormed() : '';
      const title = text.slice(0, 60).toWellFormed() || '口述';
      const retainAudio = input.retainAudio === true;
      if (input.purposePreset !== undefined && input.purposePreset !== 'save_only' && input.purposePreset !== 'learning') {
        throw new RequestError(400, '口述原件请选择仅保存或学习使用。');
      }
      const purpose = input.purposePreset === 'learning' ? ['storage', 'learning', 'teaching'] : ['storage'];
      const envelope = {
        kind: 'voice', retentionPolicy: 'retained', occurredAt: null, recordedAt: null as string | null,
        transcriptConfirmed: transcriptConfirmed === true,
        unit: { kind: 'capture', title, blocks: [{
          id: stableId('voice-transcript', id), parentId: null, body: { kind: 'capture', layer: 'source', status: 'known', text },
        }] },
        originals: [] as NonNullable<ReturnType<typeof voiceSource>>['originals'],
      };
      parseRequest(() => loadedCommandSchema(capture, confirmSourceCommand).schema.parse({ id, purpose, envelope }));
      if (text.length > 4000) throw new RequestError(400, '口述转写最多保存 4000 字。');
      if (retainAudio && !audioRef) throw new RequestError(400, '保存录音需要当前录音句柄。');
      await checkCapture(id, watermark);
      const recording = audioRef ? recordings.get(audioRef) : undefined;
      if (recording && (!recording.ready || recording.confirming || recording.watermark !== watermark)) throw expired();
      if (recording) recording.confirming = true;
      let saved = false;
      try {
        const prior = await host.snapshot(tx => readVoice(tx, id));
        if (audioRef && !recording && !prior) throw expired();
        envelope.recordedAt = recording?.recordedAt ?? prior?.source.recordedAt ?? null;
        const original = retainAudio && (recording ? {
          blobRef: id, name: '口述录音.wav', mediaType: 'audio/wav', size: recording.bytes.length, sha256: digest(recording.bytes),
        } : prior?.source.originals[0]);
        if (retainAudio && !original) throw expired();
        if (original) envelope.originals = [original];

        const save = (install?: () => Promise<void>) => {
          signal.throwIfAborted();
          const bound = host.boundHandler([capture], install ? {
            ...hooks,
            async onFactsChanged(tx, tick, changes) {
              await install();
              await hooks.onFactsChanged(tx, tick, changes);
            },
          } : hooks);
          return bound({
            type: confirmSourceCommand, id: commandId(stableId('confirm-voice', id)),
            purpose: intakePurpose, deletionWatermark: watermark,
            input: { id, purpose, envelope: { ...envelope, ...(retainAudio ? { retainAudio: true } : {}) } },
          });
        };
        if (original && recording) {
          await objects.withOriginal(id, recording.bytes, original, (_path, install) => save(install));
        } else await save();
        saved = true;
      } catch (error) {
        if (isKernelErrorKind(error, 'duplicate_command')) throw new RequestError(409, '这段口述已按另一份内容保存。');
        throw error;
      } finally {
        if (saved && audioRef) release(audioRef);
        else if (recording) recording.confirming = false;
      }
      const row = await host.snapshot(tx => readVoice(tx, id));
      if (!row) throw new RequestError(404, '这份口述原件已不可读取。');
      await settleExtraction(row.fact);
      return metadata(id);
    },
  };
}
