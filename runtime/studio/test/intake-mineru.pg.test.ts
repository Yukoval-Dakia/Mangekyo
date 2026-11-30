import { createCommandReadContext } from '../../../kernel/src/index.ts';
import { workerStorage } from '../../../kernel/src/schema.ts';
import { derivationId, factId } from '../../../kernel/src/declarations/ids.ts';
import type { ManifestInput } from '../../../kernel/src/derivations/manifest.ts';
import { intakeIdFor } from '../intake-lifecycle.ts';
import { mkdtemp, readFile, readdir, rename, rm } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { aroundAll, describe, expect, it, vi } from 'vitest';
import { acknowledgeStartedWork, relayPending, runEffect, type WorkRef } from '../../../kernel/src/work/index.ts';
import { slotType, stableId, studioLearner } from '../identity.ts';
import { recordLocalRead } from '../../../kernel/src/work/effects.ts';
import { cloudIntakeRoute, openCloudIntakeWork, type MineruClient } from '../intake-cloud.ts';
import { handleIntakeRequest, openIntake, type IntakeMetadata } from '../intake.ts';
import { testDatabaseUrl, withLearnerDatabase } from '../../../kernel/test/learner-database.ts';
import { loadStudioTestModule } from './modules.ts';

describe.skipIf(!testDatabaseUrl)('MinerU intake in PostgreSQL', () => {
  let db: Parameters<typeof openIntake>[0];
  let intake: ReturnType<typeof openIntake>;
  let directory: string;
  let origin: string;
  let failCapture = false;
  const pdf = Buffer.from('%PDF-1.7\n% synthetic upload');
  aroundAll(run => withLearnerDatabase(studioLearner, async database => {
    db = database;
    const server = createServer((req, res) => {
      void handleIntakeRequest(intake, req, res, new URL(req.url!, 'http://127.0.0.1').pathname, req.method);
    });
    try {
      directory = await mkdtemp(join(tmpdir(), 'mangekyo-intake-'));
      vi.stubEnv('MANGEKYO_INTAKE_DATA_DIR', directory);
      vi.stubEnv('MANGEKYO_MINERU_TOKEN', 'test-token');
      const capture = await loadStudioTestModule('capture');
      const content = await loadStudioTestModule('content');
      intake = openIntake(db, capture, content, {
        async onFactsChanged() {
          if (failCapture) throw new Error('simulated save failure');
        },
      });
      await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
      const address = server.address();
      if (!address || typeof address === 'string') throw new Error('Missing test port');
      origin = 'http://127.0.0.1:' + address.port;
      await run();
    } finally {
      if (server.listening) await new Promise<void>(resolve => server.close(() => resolve()));
      if (directory) await rm(directory, { recursive: true, force: true });
      vi.unstubAllEnvs();
    }
  }));

  function capture(requestId: string, extraction: string | null = 'mineru', mediaType = 'application/pdf', watermark = '0', preset: string | null = 'learning') {
    const form = new FormData();
    form.set('requestId', requestId);
    form.set('deletionWatermark', watermark);
    if (extraction !== null) form.set('extraction', extraction);
    if (preset) form.set('purposePreset', preset);
    form.set('file', new Blob([mediaType === 'text/plain' ? '本地文本' : pdf], { type: mediaType }),
      mediaType === 'text/plain' ? 'note.txt' : 'exam.pdf');
    return fetch(origin + '/api/intake', { method: 'POST', body: form });
  }
  async function workFor(owner: string) {
    const {rows: [work]} = await db.query<{execution_ref: string}>(
      'SELECT execution_ref FROM work WHERE learner_id=$1 AND slot_key=$2', [studioLearner, owner]);
    let selected: WorkRef | undefined;
    await relayPending(db, async (_, intent) => {
      const ref = await acknowledgeStartedWork(db, intent, cloudIntakeRoute);
      if (intent === work?.execution_ref && ref) selected = ref;
    }, cloudIntakeRoute);
    if (!selected) throw new Error('No durable intake work for ' + owner);
    return selected;
  }

  const documentIdFor = (file: IntakeMetadata) => intakeIdFor(factId(file.id));
  const state = async () => (await fetch(origin + '/api/lifecycle')).json() as Promise<{watermark: string}>;
  function erase(file: IntakeMetadata, confirmation = 'permanently-delete-original') {
    return fetch(origin + '/api/materials/' + file.id + '/erasure', {
      method: 'POST', headers: {'content-type': 'application/json'},
      body: JSON.stringify({requestId: 'erase-' + file.id, expectedRev: file.revision, confirmation}),
    });
  }
  async function expectRemoved(file: IntakeMetadata) {
    expect(await (await erase(file)).json()).toMatchObject({original: 'removed'});
  }

  it('returns a saved receipt first and resumes polling without reuploading', async () => {
    expect(await (await capture('local-intake', null, 'text/plain')).json()).toMatchObject({
      fullText: '本地文本', extraction: { method: 'utf8', status: 'ok' },
    });
    const receipt = await (await capture('mineru-success')).json() as IntakeMetadata;
    expect(receipt.extraction.status).toBe('pending');
    expect((await intake.original(receipt.id)).stored.sha256).toBe(receipt.original.sha256);
    expect((await (await capture('mineru-success')).json() as IntakeMetadata).id).toBe(receipt.id);
    expect((await capture('mineru-success', 'local')).status).toBe(409);

    const submit = vi.fn<MineruClient['submit']>(async () => 'batch-test');
    const read = vi.fn<MineruClient['read']>()
      .mockRejectedValueOnce(new Error('connect'))
      .mockResolvedValueOnce({ state: 'pending', pages: 2 })
      .mockResolvedValueOnce({ state: 'done', text: '完整正文\n$\\frac{1}{2}$', pages: 2 });
    const ref = await workFor(documentIdFor(receipt));
    const work = () => openCloudIntakeWork(db, intake, { submit, read }, 0);
    await expect(work().execute(ref)).rejects.toThrow('connect');
    expect((await intake.metadata(receipt.id)).extraction.status).toBe('pending');
    await work().execute(ref);
    expect(submit).toHaveBeenCalledTimes(1);
    expect(submit.mock.calls[0]?.[0].bytes).toEqual(pdf);
    expect(await (await fetch(origin + '/api/materials/' + receipt.id)).json()).toMatchObject({
      fullText: '完整正文\n$\\frac{1}{2}$',
      extraction: { method: 'mineru', status: 'ok', pages: 2 },
    });
  });

  it('keeps original bytes on failure and does not replace a manual correction', async () => {
    const failed = await (await capture('mineru-failed')).json() as IntakeMetadata;
    const client: MineruClient = {
      submit: async () => { throw new Error('lost acknowledgment'); },
      read: async () => { throw new Error('unexpected poll'); },
    };
    await openCloudIntakeWork(db, intake, client).execute(await workFor(documentIdFor(failed)));
    expect(await intake.metadata(failed.id)).toMatchObject({ fullText: null, extraction: { status: 'failed' } });
    expect((await intake.original(failed.id)).stored.size).toBe(pdf.length);

    const pending = await (await capture('mineru-corrected')).json() as IntakeMetadata;
    const ref = await workFor(documentIdFor(pending));
    const read = async () => {
      await intake.correct({ materialId: pending.id, expectedRev: pending.revision, text: '人工更正', requestId: 'manual-correction' });
      return { state: 'done', text: '过期识别', pages: 1 } as const;
    };
    await openCloudIntakeWork(db, intake, { submit: async () => 'batch-test', read }).execute(ref);
    expect(await intake.metadata(pending.id)).toMatchObject({ fullText: '人工更正', extraction: { status: 'corrected' } });
  });

  it('rejects ambiguous or invalid intake and leaves a failed save retryable', async () => {
    const originals = () => readdir(join(directory, 'intake'));
    const before = await originals();
    const form = new FormData();
    form.set('requestId', 'mineru-invalid-fields');
    form.set('extraction', 'mineru');
    form.append('extraction', 'local');
    form.set('file', new Blob([pdf], { type: 'application/pdf' }), 'exam.pdf');
    expect((await fetch(origin + '/api/intake', { method: 'POST', body: form })).status).toBe(400);
    failCapture = true;
    try { expect((await capture('mineru-retry-save')).status).toBe(500); }
    finally { failCapture = false; }
    expect(await originals()).toEqual(before);
    expect((await capture('mineru-retry-save')).status).toBe(201);
  });

  it('isolates same-request originals and rollback across stores sharing the object root', async () => {
    const key = 'two-stores-one-request';
    const a = await (await capture(key,'local','text/plain')).json() as IntakeMetadata;
    await withLearnerDatabase(studioLearner, async other => {
      let fail = true;
      const b = openIntake(other,await loadStudioTestModule('capture'),await loadStudioTestModule('content'),{
        async onFactsChanged() { if (fail) throw new Error('rollback second store'); },
      });
      const input = {requestId:key,filename:'b.txt',bytes:Buffer.from('second store')};
      await expect(b.capture(input)).rejects.toThrow('rollback second store');
      expect((await intake.original(a.id)).bytes.toString()).toBe('本地文本');
      fail = false;
      const [first,replay] = await Promise.all([b.capture(input),b.capture(input)]);
      if (!('id' in first) || !('id' in replay)) throw new Error('Expected retained receipts');
      expect([first.created,replay.created].sort()).toEqual([false,true]);
      expect(first.id).toBe(a.id);
      expect((await b.original(first.id)).bytes.toString()).toBe('second store');
      expect(await b.lifecycle.erase(first.id,{requestId:'erase-second-store',expectedRev:1,confirmation:'permanently-delete-original'}))
        .toMatchObject({original:'removed'});
      expect((await intake.original(a.id)).bytes.toString()).toBe('本地文本');
    });
  });

  it('burns intake identities before replay and rejects a result returned after confirmation', async () => {
    expect((await state()).watermark).toBe('0');
    const prior = await (await capture('delete-during-send')).json() as IntakeMetadata;
    const path = origin + '/api/materials/' + prior.id;
    expect((await erase(prior, 'cancel')).status).toBe(403);
    const entered = Promise.withResolvers<void>(), release = Promise.withResolvers<string>();
    const documentId = documentIdFor(prior);
    const ref = await workFor(documentId);
    const running = openCloudIntakeWork(db,intake,{
      submit:async () => { entered.resolve(); return release.promise; },
      read:async () => { throw new Error('late result reached polling'); },
    }).execute(ref);
    await entered.promise;
    const { rows: [sent] } = await db.query<{provider_effect_id:string; started_tick:string}>(
      'SELECT provider_effect_id,started_tick FROM effects WHERE learner_id=$1 AND owner_id=$2', [studioLearner,documentId]);
    expect(sent?.provider_effect_id).toBeTruthy();
    await db.query(`INSERT INTO effects (learner_id,owner_kind,owner_id,step_key,label,input_digest,state,started_tick)
      SELECT id,'session','legacy-session','call','external','digest','started',clock FROM learners WHERE id=$1`, [studioLearner]);
    try {
      const location = join(directory,'intake',(await workerStorage(db)) + '.' + prior.id);
      const marker = join(location,'store-id');
      await rename(marker,marker + '.offline');
      const blocked = await (await erase(prior)).json() as {generation:string};
      expect(blocked).toMatchObject({blocked:true,original:'pending',stage:'blocked',
        stages:{accessBlocked:true,onlinePurged:false,offlineBackupsUnverified:true}});
      expect((await fetch(path + '/original')).status).toBe(404);
      await rename(marker + '.offline',marker);
      const receipt = await (await erase(prior)).json() as {generation:string};
      expect(receipt.generation).toBe(blocked.generation);
      expect(receipt).toMatchObject({blocked:true,original:'removed',copies:'unverified',stage:'offline_backup_notice',
        stages:{accessBlocked:true,onlinePurged:true,offlineBackupsUnverified:true}});
      expect(await (await erase(prior)).json()).toEqual(receipt);
      expect(await readdir(location)).toEqual(['store-id']);
      expect(await state()).toMatchObject({watermark:receipt.generation,tombstones:[{generation:receipt.generation},{generation:receipt.generation}]});
      expect((await fetch(path + '/original')).status).toBe(404);
      expect((await capture('delete-during-send')).status).toBe(410);
      const stale = await capture('different-replay-id',null,'text/plain');
      expect(stale.status).toBe(409);
      expect(await stale.json()).toMatchObject({code:'deletion_watermark_stale'});
    } finally { release.resolve('private-late-result'); await running; }
    expect((await db.query('SELECT * FROM erased_effect_receipts WHERE learner_id=$1 AND owner_id=$2', [studioLearner,documentId])).rows)
      .toEqual([{learner_id:studioLearner,owner_id:documentId,...sent,
        owner_kind:null,step_key:null,label:null,
        budget_route:null,reserved_usd_micros:null,actual_usd_micros:null,erased_tick:(await state()).watermark,settlement:'unknown'}]);
    // A worker that loaded v7 before migration cannot reinstall the identity.
    await expect(db.query(`INSERT INTO facts(learner_id,id,type,current_rev,created_tick,changed_tick)
      VALUES ($1,$2,'legacy',1,1,1)`,[studioLearner,prior.id])).rejects.toThrow('Erased identity');
    await expect(db.query(`UPDATE effects SET state='done',result='"late response"'
      WHERE learner_id=$1 AND owner_id='legacy-session' AND state='started'`, [studioLearner]))
      .rejects.toMatchObject({code:'55000'});
    expect((await db.query("SELECT state,result FROM effects WHERE learner_id=$1 AND owner_id='legacy-session'", [studioLearner])).rows)
      .toEqual([{state:'started',result:null}]);
    const ids = [prior.id,documentId];
    expect((await db.query('SELECT data FROM fact_revs WHERE learner_id=$1 AND fact_id=ANY($2)',[studioLearner,ids])).rows).toEqual([]);
    expect((await db.query('SELECT result FROM effects WHERE learner_id=$1 AND owner_id=ANY($2)',[studioLearner,ids])).rows).toEqual([]);
    expect((await db.query("SELECT input FROM commands WHERE learner_id=$1 AND input #>> '{input,materialId}'=$2",[studioLearner,prior.id])).rows).toEqual([]);
  });
  it.each(['finish','erase'])('resumes the same batch after an unrelated erasure (%s)', async outcome => {
    const {watermark} = await state();
    const a = await (await capture('other-' + outcome,null,'text/plain',watermark)).json() as IntakeMetadata;
    const b = await (await capture('poll-' + outcome,'mineru','application/pdf',watermark)).json() as IntakeMetadata;
    const owner = documentIdFor(b);
    const ref = await workFor(owner);
    const batch = 'isolated-batch-' + outcome;
    const submit = vi.fn<MineruClient['submit']>(async () => batch);
    const read = vi.fn<MineruClient['read']>().mockRejectedValueOnce(new Error('disconnected')).mockImplementationOnce(async () => {
      if (outcome === 'erase') await expectRemoved(b);
      return {state:'done',text:'synthetic OCR ' + outcome,pages:1};
    });
    const retry = () => openCloudIntakeWork(db,intake,{submit,read}).execute(ref);
    await expect(retry()).rejects.toThrow('disconnected');
    const {rows:[saved]} = await db.query<{provider_effect_id:string;result:string}>('SELECT provider_effect_id,result FROM effects WHERE owner_id=$1',[owner]);
    expect(saved?.result).toBe(batch);
    await expectRemoved(a);
    await retry();
    expect(read.mock.calls.map(([input]) => input.batchId)).toEqual([batch,batch]);
    expect(submit).toHaveBeenCalledTimes(1);
    if (outcome === 'finish') expect((await intake.metadata(b.id)).fullText).toBe('synthetic OCR finish');
    else {
      expect((await fetch(origin + '/api/materials/' + b.id + '/original')).status).toBe(404);
      expect((await db.query('SELECT result FROM effects WHERE owner_id=$1',[owner])).rows).toEqual([]);
      expect((await db.query('SELECT provider_effect_id,settlement FROM erased_effect_receipts WHERE owner_id=$1',[owner])).rows)
        .toEqual([{provider_effect_id:saved!.provider_effect_id,settlement:'done'}]);
      await retry();
      expect(read).toHaveBeenCalledTimes(2);
      expect(submit).toHaveBeenCalledTimes(1);
    }
  });
  it('keeps a legacy batch receipt without adopting new evidence after an erasure', async () => {
    const {watermark} = await state();
    const other = await (await capture('old-batch-other',null,'text/plain',watermark)).json() as IntakeMetadata;
    const b = await (await capture('old-batch-document','mineru','application/pdf',watermark)).json() as IntakeMetadata;
    const owner = documentIdFor(b);
    const ref = await workFor(owner);
    await runEffect(db,{learner:studioLearner,ownerKind:'session',ownerId:owner,stepKey:ref.generation,label:'intake-mineru',
      input:{mediaType:b.original.mediaType,sha256:b.original.sha256,revision:b.revision}},async () => 'original-legacy-batch');
    const submit = vi.fn<MineruClient['submit']>(), read = vi.fn<MineruClient['read']>().mockRejectedValue(new Error('disconnect'));
    const retry = () => openCloudIntakeWork(db,intake,{submit,read}).execute(ref);
    await expect(retry()).rejects.toThrow('disconnect');
    expect(read.mock.calls[0]?.[0].batchId).toBe('original-legacy-batch');
    await expectRemoved(other);
    await retry();
    expect(read).toHaveBeenCalledTimes(1);
    expect(submit).not.toHaveBeenCalled();
    expect((await intake.metadata(b.id)).extraction.error).toContain('已停止轮询和重传');
    expect((await db.query('SELECT input_basis,result FROM effects WHERE owner_id=$1',[owner])).rows)
      .toEqual([{input_basis:null,result:'original-legacy-batch'}]);
  });
  it('keeps a legacy original with no store marker pending after logical erasure', async () => {
    const {watermark} = await state();
    const file = await (await capture('unmarked-original',null,'text/plain',watermark)).json() as IntakeMetadata;
    const root = join(directory,'intake');
    const legacy = join(root,file.id);
    await rename(join(root,(await workerStorage(db)) + '.' + file.id),legacy);
    await rm(join(legacy,'store-id'));
    expect((await intake.original(file.id)).bytes.toString()).toBe('本地文本');
    expect(await (await erase(file)).json()).toMatchObject({original:'pending'});
    expect((await fetch(origin + '/api/materials/' + file.id + '/original')).status).toBe(404);
    expect(await readFile(join(legacy,'original'),'utf8')).toBe('本地文本');
  });
  it('erases an unbound teaching read and dependent reply while retaining its effect identity', async () => {
    const {watermark} = await state();
    const material = await (await capture('teaching-erasure',null,'text/plain',watermark)).json() as IntakeMetadata;
    const reader = stableId('erasure-reader'), dependent = stableId('erasure-dependent'), control = stableId('erasure-control');
    const reply = (turn: string) => derivationId(stableId('erasure-reply', turn));
    const scope = {learner:studioLearner};
    await db.tx(scope, tx => tx.withLearnerWrite(async tick => {
      for (const turn of [reader,dependent,control]) {
        const inputs: ManifestInput[] = turn === dependent ? [{kind:'slot',mode:'following',slotType,slotKey:reader,
          derivationId:reply(reader)}] : [];
        await tx.insert('derivations',{learner_id:studioLearner,id:reply(turn),slot_type:slotType,slot_key:turn,deriver:'test',
          scope_keys:'{}',value:JSON.stringify({message:turn}),lifecycle:'effective',freshness:'current',
          gather_tick:tick,effective_tick:tick,manifest:JSON.stringify({version:1,learner:studioLearner,purpose:'teaching',gatherTick:tick,inputs})});
        await tx.insert('slot_state',{learner_id:studioLearner,slot_type:slotType,slot_key:turn,scope_keys:'{}',
          current_id:reply(turn),last_id:reply(turn)});
      }
    }));
    const key = { ...scope, ownerKind:'session', ownerId:reader, stepKey:'1', input:{} } as const;
    await recordLocalRead(db,{...key,label:'local:open_learning'},
      async () => JSON.stringify({text:'本地文本',witnesses:[{id:material.id}]}),async () => {});
    const send = vi.fn(async () => '本地文本');
    const sample = {...key,label:'teaching-model'};
    await expect(runEffect(db,sample,send)).resolves.toEqual({kind:'done',result:'本地文本'});
    const { rows:[effect] } = await db.query<{provider_effect_id:string}>(
      'SELECT provider_effect_id FROM effects WHERE owner_id=$1 AND label=$2',[reader,sample.label]);
    expect(effect?.provider_effect_id).toBeTruthy();
    await expectRemoved(material);
    expect((await db.query('SELECT result FROM effects WHERE owner_id=$1',[reader])).rows).toEqual([]);
    expect((await db.query('SELECT value FROM derivations WHERE id=ANY($1) ORDER BY value NULLS FIRST',
      [[reply(reader),reply(dependent),reply(control)]])).rows).toEqual([{value:null},{value:null},{value:{message:control}}]);
    await expect(runEffect(db,sample,send)).resolves.toEqual({kind:'unknown',providerEffectId:effect?.provider_effect_id});
    expect(send).toHaveBeenCalledTimes(1);
  });

  it.each([null, 'turn_only'])('keeps restricted intake (%s) outside teaching and research reads', async preset => {
    const response = await capture('private-' + preset, null, 'text/plain', (await state()).watermark, preset);
    expect(response.status).toBe(201);
    const receipt = await response.json() as IntakeMetadata;
    expect(receipt.purposePreset).toBe(preset ?? 'save_only');
    await db.snapshot({learner:studioLearner}, async tx => {
      for (const purpose of ['teaching', 'background-research'])
        await expect(createCommandReadContext(tx, purpose).fact(intakeIdFor(factId(receipt.id)), {mode:'following'})).rejects.toThrow();
    });
  });
});
