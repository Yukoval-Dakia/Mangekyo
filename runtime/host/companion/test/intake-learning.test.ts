import { expect, it } from 'vitest';
import { createCommandReadContext, factId, type Db } from '@mangekyo/kernel/host-api';
import { testDatabaseUrl, withLearnerDatabase } from '../../../../kernel/test/learner-database.ts';
import { recordCompletedEffect } from '../../../../kernel/src/work/effects.ts';
import { responseFrame } from '../../../../executors/teaching/test/chat.ts';
import {
  confirmedTeachingMethod, learningToolsMethod, nextTurn, stableId, studioLearner,
} from '../../core/identity.ts';
import { openTextbook } from '../../knowledge/textbook.ts';
import { localTeachingModel, seedStudioFact } from './fixtures/studio-pg.ts';
import { openIntake, type IntakeMetadata } from '../../core/intake.ts';
import { intakeIdFor } from '../../core/intake-lifecycle.ts';
import { attachmentCurrent } from '../../core/reading.ts';
import { studyTurn } from '@mangekyo/module-activity/views/turn-values';
import { openStudio } from '../sessions.ts';
import { prepareSessionEvents } from '../stream.ts';
import { runTeachingWorker } from './fixtures/teaching-worker.ts';
import { openWorkspaceAccess } from '../workspace-access.ts';
import { loadStudioTestModules } from './modules.ts';
import { intakePng, startMockServer, startStudioHttp, studioJsonApi, uploadForm } from './fixtures/studio-http.ts';
import { openStudioTestConfig } from './fixtures/studio-config.ts';

it('guards original excerpts across grants and inquiry scopes', { timeout: 30_000 }, () =>
  withLearnerDatabase(studioLearner, checkExcerpts, { postgres: Boolean(testDatabaseUrl) }));

