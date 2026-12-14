import { expect, it } from 'vitest';
import { factId } from '@mangekyo/kernel/host-api';
import { factWriter } from '../../../../kernel/test/fact-writer.ts';
import { withLearnerDatabase } from '../../../../kernel/test/learner-database.ts';
import { mockProviderSettings, openStudioTestConfig } from '../../companion/test/fixtures/studio-config.ts';
import { startMockServer } from '../../companion/test/fixtures/studio-http.ts';
import { loadStudioTestModules } from '../../companion/test/modules.ts';
import { stableId, studioHost, studioLearner } from '../../core/identity.ts';
import { openFacultyArtifacts } from '../faculty-artifacts.ts';

it('retains the validated diagram through faculty drafting, blind review and publication', async ({ onTestFinished }) => {
  await withLearnerDatabase(studioLearner, async db => {
    const [content, companion] = await loadStudioTestModules('content', 'companion');
    const purpose = 'background-research';
    const id = factId(stableId('man282-note'));
    const title = '双杆实验';
    const quote = '双杆总动量不变';
    const mkx = { source: '<Card>观察两杆速度差</Card>', fallback: quote };
    const write = factWriter(db, { learner: studioLearner, purpose });
    await write([{
      kind: 'create', id, factType: 'activity.organizerNote', purpose: ['storage', 'teaching', purpose],
      data: { title, markdown: quote, source: null },
    }], 1);
    const config = openStudioTestConfig('man282-');
    onTestFinished(() => config.close());
    let reviewPacket = '';
    const model = await startMockServer((_req, res, raw) => {
      res.setHeader('content-type', 'application/json');
      if (JSON.parse(raw).tools?.length) {
        const name = ['faculty-representation-research-skill', 'textbook-author-skill', 'faculty-blind-rehearsal-skill']
          .find(skill => raw.includes(skill));
        const call = { id: 'load', type: 'function', function: { name: 'read_skill', arguments: JSON.stringify({ name }) } };
        res.end(JSON.stringify({
          model: 'test-model', choices: [{ finish_reason: 'tool_calls', message: { role: 'assistant', content: null, tool_calls: [call] } }],
          usage: { prompt_tokens: 30, completion_tokens: 10 },
        }));
        return;
      }
      const review = raw.includes('checkedSources');
      if (review) reviewPacket = raw;
      const response = review ? { verdict: 'pass', findings: [], checkedSources: [{ id, quote }] }
        : raw.includes('GenUI 4.0') ? {
          title, summary: quote, sections: [
            { heading: '系统', kind: 'overview', body: '将两根导体杆视为一个系统。' },
            { heading: '速度', kind: 'interactive', body: '', mkx },
          ],
        } : { cognitiveBottleneck: '系统边界', visualInteractiveDesign: '对照速度', informationHierarchy: ['速度', '动量'] };
      res.end(JSON.stringify({
        model: 'test-model', choices: [{ finish_reason: 'stop', message: { content: JSON.stringify(response) } }],
        usage: { prompt_tokens: 100, completion_tokens: 30 },
      }));
    });
    onTestFinished(() => model.close());
    const credentialRevision = 'b3ce6da0-a112-4ac1-a78f-fcf5007b63f7';
    const settings = mockProviderSettings({ baseUrl: model.origin, model: 'test-model', apiKey: '', credentialRevision });
    const { activeProviderId, baseUrl, protocol } = settings;
    config.writeSettings({ version: 2, ...settings });
    config.writeAccess({ version: 1, routes: {
      [activeProviderId]: { enabled: true, baseUrl, protocol, credentialRevision, revision: 'grant-1' },
    } });
    const hooks = { async onFactsChanged() {}, async onSlotChanged() {} };
    const faculty = openFacultyArtifacts(db, content, companion, hooks, async () => true);
    const step = { goal: title, scopeKey: 'rods', cruiseKey: 'rods', budgetUsd: 1, targetKind: 'textbook_page' } as const;
    const ctx = { runId: 'man282', signal: new AbortController().signal };
    const { draft } = await faculty.childExecutor(step, ctx);
    expect(draft).toBeDefined();
    const verdict = await faculty.reviewChildArtifact(step, draft!, ctx);
    expect(reviewPacket).toContain(mkx.source);
    expect(verdict).toMatchObject({ verdict: 'pass', findings: [] });
    await faculty.publishChildArtifact(step, draft!, { ...ctx, blindFindings: 0 });
    const host = studioHost(db);
    const page = await host.snapshot(tx => host.read(tx, 'storage').fact(factId(draft!.id), { mode: 'following' }));
    expect(page.value).toMatchObject({
      blocks: expect.arrayContaining([{ id: 'section-2-lab', parentId: null, body: { kind: 'mkx', ...mkx } }]),
    });
  }, { postgres: false });
}, 20_000);
