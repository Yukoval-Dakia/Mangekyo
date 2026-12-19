import type { Db } from '@mangekyo/kernel/host-api';
import type { WorkbookAttachmentEvidence } from '@mangekyo/module-activity/views/workbook-attachments';
import { acknowledgeStartedWork, finishWork, readWork, relayPending, type WorkRef } from '../../../../kernel/src/work/index.ts';
import { workbookAssessmentSlot } from '../../classroom-workbook/workbook-assessment.ts';
import { openResearch } from '../../research/research.ts';
import { saveLearnerSettings } from '../../core/settings.ts';
import { studioLearner } from '../../core/identity.ts';
import { startMockServer, uploadForm } from './fixtures/studio-http.ts';

export async function startAttachmentLlm(db: Db, seenResearch: { attachments?: WorkbookAttachmentEvidence[] }[]) {
  const llm = await startMockServer((req, res, raw) => {
    if (req.method !== 'POST') { res.writeHead(200).end(); return; }
    const payload = JSON.parse((JSON.parse(raw) as { messages: { content: string }[] }).messages[1]!.content) as {
      source?: { attachments?: WorkbookAttachmentEvidence[] };
    };
    if (payload.source) seenResearch.push(payload.source);
    res.writeHead(200, { 'content-type': 'application/json', 'x-actual-usd-micros': '1000' });
    res.end(JSON.stringify({ model: 'test-vision', choices: [{ message: { content: JSON.stringify({
      title: '单题图证复习', steps: ['对照手写过程检查关键一步。'],
    }) } }] }));
  });
  await saveLearnerSettings(db, { baseUrl: `${llm.origin}/v1`, apiKey: 'test-key', model: 'test-vision', protocol: 'openai' });
  return llm;
}

export async function uploadAttachment(
  origin: string, paperId: string, bytes: Uint8Array, filename: string, mediaType: string,
  fields: Record<string, string> = {},
) {
  const res = await fetch(`${origin}/api/papers/${paperId}/attachments`, {
    method: 'POST', body: uploadForm(fields, [{ filename, content: bytes.slice(), mediaType }]),
  });
  return { status: res.status, json: await res.json() as Record<string, unknown> };
}

export async function drainAttachmentWork(
  db: Db, assessment: ReturnType<typeof import('../../classroom-workbook/workbook-assessment.ts').openWorkbookAssessment>,
  research: ReturnType<typeof openResearch>,
) {
  for (let round = 0; round < 8; round += 1) {
    const ready: WorkRef[] = [];
    await relayPending(db, async (_, intent) => {
      const acked = await acknowledgeStartedWork(db, intent); if (acked) ready.push(acked);
    });
    if (!ready.length) break;
    for (const workRef of ready) {
      const work = await readWork(db, workRef);
      if (work?.slotType === workbookAssessmentSlot) await assessment.execute(workRef);
      else if (work?.slotType === 'companion.researchWake') {
        await finishWork(db, workRef);
        const { rows: [row] } = await db.query<{ ref: string }>(`SELECT r.data->>'coordinatorRef' AS ref FROM facts f JOIN fact_revs r ON (r.learner_id,r.fact_id,r.rev)=(f.learner_id,f.id,f.current_rev) WHERE f.learner_id=$1 AND f.type='companion.researchSettings' AND f.retracted_rev IS NULL`, [studioLearner]);
        if (row?.ref) for (let step = 0; step < 6; step += 1) {
          if ((await research.advance({ coordinatorRef: row.ref }, new AbortController().signal)).status !== 'advanced') break;
        }
      } else await research.execute(workRef);
    }
  }
}