async function checkExcerpts(db: Db) {
  const config = openStudioTestConfig('intake-learning-', {}, { intake: true });
  const sent: string[] = [];
  const model = await startMockServer((_req, res, body) => {
    sent.push(body);
    if (body.includes('Followup503')) {
      res.writeHead(503).end();
      return;
    }
    res.setHeader('Content-Type', 'text/event-stream');
    res.end(responseFrame({ content: '收到问题。' }, 'test-model', 'stop') + 'data: [DONE]\n\n');
  });
  const { route, configure } = localTeachingModel('test-model', 'b3ce6da0-a112-4ac1-a78f-fcf5007b63f7', model.origin);
  configure(config, 'Test', false, 'route');
  const [activity, capture, content, plan] = await loadStudioTestModules('activity', 'capture', 'content', 'plan');
  const intake = openIntake(db, capture, content);
  const studio = await openStudio(db, activity);
  await prepareSessionEvents(db);
  const workspace = openWorkspaceAccess(db, activity, content, capture, plan);
  const textbook = openTextbook(db, content, { async onFactsChanged() {} });
  const http = await startStudioHttp(db, { intake, workspace, textbook }, { sessions: studio });
  const api = studioJsonApi<IntakeMetadata & {
    ref: string; rev: number; materialRev: number; attachment: unknown; items?: unknown[]; hidden?: boolean;
  }>(http.origin, { strict: true });
  const quote = 'private selection witness 8d19';
  const upload = async (
    filename: string, mediaType: string, bytes: string | Uint8Array<ArrayBuffer>, requestId: string, title?: string,
  ) => {
    const response = await fetch(http.origin + '/api/intake', { method: 'POST',
      body: uploadForm({ requestId, deletionWatermark: '0', title }, [{ filename, mediaType, content: bytes }]) });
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

    const full = quote + ' Outside527';
    const text = await upload('Title728.txt', 'text/plain', full, 'retained-text');
    const inquire = (scope?: string, value: IntakeMetadata = text, action = 'premise') =>
      api('POST', `/api/materials/${text.id}/interrogate`, {
        action, scope, requestId: 'ref-' + action, start: 0, quote,
        materialRev: value.materialRev, intakeRev: value.revision,
      });
    expect((await inquire('selection-only')).status).toBe(403);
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
    const sendTurns = (deriver = confirmedTeachingMethod) => runTeachingWorker(db, { deriver });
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
    expect(learned.body).toMatchObject({ purposePreset: 'learning', fullText: full, teaching: true });
    expect((await db.query('SELECT id FROM work WHERE slot_key=$1', [intakeIdFor(factId(text.id))])).rows).toHaveLength(0);

    const sealed = await upload('exam.txt', 'text/plain', '考后复盘原题', 'sealed-exam-box', '【考后封存】月考数学');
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
    configure(config, 'Test', 'wrev-1', 'route');
    const background = 'Preference317';
    await db.tx({ learner: studioLearner }, tx => tx.withLearnerWrite(tick =>
      seedStudioFact(tx, tick, stableId(background), 'learner.preference', { text: background, scope: {}, tags: [] }),
    ));
    expect((await inquire('selection-only')).status).toBe(409);
    for (const action of ['quote', 'compare'])
      expect((await inquire(undefined, learned.body, action)).status).toBe(200);
    for (const scope of ['selection-only', 'authorized']) {
      const { body: { attachment }, status } = await inquire(scope, learned.body);
      expect(status).toBe(200);
      const request = { caseId: 'companion', requestId: 'ask-' + scope, question: 'Question821', attachment, route };
      const queued = await api('POST', '/api/sessions', request);
      expect(queued.status).toBe(202);
      const only = scope === 'selection-only';
      expect(await sendTurns(only ? confirmedTeachingMethod : learningToolsMethod)).toBe(1);
      for (const payload of [JSON.stringify(request), JSON.stringify(queued.body), sent.at(-1)!]) {
        expect(payload).toContain(quote);
        expect(payload).toContain(request.question);
        for (const marker of ['Outside527', note.note]) expect(payload).not.toContain(marker);
        if (only) for (const marker of ['Title728', background]) expect(payload).not.toContain(marker);
      }
      const parentId = queued.body.id;
      const denied = await api('POST', `/api/sessions/${parentId}/answers`, {
        parentId, requestId: 'research-' + scope, answer: '再解释一下', route, allowBackgroundUnderstanding: true,
      });
      expect(denied.status).toBe(400);
      const turns = await db.query('SELECT id, purpose FROM facts WHERE id IN ($1, $2)',
        [parentId, nextTurn(parentId, parentId)]);
      expect(turns.rows).toEqual([{ id: parentId, purpose: ['teaching'] }]);
      if (only) {
        expect(JSON.parse(sent.at(-1)!).tools).toBeUndefined();
        await studio.answer(queued.body.id, queued.body.id, 'Followup503', 'follow-up-467', [], route);
        await sendTurns();
        expect(sent).toHaveLength(4);
        const followup = sent.at(-1)!;
        expect(followup).toContain(quote);
        expect(followup).toContain('Followup503');
        for (const marker of [request.question, 'Title728', background]) expect(followup).not.toContain(marker);
      } else for (const marker of ['Title728', background]) expect(sent.at(-1)).toContain(marker);
    }
    const selected = (await inquire('selection-only', learned.body)).body.attachment;
    await expect(start('changed-route', selected, { ...route, model: 'other' })).rejects.toMatchObject({ status: 409 });
    await start('revoked-selection', selected);
    const pending = await start('revoked-before-send', { ...attachment, selection: { materialRev: signed.body.materialRev,
      intakeRev: signed.body.rev, once: undefined } });
    await workspace.setTeaching(text.id, { expectedRev: signed.body.materialRev, enabled: false });
    expect((await inquire('authorized', learned.body)).status).toBe(403);
    expect((await annotations()).body.items).toMatchObject([{ quote, note: '私有批注' }]);
    expect((await citation(learned.body.revision)).status).toBe(403);
    expect((await api('GET', '/api/bus/resolve?ref=' + encodeURIComponent(signed.body.ref))).body.hidden).toBe(true);
    const stillAuthorized = await db.snapshot({ learner: studioLearner }, async tx =>
      attachmentCurrent(tx, studyTurn((await createCommandReadContext(tx, 'teaching').fact(factId(pending.id), { mode: 'following' })).value)));
    expect(stillAuthorized).toBe(false);
    await sendTurns();
    expect(sent).toHaveLength(5);
    await intake.lifecycle.erase(text.id, { confirmation: 'permanently-delete-original',
      expectedRev: (await intake.metadata(text.id)).revision, requestId: 'erase-selected' });
    expect((await annotations()).body.items).toEqual([]);
    expect((await resolveOwn()).body.hidden).toBe(true);
    expect((await db.query("SELECT 1 FROM fact_revs WHERE fact_id=$1", [legacyId])).rowCount).toBe(0);
    expect((await db.query("SELECT 1 FROM commands WHERE input #>> '{input,data,annotationId}'=$1", [legacyId])).rowCount).toBe(0);
  } finally {
    await Promise.all([http.close(), model.close()]);
    config.close();
  }
}
