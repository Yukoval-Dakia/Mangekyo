import { expect, it, vi } from 'vitest';
import { commandId, createCommandHandler, createPropagationHooks, factId, learnerId } from '../../../../kernel/src/host-api.ts';
import { withLearnerDatabase } from '../../../../kernel/test/learner-database.ts';
import { stableId, studioModule } from '../../core/identity.ts';
import { handlePublicLinkRead, isPrivateIp } from '../../knowledge/public-link-route.ts';
it('enforces SSRF IP blocking, explicit learning purpose, deriver settlement and replay', { timeout: 20_000 }, async () => {
  for (const ip of ['127.0.0.1', '10.0.0.1', '172.16.0.1', '192.168.1.1', '169.254.169.254', '100.64.0.1', '::1', 'fe80::1%en0', '::ffff:7f00:1', '::ffff:10.0.0.1']) expect(isPrivateIp(ip)).toBe(true);
  for (const ip of ['93.184.216.34', '1.1.1.1', '2606:2800:220:1:248:1893:25c8:1946']) expect(isPrivateIp(ip)).toBe(false);
  const learner = learnerId(stableId('public-link-route-test')), readPublicText = vi.fn(async (u: string) => ({ status: 'readable' as const, text: `正文:${u}` })), transport = { recipient: 'studio:public-link', readPublicText }, lookup = async (h: string) => [{ address: h === 'priv.test' ? '10.0.0.5' : '93.184.216.34' }];
  await withLearnerDatabase(learner, async db => {
    const handle = createCommandHandler(db, { modules: [await studioModule('capture')], hooks: createPropagationHooks([]) });
    for (const [tag, url, purpose] of [['save-only', 'https://pub.test/1', ['storage']], ['meta', 'http://169.254.169.254/latest', ['storage', 'learning']], ['v6', 'http://[::ffff:10.0.0.1]/', ['storage', 'learning']], ['dns', 'https://priv.test/x', ['storage', 'learning']], ['ok', 'https://pub.test/a#top', ['storage', 'learning']]] as const) await handle({ learner, id: commandId(stableId('cmd', tag)), type: 'capture.ingest', actor: 'learner', purpose: 'storage', input: { id: factId(stableId('src', tag)), purpose: [...purpose], envelope: { kind: 'url', url, occurredAt: null, recordedAt: null, retentionPolicy: 'retained', originals: [], unit: { kind: 'capture', title: tag, blocks: [] } } } });
    for (const [tag, purpose] of [['save-only', 'learning'], ['ok', 'storage'], ['meta', 'learning'], ['v6', 'learning'], ['dns', 'learning']] as const) await expect(handlePublicLinkRead(db, { sourceId: stableId('src', tag), requestId: `req_${tag}_01`, purpose }, { learner, transport, lookup })).rejects.toMatchObject({ status: 403 });
    expect(readPublicText).not.toHaveBeenCalled();
    const out = await handlePublicLinkRead(db, { sourceId: stableId('src', 'ok'), requestId: 'req_ok_0001', purpose: 'learning' }, { learner, transport, lookup });
    expect(out).toMatchObject({ kind: 'value', url: 'https://pub.test/a#top', result: { status: 'readable', text: '正文:https://pub.test/a' } });
    expect(await handlePublicLinkRead(db, { sourceId: stableId('src', 'ok'), requestId: 'req_ok_0001', purpose: 'learning' }, { learner, transport, lookup })).toEqual(out);
    expect(readPublicText).toHaveBeenCalledTimes(1);
  }, { postgres: false });
});
