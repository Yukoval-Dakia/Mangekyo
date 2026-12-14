import { createRequire } from 'node:module';
import { join } from 'node:path';
import { expect, it } from 'vitest';
import { createCommandReadContext, factId } from '@mangekyo/kernel/host-api';
import { createPgliteDb } from '../../../../kernel/src/db/pglite.ts';
import { applyKernelSchema } from '../../../../kernel/src/schema.ts';
import { acknowledgeStartedWork, relayPending } from '../../../../kernel/src/work/index.ts';
import { recordCompletedEffect } from '../../../../kernel/src/work/effects.ts';
import { responseFrame } from '../../../../executors/teaching/test/chat.ts';
import { confirmedTeachingMethod, stableId, studioLearner } from '../../core/identity.ts';
import { openIntake, type IntakeMetadata } from '../../core/intake.ts';
import { intakeIdFor } from '../../core/intake-lifecycle.ts';
import { attachmentCurrent } from '../../core/reading.ts';
import { studyTurn } from '@mangekyo/module-activity/views/turn-values';
import { openStudio } from '../sessions.ts';
import { prepareSessionEvents } from '../stream.ts';
import { teach } from '../teach.ts';
import { openWorkspaceAccess } from '../workspace-access.ts';
import { loadStudioTestModules } from './modules.ts';
import { intakePng, startMockServer, startStudioHttp, studioJsonApi, uploadForm } from './fixtures/studio-http.ts';
import { openStudioTestConfig } from './fixtures/studio-config.ts';

