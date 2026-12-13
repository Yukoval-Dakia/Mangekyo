import { readdir } from 'node:fs/promises';
import { expect, it } from 'vitest';
import { factId, listFactIds, readEffectiveSlotVersion } from '@mangekyo/kernel/host-api';
import { layeredExtractionDeriver, layeredExtractionSlot } from '@mangekyo/module-capture/views/extraction';
import { captureSourceType, confirmSourceCommand, sourceEnvelope } from '@mangekyo/module-capture/views/source';
import { withLearnerDatabase } from '../../../../kernel/test/learner-database.ts';
import { openStudioTestConfig } from '../../companion/test/fixtures/studio-config.ts';
import { jsonBody, startMockServer, startStudioHttp } from '../../companion/test/fixtures/studio-http.ts';
import { loadStudioTestModules, studioTestCommands } from '../../companion/test/modules.ts';
import { openCarePause } from '../care-pause.ts';
import { stableId, storageRead, studioLearner } from '../identity.ts';
import { openIntake } from '../intake.ts';

type Voice = ReturnType<typeof openIntake>['voice'];
type SavedVoice = NonNullable<Awaited<ReturnType<Voice['confirm']>>>;

function wav(seconds: number) {
  const size = seconds * 32000;
  const bytes = Buffer.alloc(44 + size);
  bytes.write('RIFF', 0);
  bytes.writeUInt32LE(bytes.length - 8, 4);
  bytes.write('WAVEfmt ', 8);
  bytes.writeUInt32LE(16, 16);
  bytes.writeUInt16LE(1, 20);
  bytes.writeUInt16LE(1, 22);
  bytes.writeUInt32LE(16000, 24);
  bytes.writeUInt32LE(32000, 28);
  bytes.writeUInt16LE(2, 32);
  bytes.writeUInt16LE(16, 34);
  bytes.write('data', 36);
  bytes.writeUInt32LE(size, 40);
  return bytes;
}

it('keeps unconfirmed and companion voice out of the original library', () =>
  withLearnerDatabase(studioLearner, async db => {
    const [capture] = await loadStudioTestModules('capture');
    const { send, sendAs } = studioTestCommands(db, [capture], 'voice-command-test', 'storage');
    const id = factId(stableId('voice-proposed'));
    const envelope = {
      kind: 'voice', originals: [], occurredAt: null, recordedAt: null, retentionPolicy: 'retained',
      unit: { kind: 'capture', title: '函数', blocks: [
        { id: 'transcript', parentId: null, body: { kind: 'capture', status: 'known', layer: 'source', text: '我还没想通函数。' } },
      ] },
    };
    for (const flag of [{}, { transcriptConfirmed: false }]) {
      await expect(send(confirmSourceCommand, 'unconfirmed', { id, envelope: { ...envelope, ...flag } })).rejects.toThrow('请先确认');
    }
    const proposal = await sendAs(confirmSourceCommand, 'proposed', {
      id, envelope: { ...envelope, transcriptConfirmed: true },
    }, 'companion');
    expect(proposal).toMatchObject({ state: 'proposed', wrote: [], proposals: [proposal.commandId] });
    await expect(db.snapshot({ learner: studioLearner }, tx => listFactIds(tx, { types: [captureSourceType] }))).resolves.toEqual([]);
  }, { postgres: false }));