it('upgrades retained originals once and protects private annotations and one-turn excerpts', { timeout: 30_000 }, async () => {
  const config = openStudioTestConfig('intake-learning-', {}, { intake: true });
  const { PGlite } = createRequire(new URL('../../../../kernel/package.json', import.meta.url))('@electric-sql/pglite') as {
    PGlite: new (path: string) => Parameters<typeof createPgliteDb>[0];
  };
  const db = createPgliteDb(new PGlite(join(config.directory, 'db')));
  await applyKernelSchema(db);
  await db.query('INSERT INTO learners(id) VALUES($1)', [studioLearner]);
  const sent: string[] = [];
  const model = await startMockServer((_req, res, body) => {
    sent.push(body);
    res.setHeader('Content-Type', 'text/event-stream');
    res.end(responseFrame({ content: '收到问题。' }, 'test-model', 'stop') + 'data: [DONE]\n\n');
  });
  const route = { providerId: 'default', protocol: 'openai', model: 'test-model',
    baseUrl: model.origin, reasoningEffort: 'high', accountRevision: 'b3ce6da0-a112-4ac1-a78f-fcf5007b63f7' };
  config.writeSettings({ version: 2, activeProviderId: 'default', providers: [
    { ...route, id: 'default', label: 'Test', apiKey: 'test-key', credentialRevision: route.accountRevision },
  ], mcpServers: [] });
  const [activity, capture, content, plan] = await loadStudioTestModules('activity', 'capture', 'content', 'plan');
  const intake = openIntake(db, capture, content);
  const studio = await openStudio(db, activity);
  await prepareSessionEvents(db);
  const http = await startStudioHttp(db, { intake, workspace: openWorkspaceAccess(db, activity, content, capture, plan) }, { sessions: studio });
  const api = studioJsonApi<IntakeMetadata & {
    ref: string; rev: number; materialRev: number; ok?: boolean; items?: unknown[]; hidden?: boolean;
  }>(http.origin, { strict: true });
  const quote = 'private selection witness 8d19';
  const upload = async (filename: string, mediaType: string, bytes: string | Uint8Array<ArrayBuffer>, requestId: string) => {
    const response = await fetch(http.origin + '/api/intake', { method: 'POST',
      body: uploadForm({ requestId, deletionWatermark: '0' }, [{ filename, mediaType, content: bytes }]) });
    expect(response.status).toBe(201);
    const value = await response.json() as IntakeMetadata;
    expect(value.purposePreset).toBe('save_only');
    return value;
  };
  try {
    const photo = await upload('saved.png', 'image/png', new Uint8Array(intakePng), 'retained-photo');
    for (const saved of [photo, await intake.metadata(photo.id)]) {
      expect(saved).toMatchObject({ intakeStatus: 'ready', fullText: null, canRetryVision: false });
    }
    const enable = (value: IntakeMetadata, expectedRev = value.revision) =>
      api('POST', `/api/materials/${value.id}/enable-learning`, { expectedRev });
    const [first, repeat] = await Promise.all([enable(photo), enable(photo)]);
    expect(first).toMatchObject({ status: 200, body: { id: photo.id, purposePreset: 'learning', original: photo.original, intakeStatus: 'queued' } });
    expect(repeat.body.revision).toBe(first.body.revision);
    expect((await enable(photo, 2)).status).toBe(409);
    expect((await db.query('SELECT id FROM work WHERE slot_key=$1', [intakeIdFor(factId(photo.id))])).rows).toHaveLength(1);
    expect((await intake.original(photo.id)).bytes).toEqual(intakePng);
    await db.snapshot({ learner: studioLearner }, async tx => {
      const read = createCommandReadContext(tx, 'teaching');
      for (const id of [factId(photo.id), intakeIdFor(factId(photo.id))])
        expect((await read.fact(id, { mode: 'following' })).accessEpoch).toBe('1');
    });
    const page = await api('POST', '/api/bus/own-anchors', { id: photo.id, rev: photo.revision, granularity: 'page', page: 1 });
    expect(page.status).toBe(201);
    expect((await api('POST', '/api/bus/own-anchors', { id: photo.id, rev: photo.revision, granularity: 'page', page: 2 })).status).toBe(422);

    const text = await upload('private.txt', 'text/plain', quote, 'retained-text');
    const target = { id: text.id, rev: text.revision, start: 0, end: quote.length, quote, intake: true };
    const anchor = await api('POST', '/api/bus/own-anchors', target);
    expect(anchor.status).toBe(201);
    const resolveOwn = () => api('GET', '/api/bus/own-anchors?ref=' + encodeURIComponent(anchor.body.ref));
    expect((await resolveOwn()).body).toMatchObject({ hidden: false, passage: { quote } });
    expect((await api('GET', '/api/bus/resolve?ref=' + encodeURIComponent(anchor.body.ref))).body.hidden).toBe(true);
    const note = { sourceId: text.id, ref: anchor.body.ref, kind: 'note', note: '私有批注', requestId: 'private-ann' };
    const legacyId = stableId('legacy-annotation', text.id);
    const time = new Date().toISOString();
    const legacy = { ...note, annotationId: legacyId, rev: anchor.body.rev, anchor: {},
      createdAt: time, updatedAt: time };
    await db.tx({ learner: studioLearner }, tx => tx.withLearnerWrite(tick => recordCompletedEffect(tx, tick, {
      ownerKind: 'session', ownerId: stableId('bus-passage-annotations-v1', studioLearner),
      label: 'bus-passage-annotation', stepKey: 'ann:private-ann:' + legacyId, input: legacy, result: legacy,
    })));
    const annotations = () => api('GET', '/api/bus/annotations?sourceId=' + text.id);
    expect((await annotations()).body.items).toMatchObject([{ quote, note: '私有批注' }]);
    const addNote = (body: Record<string, unknown>) => api('POST', '/api/bus/annotations', body);
    expect((await addNote(note)).body).toMatchObject({ ok: true, replayed: true, annotation: { id: legacyId } });
    expect((await addNote({ ...note, note: '同 ID 异内容' })).status).toBe(409);
    const updated = { ...note, annotationId: legacyId, requestId: 'edit-ann-1' };
    const edits = await Promise.all([addNote(updated), addNote(updated)]);
    expect(edits.map(edit => edit.status)).toEqual([201, 201]);
    expect(edits.map(edit => (edit.body as { replayed?: boolean }).replayed).sort()).toEqual([false, true]);
    const privateFact = await db.query("SELECT purpose,current_rev FROM facts WHERE id=$1", [legacyId]);
    expect(privateFact.rows).toEqual([{ purpose: ['storage'], current_rev: 2 }]);
    expect((await db.query("SELECT 1 FROM effects WHERE label='bus-passage-annotation'")).rowCount).toBe(0);
    const citation = (rev: number) => api('POST', '/api/bus/citations/issue', { ...target, rev });
    expect((await citation(text.revision)).status).toBe(403);

    const attachment = { id: text.id, title: text.title, text: quote, mode: 'ask', selection: {
      materialRev: anchor.body.materialRev, intakeRev: anchor.body.rev, once: true } };
    const start = (id: string, selected: unknown = attachment, recipient = route) =>
      studio.start('companion', id, '为什么？', selected, undefined, recipient);
    const sendTurns = async () => relayPending(db, async (_lane, intent) => {
      const ref = await acknowledgeStartedWork(db, intent, { deriver: confirmedTeachingMethod });
      if (!ref) throw new Error('Missing teaching work');
      await teach(db, ref);
    }, { deriver: confirmedTeachingMethod });
    await expect(start('implicit-selection', { ...attachment, selection: { ...attachment.selection, once: undefined } })).rejects.toMatchObject({ status: 400 });
    await expect(start('wrong-model', attachment, { ...route, model: 'other' })).rejects.toMatchObject({ status: 409 });
    const session = await start('explicit-selection');
    expect(session.privacyProfile).toBe('turn_only');
    expect((await intake.metadata(text.id)).purposePreset).toBe('save_only');
    await sendTurns();
    await studio.answer(session.id, session.currentTurnId, '后续问题', 'selection-followup', undefined, route);
    await sendTurns();
    expect(sent).toHaveLength(2);
    expect(sent[0]).toContain(quote);
    expect(sent[1]).not.toContain(quote);

    const learned = await enable(await intake.metadata(text.id));
    expect(learned.body).toMatchObject({ purposePreset: 'learning', fullText: quote, teaching: true });
    expect((await db.query('SELECT id FROM work WHERE slot_key=$1', [intakeIdFor(factId(text.id))])).rows).toHaveLength(0);

    const sealedRes = await fetch(http.origin + '/api/intake', {
      method: 'POST',
      body: uploadForm(
        { requestId: 'sealed-exam-box', deletionWatermark: '0', title: '【考后封存】月考数学' },
        [{ filename: 'exam.txt', mediaType: 'text/plain', content: '考后复盘原题' }],
      ),
    });
    expect(sealedRes.status).toBe(201);
    const sealed = (await sealedRes.json()) as IntakeMetadata;
    const endpoint = `/api/materials/${sealed.id}/enable-learning`;
    const choice = { expectedRev: sealed.revision, expectedMaterialRev: sealed.materialRev, unsealConfirmed: true };
    expect((await api('POST', endpoint, choice)).status).toBe(409);
    expect((await api('PUT', `/api/workspace/access/records/${sealed.id}`, { expectedRev: sealed.materialRev, enabled: true })).status).toBe(409);
    const submit = (backgroundResearch: boolean) => api('POST', endpoint, { ...choice, teachingConfirmed: true, backgroundResearch });
    const responses = await Promise.all([submit(true), submit(false)]);
    expect(responses.map(r => r.status).sort()).toEqual([200, 409]);
    const accepted = responses[0]!.status === 200;
    expect((await submit(accepted)).body).toMatchObject({
      revision: 3, materialRev: 2, teaching: true, purposePreset: 'learning', backgroundResearch: accepted ? 'allowed' : 'private',
    });
    const signed = await citation(learned.body.revision);
    expect(signed.status).toBe(201);
    const pending = await start('revoked-before-send', { ...attachment, selection: { materialRev: signed.body.materialRev,
      intakeRev: signed.body.rev, once: undefined } });
    await openWorkspaceAccess(db, activity, content, capture, plan).setTeaching(text.id, { expectedRev: signed.body.materialRev, enabled: false });
    expect((await annotations()).body.items).toMatchObject([{ quote, note: '私有批注' }]);
    expect((await citation(learned.body.revision)).status).toBe(403);
    expect((await api('GET', '/api/bus/resolve?ref=' + encodeURIComponent(signed.body.ref))).body.hidden).toBe(true);
    const stillAuthorized = await db.snapshot({ learner: studioLearner }, async tx =>
      attachmentCurrent(tx, studyTurn((await createCommandReadContext(tx, 'teaching').fact(factId(pending.id), { mode: 'following' })).value)));
    expect(stillAuthorized).toBe(false);
    await sendTurns();
    expect(sent).toHaveLength(2);
    await intake.lifecycle.erase(text.id, { confirmation: 'permanently-delete-original',
      expectedRev: (await intake.metadata(text.id)).revision, requestId: 'erase-selected' });
    expect((await annotations()).body.items).toEqual([]);
    expect((await resolveOwn()).body.hidden).toBe(true);
    expect((await db.query("SELECT 1 FROM fact_revs WHERE fact_id=$1", [legacyId])).rowCount).toBe(0);
    expect((await db.query("SELECT 1 FROM commands WHERE input #>> '{input,data,annotationId}'=$1", [legacyId])).rowCount).toBe(0);
  } finally {
    await http.close();
    await model.close();
    await db.close();
    config.close();
  }
});