it('transcribes to a temporary draft and saves edited voice through the material and receipt routes', { timeout: 25_000 }, () =>
  withLearnerDatabase(studioLearner, async db => {
    let calls = 0;
    const upstream = await startMockServer((req, res) => {
      expect(req.url).toBe('/v1/audio/transcriptions');
      calls++;
      res.end(JSON.stringify({ text: '我的转写草稿' }));
    });
    const authorization = 'Bearer test-voice-route-token';
    const config = openStudioTestConfig('mangekyo-voice-intake-', {
      MANGEKYO_ACCESS_TOKEN: authorization.slice('Bearer '.length),
      MANGEKYO_SPEECH_BASE_URL: upstream.origin + '/v1', MANGEKYO_SPEECH_MODEL: 'whisper-test',
    }, { intake: true });
    const [capture, content, companion] = await loadStudioTestModules('capture', 'content', 'companion');
    const carePause = openCarePause(db, companion);
    const intake = openIntake(db, capture, content);
    const studio = await startStudioHttp(db, { intake, carePause });
    const voicePath = '/api/intake/voice';
    const request = (path: string, input?: object, authorized = true) => {
      const init = input === undefined ? { method: 'GET', headers: {} } : { method: 'POST', ...jsonBody(input) };
      return fetch(studio.origin + path, { ...init, headers: { ...init.headers, ...(authorized ? { authorization } : {}) } });
    };
    const list = async () => ((await (await request('/api/workspace')).json()) as { materials: unknown[] }).materials;
    const recording = wav(0.1);
    const audio = { audio: recording.toString('base64'), mimeType: 'audio/wav' };
    const transcribe = async () => {
      const result = await request(voicePath, audio);
      expect(result.status).toBe(200);
      expect(result.headers.get('cache-control')).toContain('no-store');
      return result.json() as ReturnType<Voice['transcribe']>;
    };
    const open = (id: string) => db.snapshot({ learner: studioLearner }, async tx =>
      sourceEnvelope((await storageRead(tx).fact(factId(id), { mode: 'following' })).value));
    const transcript = '我改过了，函数变化率为什么是负数？';
    const confirmInput = { requestId: 'voice-request', transcript, purposePreset: 'learning' };
    const confirm = (input: object) => request(voicePath + '/confirm', { ...confirmInput, ...input });
    try {
      expect((await request(voicePath + '/confirm', { ...confirmInput, transcriptConfirmed: true }, false)).status).toBe(401);
      const turnOnly = await request('/api/speech/transcribe', { ...audio, purpose: 'voice_source' });
      expect(turnOnly.status).toBe(403);
      await carePause.pause('pause-voice-test');
      const paused = await request(voicePath, audio);
      expect(paused.status).toBe(409);
      expect(await paused.json()).toMatchObject({ code: 'speech_care_paused' });
      expect(calls).toBe(0);
      await carePause.resume();
      const long = wav(60.01).toString('base64');
      expect((await request(voicePath, { ...audio, audio: long, durationSeconds: 1 })).status).toBe(400);
      expect(calls).toBe(0);
      expect(await readdir(config.directory)).toEqual([]);
      const draft = await transcribe();
      expect(draft).toEqual({ audioRef: expect.any(String), transcript: '我的转写草稿' });
      expect(await list()).toEqual([]);
      expect(await readdir(config.directory)).toEqual([]);
      for (const flag of [{}, { transcriptConfirmed: false }]) {
        const denied = await confirm({ audioRef: draft.audioRef, ...flag });
        expect(denied.status).toBe(400);
        expect(await denied.json()).toMatchObject({ error: '请先确认口述转写。' });
      }
      const accepted = { audioRef: draft.audioRef, transcriptConfirmed: true };
      const response = await confirm(accepted);
      expect(response.status).toBe(201);
      const saved = await response.json() as SavedVoice;
      expect(saved).toMatchObject({
        kind: 'voice', fullText: transcript, hasAudio: false, purposePreset: 'learning',
        captureReceipt: { state: 'learning', extractionPending: false },
      });
      const stored = await open(saved.id);
      expect(stored).toMatchObject({ kind: 'voice', transcriptConfirmed: true, originals: [] });
      expect(await readdir(config.directory)).toEqual([]);
      const block = saved.blocks[0]!;
      expect(await list()).toEqual([expect.objectContaining({ id: saved.id, kind: 'voice', blockId: block.id, text: transcript })]);
      const reread = await request(`/api/materials/${saved.id}/reading`);
      expect(await reread.json()).toMatchObject({
        kind: 'voice', blocks: [{ id: block.id, text: transcript }],
        sourceRef: { anchor: { kind: 'block', blockId: block.id } },
      });
      const extraction = await db.snapshot({ learner: studioLearner }, tx => readEffectiveSlotVersion(tx, {
        learner: tx.learner, type: layeredExtractionSlot, key: saved.id,
      }, layeredExtractionDeriver, 'teaching'));
      expect(extraction?.snapshot.outcome).toMatchObject({
        kind: 'value', value: { blocks: [{ id: block.id, body: { text: transcript } }] },
      });
      expect((await request(`/api/materials/${saved.id}/original`)).status).toBe(404);
      expect((await confirm({ ...accepted, retainAudio: true })).status).toBe(410);
      expect(await (await confirm(accepted)).json()).toMatchObject({ id: saved.id });
      expect((await confirm({ ...accepted, transcript: '不应用重试覆盖已确认原件' })).status).toBe(409);

      const retainedDraft = await transcribe();
      const retainedResponse = await confirm({
        audioRef: retainedDraft.audioRef, transcriptConfirmed: true, retainAudio: true, purposePreset: 'save_only',
      });
      expect(retainedResponse.status).toBe(201);
      const retained = await retainedResponse.json() as SavedVoice;
      expect(retained).toMatchObject({ hasAudio: true, captureReceipt: { state: 'saved_only' } });
      expect(await open(retained.id)).toMatchObject({
        retainAudio: true, originals: [{ blobRef: retained.id, mediaType: 'audio/wav', size: recording.length }],
      });
      const download = await request(`/api/materials/${retained.id}/original`);
      expect(download.status).toBe(200);
      expect(Buffer.from(await download.arrayBuffer())).toEqual(recording);
      expect(await readdir(config.directory)).toHaveLength(1);
    } finally {
      await studio.close();
      await upstream.close();
      config.close();
    }
  }, { postgres: false }));
